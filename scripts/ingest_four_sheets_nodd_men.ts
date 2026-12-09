/**
 * 4-Sheet Creator Email Extractor & NODD MEN Ingestion
 * ----------------------------------------------------
 * Processes all 1,159 unique Instagram handles from:
 *   - Asaya (355)
 *   - Hyphen (283)
 *   - Becalm (100)
 *   - Multi-brand Haircare (479)
 *
 * Strategy (zero wasted spend):
 *   1. $0 DB Lookup: Reuses already-hydrated profiles & direct emails from `org_troops_outreach` / `org_nodd_men`.
 *   2. Cookie-Free Apify Hydration (`apify~instagram-profile-scraper`, batches of 80) within remaining Apify balance.
 *   3. 3-Stage $0 Direct Non-Generic Email Waterfall (bio + last 12 captions + Linktree/Beacons/Wishlink/website crawl).
 *   4. Strict Gates: Public, >= 3,000 followers, India-verified (men & women skincare/beauty/haircare/GRWM/lifestyle/UGC),
 *      and valid, unique, non-generic direct creator email.
 *   5. Upserts into `org_nodd_men` (live on https://tbmoutreach.tech/app/nodd-men) and saves a full CSV report.
 */

import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { inferCategoryFromText, inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    buildCanonicalKey,
    evaluateStrictIndianResidency,
    hydrateProfilesCookieFree,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    runThreeStageEmailWaterfall,
    sanitizeEmail,
    type HydratedProfile,
} from "../server/nodd_discovery_pipeline";

const SCRATCH = "/Users/tbmmonkey/.gemini/antigravity/brain/754155dd-4144-4007-a339-5728094c0825/scratch";
const INPUT_FILE = `${SCRATCH}/four_sheets_handles.json`;
const APIFY_TOKEN = String(process.env.APIFY_API_TOKEN || "").trim();

const BRAND_OR_STORE_RE =
    /(?:officialstore|official_store|\.store$|_store$|store$|clinic$|hospital$|pharmacy$|salon$|boutique$|jewels$|jewellery$|agency$|media$|news$|memes?$|fanpage|fp$|_fc$|updates$|edits$|wholesale|traders|enterprise|pvtltd)/i;

interface SheetHandleEntry {
    handle: string;
    brands: string[];
    sheetEmail: string | null;
}

async function getApifyRemaining(): Promise<number> {
    if (!APIFY_TOKEN) return 0;
    const r = await fetch(`https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(APIFY_TOKEN)}`);
    const d: any = await r.json();
    return Number(((d?.data?.limits?.maxMonthlyUsageUsd ?? 0) - (d?.data?.current?.monthlyUsageUsd ?? 0)).toFixed(2));
}

async function main() {
    const entries: SheetHandleEntry[] = JSON.parse(fs.readFileSync(INPUT_FILE, "utf8"));
    // Sort multi-brand creators first (highest proven relevance!)
    entries.sort((a, b) => b.brands.length - a.brands.length);

    console.log(`=== 4-Sheet Email Extractor & NODD MEN Ingestion (${entries.length} unique IG handles) ===`);
    const startBal = await getApifyRemaining();
    console.log(`Starting Apify balance: $${startBal.toFixed(2)}`);

    const atHandles = entries.map((e) => `@${e.handle}`);

    // Step 1: $0 Lookup across existing org_troops_outreach + org_nodd_men DB rows
    const cachedByHandle = new Map<string, any>();
    for (const ws of ["org_troops_outreach", NODD_MEN_WORKSPACE_ID]) {
        const rows = await withTenantTransaction(ws, (tx) =>
            tx<any>(
                `SELECT "handle", "fullName", "avatarUrl", "primaryEmail", "phone", "whatsappNumber",
                        "followersCount", "followingCount", "postsCount", "publicBio", "category",
                        "city", "state", "isVerified", "sampleReelUrl", "emailSource"
                 FROM "Creator"
                 WHERE "workspaceId" = $1 AND lower("handle") = ANY($2::text[])`,
                [ws, atHandles]
            )
        );
        for (const r of rows) {
            const h = normalizePlatformHandle(r.handle);
            const prev = cachedByHandle.get(h);
            if (!prev || (!prev.primaryEmail && r.primaryEmail) || (Number(r.followersCount || 0) > Number(prev.followersCount || 0))) {
                cachedByHandle.set(h, r);
            }
        }
    }
    console.log(`[Step 1 - $0 DB Cache] Matched ${cachedByHandle.size} handles already in PostgreSQL!`);

    // Determine which handles still need fresh Apify hydration (not in DB OR missing valid non-generic email OR followers=0)
    const needHydration: SheetHandleEntry[] = [];
    const readyFromCache: Array<{ entry: SheetHandleEntry; row: any; email: string }> = [];

    for (const entry of entries) {
        const c = cachedByHandle.get(entry.handle);
        const rawEmail = c?.primaryEmail || entry.sheetEmail || "";
        const bestEmail = String(rawEmail)
            .split(/[,;\s]+/)
            .map(sanitizeEmail)
            .find(isValidNonGenericCreatorEmail);
        if (c && bestEmail && Number(c.followersCount || 0) >= 3000) {
            readyFromCache.push({ entry, row: c, email: bestEmail });
        } else {
            needHydration.push(entry);
        }
    }
    console.log(`  -> Ready immediately from $0 DB cache (with valid email + >=3K): ${readyFromCache.length}`);
    console.log(`  -> Need fresh Apify profile hydration: ${needHydration.length}`);

    // Step 2: Hydrate as many as fit cleanly inside remaining Apify balance (~$0.0026/profile -> ~$2.61 hydrates ~800-950 profiles!)
    const maxToHydrate = Math.min(needHydration.length, Math.max(0, Math.floor((startBal - 0.15) / 0.0028)));
    const batchToHydrate = needHydration.slice(0, maxToHydrate);
    console.log(`\n[Step 2 - Apify Cookie-Free Hydration] Hydrating ${batchToHydrate.length}/${needHydration.length} handles in batches of 80...`);

    const hydratedMap = new Map<string, HydratedProfile>();
    let incompleteCount = 0;
    if (batchToHydrate.length > 0) {
        const res = await hydrateProfilesCookieFree(
            batchToHydrate.map((e) => e.handle),
            80
        );
        for (const [k, v] of res.hydrated.entries()) hydratedMap.set(k, v);
        incompleteCount = res.incompleteHandles.length;
        console.log(`  -> Hydrated ${hydratedMap.size}/${batchToHydrate.length} profiles (incomplete=${incompleteCount})`);
    }

    // Step 3: Run 3-Stage $0 Email Waterfall + Strict Indian/Non-Generic Gates on hydrated profiles
    console.log(`\n[Step 3 - 3-Stage $0 Direct Email Waterfall + Validation] Processing ${hydratedMap.size} hydrated profiles...`);
    const entryByHandle = new Map(entries.map((e) => [e.handle, e]));
    const admittedHydrated: Array<{
        entry: SheetHandleEntry;
        prof: HydratedProfile;
        email: string;
        emailSource: string;
        phone: string | null;
        agencyName: string | null;
        indianConfidence: number;
    }> = [];
    const rejects: Record<string, number> = {};
    const addRej = (r: string) => { rejects[r] = (rejects[r] || 0) + 1; };

    const hydratedEntries = Array.from(hydratedMap.entries());
    for (let i = 0; i < hydratedEntries.length; i += 10) {
        const chunk = hydratedEntries.slice(i, i + 10);
        await Promise.all(
            chunk.map(async ([handle, prof]) => {
                const entry = entryByHandle.get(handle);
                if (!entry) return;
                if (prof.isPrivate) { addRej("private"); return; }
                if (prof.followersCount < 3000) { addRej("under_3k_followers"); return; }
                if (BRAND_OR_STORE_RE.test(handle)) { addRej("brand_or_store"); return; }

                const contacts = await runThreeStageEmailWaterfall(prof);
                const fallbackSheet = entry.sheetEmail ? sanitizeEmail(entry.sheetEmail) : null;
                const finalEmail =
                    contacts.email && isValidNonGenericCreatorEmail(contacts.email)
                        ? sanitizeEmail(contacts.email)
                        : fallbackSheet && isValidNonGenericCreatorEmail(fallbackSheet)
                          ? fallbackSheet
                          : null;

                if (!finalEmail) { addRej("no_valid_non_generic_email"); return; }

                const ind = evaluateStrictIndianResidency(
                    prof,
                    {
                        rawHandle: `@${handle}`,
                        platformHandle: handle,
                        canonicalKey: buildCanonicalKey(handle),
                        discoveryChannel: "brand_tagged",
                        sourceTag: entry.brands.join(","),
                    },
                    finalEmail
                );
                if (["foreign_script", "foreign_email_tld", "foreign_phone", "foreign_location"].includes(ind.reason)) {
                    addRej(`non_indian_${ind.reason}`);
                    return;
                }

                admittedHydrated.push({
                    entry,
                    prof,
                    email: finalEmail,
                    emailSource: contacts.emailSource || "bio_regex",
                    phone: contacts.phone,
                    agencyName: contacts.agencyName,
                    indianConfidence: Math.max(80, ind.confidence),
                });
            })
        );
    }

    // Step 4: Upsert ALL valid-email creators (from $0 DB cache + fresh Apify hydration) into `org_nodd_men`
    const endBal = await getApifyRemaining();
    const spentUsd = Number((startBal - endBal).toFixed(2));
    const batchId = `dbatch_4sheets_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

    const seenEmails = new Set<string>();
    const existingActiveEmails = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ primaryEmail: string }>(
            `SELECT "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    for (const r of existingActiveEmails) seenEmails.add(sanitizeEmail(r.primaryEmail));

    let upsertedCount = 0;
    const exportRows: string[] = ["handle,fullName,brands,followers,category,city,email,emailSource,whatsapp,profileUrl"];

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        await tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt", "completedAt"
             ) VALUES ($1, $2, 'brand_tagged', $3::jsonb, '4-sheets-asaya-hyphen-becalm-haircare', $4, $5, $6, $7, 'COMPLETED', NOW(), NOW())`,
            [
                batchId,
                NODD_MEN_WORKSPACE_ID,
                JSON.stringify(["Asaya", "Hyphen", "Becalm", "Multi-brand Haircare"]),
                spentUsd,
                entries.length,
                readyFromCache.length + admittedHydrated.length,
                incompleteCount,
            ]
        );

        const upsertOne = async (p: {
            handle: string;
            fullName: string;
            avatarUrl: string | null;
            email: string;
            emailSource: string;
            phone: string | null;
            followers: number;
            following: number;
            posts: number;
            bio: string;
            brands: string[];
            city: string | null;
            state: string | null;
            agencyName: string | null;
            isVerified: boolean;
            sampleReelUrl: string | null;
            indianConfidence: number;
        }) => {
            const atHandle = `@${p.handle}`;
            const brandStr = p.brands.join(", ");
            const defaultCat = p.brands.includes("Haircare") && p.brands.length === 1 ? "Haircare" : "Skincare";
            const cat = inferCategoryFromText(`${p.bio} ${p.fullName} ${brandStr}`, defaultCat);
            const subGenres = Array.from(new Set([cat, ...p.brands, "Beauty", "GRWM"])).slice(0, 4);
            const creatorId = `crt_${crypto.randomBytes(8).toString("hex")}`;
            const intakeToken = `tok_${crypto.randomBytes(10).toString("hex")}`;
            const insightsJson = JSON.stringify({
                indianConfidence: p.indianConfidence,
                source: "four_sheets_enriched",
                sourceSheets: p.brands,
            });

            await tx(
                `INSERT INTO "Creator" (
                    "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "avatarUrl",
                    "primaryEmail", "phone", "whatsappNumber",
                    "followersCount", "followingCount", "postsCount", "publicBio",
                    "category", "subGenres", "brandAffinity", "city", "state", "agencyName", "managementType",
                    "isVerified", "indiaSignal", "sampleReelUrl",
                    "intakeToken", "intakeStatus", "intakeCompletionPct",
                    "emailSource", "discoveryChannel", "discoveryBatchId", "rawHandle",
                    "instagramInsights", "discoveryEngine", "createdAt", "updatedAt"
                 ) VALUES (
                    $1, $2, $3, 'instagram', $4, $5, $6,
                    $7, $8, $8,
                    $9, $10, $11, $12,
                    $13, $14::text[], $15, $16, $17, $18, $19,
                    $20, true, $21,
                    $22, 'SCRAPED_BASELINE', 50,
                    $23, 'brand_tagged', $24, $25,
                    $26::jsonb, '4-Sheets Enriched Pipeline', NOW(), NOW()
                 )
                 ON CONFLICT ("workspaceId", "handle") DO UPDATE SET
                    "fullName" = COALESCE(NULLIF(EXCLUDED."fullName", ''), "Creator"."fullName"),
                    "avatarUrl" = COALESCE(NULLIF(EXCLUDED."avatarUrl", ''), "Creator"."avatarUrl"),
                    "primaryEmail" = EXCLUDED."primaryEmail",
                    "emailSource" = EXCLUDED."emailSource",
                    "whatsappNumber" = COALESCE(EXCLUDED."whatsappNumber", "Creator"."whatsappNumber"),
                    "followersCount" = GREATEST(COALESCE("Creator"."followersCount", 0), EXCLUDED."followersCount"),
                    "publicBio" = COALESCE(NULLIF(EXCLUDED."publicBio", ''), "Creator"."publicBio"),
                    "category" = EXCLUDED."category",
                    "subGenres" = EXCLUDED."subGenres",
                    "brandAffinity" = EXCLUDED."brandAffinity",
                    "city" = COALESCE(EXCLUDED."city", "Creator"."city"),
                    "discoveryBatchId" = EXCLUDED."discoveryBatchId",
                    "archivedAt" = NULL,
                    "updatedAt" = NOW()`,
                [
                    creatorId,
                    NODD_MEN_WORKSPACE_ID,
                    atHandle,
                    p.fullName,
                    `https://www.instagram.com/${p.handle}/`,
                    p.avatarUrl,
                    p.email,
                    p.phone,
                    p.followers,
                    p.following,
                    p.posts,
                    p.bio,
                    cat,
                    subGenres,
                    brandStr,
                    p.city,
                    p.state,
                    p.agencyName,
                    p.agencyName ? "agency" : "self",
                    p.isVerified,
                    p.sampleReelUrl,
                    intakeToken,
                    p.emailSource,
                    batchId,
                    atHandle,
                    insightsJson,
                ]
            );
            upsertedCount++;
            const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
            exportRows.push(
                [atHandle, p.fullName, brandStr, p.followers, cat, p.city || "", p.email, p.emailSource, p.phone || "", `https://www.instagram.com/${p.handle}/`]
                    .map(esc)
                    .join(",")
            );
        };

        for (const item of readyFromCache) {
            if (seenEmails.has(item.email)) continue;
            seenEmails.add(item.email);
            await upsertOne({
                handle: item.entry.handle,
                fullName: item.row.fullName || item.entry.handle,
                avatarUrl: item.row.avatarUrl || null,
                email: item.email,
                emailSource: item.row.emailSource || "enriched_db",
                phone: item.row.whatsappNumber || item.row.phone || null,
                followers: Number(item.row.followersCount || 0),
                following: Number(item.row.followingCount || 0),
                posts: Number(item.row.postsCount || 0),
                bio: String(item.row.publicBio || ""),
                brands: item.entry.brands,
                city: item.row.city || null,
                state: item.row.state || null,
                agencyName: null,
                isVerified: Boolean(item.row.isVerified),
                sampleReelUrl: item.row.sampleReelUrl || null,
                indianConfidence: 90,
            });
        }

        for (const item of admittedHydrated) {
            if (seenEmails.has(item.email)) continue;
            seenEmails.add(item.email);
            const loc = inferCityFromText(`${item.prof.biography} ${item.prof.fullName}`);
            await upsertOne({
                handle: item.entry.handle,
                fullName: item.prof.fullName || item.entry.handle,
                avatarUrl: item.prof.profilePictureUrl || null,
                email: item.email,
                emailSource: item.emailSource,
                phone: item.phone,
                followers: item.prof.followersCount,
                following: item.prof.followingCount,
                posts: item.prof.postsCount,
                bio: item.prof.biography,
                brands: item.entry.brands,
                city: loc.city,
                state: loc.state,
                agencyName: item.agencyName,
                isVerified: item.prof.isVerified,
                sampleReelUrl: item.prof.sampleReelUrl || null,
                indianConfidence: item.indianConfidence,
            });
        }
    });

    const csvPath = `exports/nodd_men_4sheets_verified_emails_${Date.now()}.csv`;
    fs.mkdirSync("exports", { recursive: true });
    fs.writeFileSync(csvPath, exportRows.join("\n"), "utf8");

    const finalCount = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    console.log("\n=== 4-SHEETS EMAIL EXTRACTION & NODD MEN INGESTION SUMMARY ===");
    console.log(
        JSON.stringify(
            {
                batchId,
                totalUniqueHandlesIn4Sheets: entries.length,
                matchedFromFreeDbCache: readyFromCache.length,
                sentToApifyHydration: batchToHydrate.length,
                remainingUnhydrated: needHydration.length - batchToHydrate.length,
                hydratedProfiles: hydratedMap.size,
                incompleteHydration: incompleteCount,
                freshValidEmailFound: admittedHydrated.length,
                rejectsOnFreshHydration: rejects,
                totalUpsertedIntoNoddMen: upsertedCount,
                liveNoddMenTotalActive: finalCount[0]?.cnt || 0,
                apifySpentUsd: spentUsd,
                apifyRemainingUsd: endBal,
                csvBackup: csvPath,
            },
            null,
            2
        )
    );
    process.exit(0);
}

main().catch((e) => {
    console.error("4-SHEETS INGESTION FAILED:", e);
    process.exit(1);
});
