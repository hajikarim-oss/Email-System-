/**
 * Local Bulk Creator Enrichment Worker:
 * Upgrades all active ("indiaSignal" = true) creators in PostgreSQL using:
 * 1. Official Meta Graph (media.limit(35) + real bio + engagement-ranked viral sorting)
 * 2. Free Direct YouTube Channel & Video Resolver (channelUrl, subscribers, description, hidden emails)
 * 3. Free Cross-Platform Web Footprint Search (Facebook city, X bio, YouTube/IG web snippets, hidden emails)
 * 4. Linktree / 1-Hop Website Crawler + 60-Agency Bio Resolver
 * 5. gpt-4o-mini Google AI Overview Dossier (category, 3-5 subGenres, languages, city, state, contentDescription)
 * 6. Brand/Foreign cleanup (automatically marks foreign/brand accounts as indiaSignal = false)
 *
 * Usage:
 *   npx tsx scripts/enrich_all_creators_local.ts --limit=10 --dry=false
 *   npx tsx scripts/enrich_all_creators_local.ts
 */

import { db } from "../server/db";
import { scoutAndAutoStoreCreator } from "../server/creator_scout";

const args = process.argv.slice(2);
const limitArg = args.find((a) => a.startsWith("--limit="))?.split("=")[1];
const maxLimit = limitArg ? Number(limitArg) : 10000;
const concurrencyArg = args.find((a) => a.startsWith("--concurrency="))?.split("=")[1];
const BATCH_SIZE = concurrencyArg ? Math.max(1, Math.min(8, Number(concurrencyArg))) : 4;

async function main() {
    console.log("🚀 Starting Local 7K Creator AI Overview & YouTube Enrichment Worker...");

    const rowsRes = await db.query<any>(
        `SELECT "id", "handle", "fullName", "category", "followersCount", "primaryEmail", "city", "instagramInsights"
         FROM "Creator"
         WHERE "indiaSignal" = true
           AND (
             "instagramInsights"->>'aiOverviewVersion' IS DISTINCT FROM '2'
             OR "instagramInsights"->>'youtubeChannelUrl' IS NULL AND "instagramInsights"->>'aiOverviewCheckedAt' IS NULL
           )
         ORDER BY
           CASE WHEN "instagramInsights"->>'source' = 'business_discovery' THEN 0 ELSE 1 END ASC,
           "followersCount" DESC NULLS LAST
         LIMIT $1`,
        [maxLimit]
    );

    const targets = rowsRes.rows;
    console.log(`📋 Found ${targets.length} active creators queued for local AI Overview + YouTube enrichment.`);

    let processed = 0;
    let updated = 0;
    let ytMatched = 0;
    let newEmails = 0;
    let citiesFound = 0;
    let cleanedForeignOrBrand = 0;
    let errors = 0;

    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const chunk = targets.slice(i, i + BATCH_SIZE);

        await Promise.all(
            chunk.map(async (row: any) => {
                try {
                    const cleanHandle = String(row.handle || "").replace(/^@+/, "").trim();
                    if (!cleanHandle) return;

                    const res = await scoutAndAutoStoreCreator(cleanHandle, {
                        forceRefresh: true,
                        skipSerper: true,
                    });

                    processed++;
                    if (!res) return;

                    updated++;
                    const ig = res.instagramInsights || {};
                    const isRemovedIndia = ig.isIndianCreator === false || ig.isBrandOrStoreAccount === true;
                    if (isRemovedIndia) cleanedForeignOrBrand++;
                    if (ig.youtubeChannelUrl) ytMatched++;
                    if (!row.primaryEmail && res.primaryEmail) newEmails++;
                    if (!row.city && res.city) citiesFound++;

                    // Stamp aiOverviewVersion = 2 + timestamp so interrupted runs resume cleanly (with transient DB retry)
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            await db.query(
                                `UPDATE "Creator"
                                 SET "instagramInsights" = COALESCE("instagramInsights", '{}'::jsonb) || $2::jsonb
                                 WHERE "id" = $1`,
                                [
                                    res.id,
                                    JSON.stringify({
                                        aiOverviewVersion: "2",
                                        aiOverviewCheckedAt: new Date().toISOString(),
                                        needsMetaGraphRefresh: ig.source !== "business_discovery",
                                    }),
                                ]
                            );
                            break;
                        } catch (dbErr: any) {
                            if (attempt === 2) throw dbErr;
                            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
                        }
                    }

                    const ytStr = ig.youtubeChannelUrl
                        ? `YT: ${ig.youtubeChannelTitle || "linked"} (${ig.youtubeSubscribersRaw || "subs n/a"})`
                        : "YT: none";
                    const catChange = row.category !== res.category ? `${row.category} -> ${res.category}` : res.category;

                    console.log(
                        `[${processed}/${targets.length}] ${res.handle} | ${catChange} | Niches: [${(ig.subGenres || []).slice(0, 3).join(", ")}] | Langs: [${(ig.contentLanguages || []).join(", ")}] | City: ${res.city || "-"} | ${ytStr}${!row.primaryEmail && res.primaryEmail ? ` | +Email: ${res.primaryEmail}` : ""}${isRemovedIndia ? " | [FILTERED: Brand/Foreign]" : ""}`
                    );
                } catch (err: any) {
                    processed++;
                    errors++;
                    console.warn(`[Error] ${row.handle}:`, err?.message || err);
                }
            })
        );

        // Gentle pacing to avoid DuckDuckGo / YouTube / Meta rate spikes
        if (i + BATCH_SIZE < targets.length) {
            await new Promise((r) => setTimeout(r, 600));
        }
    }

    console.log("\n✅ ENRICHMENT COMPLETE:");
    console.log({
        processed,
        updated,
        ytMatched,
        newEmailsDiscovered: newEmails,
        newCitiesFound: citiesFound,
        cleanedForeignOrBrand,
        errors,
    });
    process.exit(0);
}

main().catch((err) => {
    console.error("Fatal enrichment error:", err);
    process.exit(1);
});
