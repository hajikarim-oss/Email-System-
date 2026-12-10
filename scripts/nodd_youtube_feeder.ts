/**
 * NODD MEN — Free YouTube Data API v3 Cross-Feeder ($0 Serper Credits)
 *
 * Uses YOUTUBE_API_KEY (10,000 free units/day) to:
 *   1. Discover Indian Skincare, Beauty, Haircare, Men's Grooming, GRWM, Fashion,
 *      Fragrance, and Lifestyle YouTube creators (regionCode=IN).
 *   2. Fetch channel details in batches of 50 (1 unit per 50 channels).
 *   3. Enforce >= 3K subscribers, Indian residency, and non-brand gates.
 *   4. Admit valid YouTube creators WITH direct non-generic emails straight into
 *      org_nodd_men (platform='youtube', discoveryChannel='youtube_crosslink').
 *   5. Enqueue any linked Instagram handle found in their YouTube description into
 *      CreatorHarvestQueue so VPS nodd-50k-hydrator automatically hydrates their IG too!
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_youtube_feeder.ts --queries=35
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTenantTransaction } from "../server/pg";
import { inferCategoryFromText, inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";

const YT_KEY = (process.env.YOUTUBE_API_KEY || "").trim();
const MAX_QUERIES = Number(process.argv.find((a) => a.startsWith("--queries="))?.split("=")[1] || "35");
const CURSOR_PATH = path.resolve(process.cwd(), "exports/nodd_youtube_feeder_cursor.json");

const YT_QUERIES: Array<{ q: string; category: string }> = [
    // Skincare (Women + Men)
    { q: "indian skincare routine affordable", category: "Skincare" },
    { q: "skincare review india minimalist dot and key", category: "Skincare" },
    { q: "acne skincare routine india dermatologist", category: "Skincare" },
    { q: "glass skin routine india hindi", category: "Skincare" },
    { q: "sunscreen review india oily skin", category: "Skincare" },
    { q: "mens skincare routine india", category: "Men's Grooming" },
    { q: "mens grooming tips india beard hair", category: "Men's Grooming" },
    { q: "men skincare india face wash serum", category: "Men's Grooming" },
    { q: "mens fashion haul india myntra snitch", category: "Menswear" },
    { q: "mens perfume review india affordable", category: "Fragrance" },
    // Beauty & GRWM
    { q: "indian beauty blogger makeup review", category: "Beauty" },
    { q: "grwm india college office", category: "Beauty" },
    { q: "nykaa haul india skincare makeup", category: "Beauty" },
    { q: "affordable makeup routine india hindi", category: "Beauty" },
    { q: "everyday makeup look indian skin", category: "Beauty" },
    // Haircare
    { q: "indian haircare routine hairfall", category: "Haircare" },
    { q: "curly hair routine india products", category: "Haircare" },
    { q: "hair growth serum review india wishcare", category: "Haircare" },
    { q: "frizzy hair care india shampoo review", category: "Haircare" },
    // Fashion & Lifestyle
    { q: "myntra fashion haul india styling", category: "Fashion" },
    { q: "indian fashion influencer outfit ideas", category: "Fashion" },
    { q: "aesthetic lifestyle vlog india mumbai delhi", category: "Lifestyle" },
    { q: "self care routine india weekend vlog", category: "Lifestyle" },
    { q: "ugc creator india skincare portfolio", category: "UGC" },
    { q: "perfume collection india fragrance review", category: "Fragrance" },
    // Brand-specific YouTube reviews (highest paid-collab intent!)
    { q: "foxtale skincare review india", category: "Skincare" },
    { q: "hyphen skincare review india", category: "Skincare" },
    { q: "the derma co review india", category: "Skincare" },
    { q: "plum goodness skincare review india", category: "Skincare" },
    { q: "beardo grooming review india", category: "Men's Grooming" },
    { q: "bombay shaving company review india", category: "Men's Grooming" },
    { q: "pilgrim skincare haircare review india", category: "Skincare" },
    { q: "cetaphil moisturizer review india", category: "Skincare" },
    { q: "deconstruct skincare review india", category: "Skincare" },
    { q: "aqualogica sunscreen review india", category: "Skincare" },
    // Regional Indian Languages
    { q: "skincare routine tamil", category: "Skincare" },
    { q: "skincare routine telugu", category: "Skincare" },
    { q: "skincare routine malayalam", category: "Skincare" },
    { q: "skincare routine kannada", category: "Skincare" },
    { q: "skincare routine bengali", category: "Skincare" },
    { q: "skincare routine marathi", category: "Skincare" },
    { q: "beauty fashion vlog punjabi", category: "Beauty" },
    { q: "skincare routine gujarati", category: "Skincare" },
    { q: "mens grooming hindi", category: "Men's Grooming" },
    { q: "haircare routine hindi", category: "Haircare" },
];

const BRAND_OR_STORE_RE = /\b(official\s+channel|pvt\.?\s*ltd|private\s+limited|clinic|hospital|pharmacy|store|shop|salon|parlour|news|tv\b|television|records|music\s+label|productions)\b/i;
const FOREIGN_COUNTRY_BLOCK = new Set(["US", "GB", "CA", "AU", "PK", "BD", "AE", "SA", "DE", "FR", "ID", "PH", "BR", "MX", "NG", "ZA"]);
const INDIA_SIGNAL_RE = /\b(india|indian|mumbai|delhi|bangalore|bengaluru|hyderabad|chennai|kolkata|pune|ahmedabad|jaipur|chandigarh|lucknow|indore|surat|kochi|guwahati|patna|gurugram|gurgaon|noida|hindi|tamil|telugu|kannada|malayalam|marathi|bengali|punjabi|gujarati|nykaa|myntra|meesho|flipkart|amazon\.in|₹|rs\.?)\b/i;

function loadCursor(): { queryIdx: number; seenChannelIds: string[] } {
    try {
        if (fs.existsSync(CURSOR_PATH)) {
            const d = JSON.parse(fs.readFileSync(CURSOR_PATH, "utf8"));
            return {
                queryIdx: Number(d.queryIdx || 0),
                seenChannelIds: Array.isArray(d.seenChannelIds) ? d.seenChannelIds : [],
            };
        }
    } catch {}
    return { queryIdx: 0, seenChannelIds: [] };
}

function saveCursor(state: { queryIdx: number; seenChannelIds: string[] }) {
    fs.mkdirSync(path.dirname(CURSOR_PATH), { recursive: true });
    if (state.seenChannelIds.length > 50_000) {
        state.seenChannelIds = state.seenChannelIds.slice(-50_000);
    }
    fs.writeFileSync(CURSOR_PATH, JSON.stringify(state, null, 2), "utf8");
}

function extractValidEmail(text: string): string | null {
    const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    for (const raw of matches) {
        const clean = sanitizeEmail(raw);
        if (isValidNonGenericCreatorEmail(clean)) return clean;
    }
    return null;
}

function extractIgHandle(text: string): string | null {
    const m = text.match(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{2,30})\/?/i);
    if (!m?.[1]) return null;
    const h = normalizePlatformHandle(m[1]);
    if (!h || ["p", "reel", "reels", "stories", "explore", "tv", "accounts", "direct"].includes(h)) return null;
    return h;
}

async function main() {
    if (!YT_KEY) {
        console.error("[YT Feeder] Missing YOUTUBE_API_KEY in .env");
        process.exit(1);
    }

    const cursor = loadCursor();
    const seenSet = new Set(cursor.seenChannelIds);
    const batchId = `dbatch_yt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt"
             ) VALUES ($1, $2, 'youtube_crosslink', $3::jsonb, 'youtube-data-api-v3-free', 0, 0, 0, 0, 'RUNNING', NOW())`,
            [batchId, NODD_MEN_WORKSPACE_ID, JSON.stringify(["youtube_v3_indian_creators"])]
        )
    );

    const existingEmails = new Set(
        (
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx<{ primaryEmail: string }>(
                    `SELECT "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL`,
                    [NODD_MEN_WORKSPACE_ID]
                )
            )
        ).map((r) => sanitizeEmail(r.primaryEmail))
    );

    const existingIgHandles = new Set(
        (
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                const a = await tx<{ handle: string }>(`SELECT handle FROM "Creator" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]);
                const b = await tx<{ handle: string }>(`SELECT handle FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]);
                return [...a, ...b];
            })
        ).map((r) => normalizePlatformHandle(r.handle))
    );

    console.log(`=== NODD MEN Free YouTube Data API v3 Feeder (queries=${MAX_QUERIES}, startIdx=${cursor.queryIdx}) ===`);

    let queriesRun = 0;
    let channelsInspected = 0;
    let ytAdmittedWithEmail = 0;
    let igHandlesEnqueued = 0;
    let quotaHit = false;

    for (let i = 0; i < MAX_QUERIES; i++) {
        const spec = YT_QUERIES[(cursor.queryIdx + i) % YT_QUERIES.length];
        const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&regionCode=IN&maxResults=50&q=${encodeURIComponent(spec.q)}&key=${encodeURIComponent(YT_KEY)}`;
        const sRes = await fetch(searchUrl);
        if (!sRes.ok) {
            const errTxt = await sRes.text().catch(() => "");
            console.warn(`[YT Feeder] Search HTTP ${sRes.status}: ${errTxt.slice(0, 150)}`);
            if (sRes.status === 403 && /quota/i.test(errTxt)) {
                quotaHit = true;
                break;
            }
            continue;
        }
        queriesRun++;
        const sJson = (await sRes.json()) as any;
        const items: any[] = Array.isArray(sJson?.items) ? sJson.items : [];
        const newChannelIds: string[] = [];
        for (const it of items) {
            const cid = String(it?.snippet?.channelId || "").trim();
            if (cid && !seenSet.has(cid)) {
                seenSet.add(cid);
                newChannelIds.push(cid);
            }
        }
        if (newChannelIds.length === 0) continue;

        // Fetch full channel metadata in batches of 50 (only 1 quota unit!)
        const cUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(newChannelIds.slice(0, 50).join(","))}&key=${encodeURIComponent(YT_KEY)}`;
        const cRes = await fetch(cUrl);
        if (!cRes.ok) continue;
        const cJson = (await cRes.json()) as any;
        const channels: any[] = Array.isArray(cJson?.items) ? cJson.items : [];

        for (const ch of channels) {
            channelsInspected++;
            const cid = String(ch.id || "");
            const title = String(ch.snippet?.title || "").trim();
            const desc = String(ch.snippet?.description || "");
            const customUrl = String(ch.snippet?.customUrl || "").replace(/^@/, "").trim();
            const country = String(ch.snippet?.country || "").toUpperCase();
            const subs = Number(ch.statistics?.subscriberCount || 0);
            const videoCount = Number(ch.statistics?.videoCount || 0);
            const avatar = ch.snippet?.thumbnails?.high?.url || ch.snippet?.thumbnails?.default?.url || null;

            if (subs < 3000) continue;
            if (country && FOREIGN_COUNTRY_BLOCK.has(country)) continue;
            if (country !== "IN" && !INDIA_SIGNAL_RE.test(`${title} ${desc}`)) continue;
            if (BRAND_OR_STORE_RE.test(`${title} ${desc}`)) continue;

            const email = extractValidEmail(desc);
            const igHandle = extractIgHandle(desc);

            // 1) Cross-link Instagram handle into CreatorHarvestQueue for VPS Meta Graph hydration
            if (igHandle && !existingIgHandles.has(igHandle)) {
                existingIgHandles.add(igHandle);
                const metaHint = JSON.stringify({
                    snippetEmail: email || undefined,
                    nicheHint: spec.category,
                    archetype: "youtube_crosslink",
                    youtubeChannelId: cid,
                });
                await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                    tx(
                        `INSERT INTO "CreatorHarvestQueue" (
                            "id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory",
                            "status", "followersCount", "hasEmail", "errorMsg", "createdAt", "updatedAt"
                         ) VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', $6, $7, $8, NOW(), NOW())
                         ON CONFLICT DO NOTHING`,
                        [
                            `chq_${crypto.randomBytes(8).toString("hex")}`,
                            NODD_MEN_WORKSPACE_ID,
                            igHandle,
                            `yt_crosslink:${spec.category}`.slice(0, 80),
                            spec.category,
                            subs,
                            Boolean(email),
                            metaHint,
                        ]
                    )
                );
                igHandlesEnqueued++;
            }

            // 2) Admit YouTube creator directly into org_nodd_men if they have a valid unique direct email
            if (email && !existingEmails.has(email)) {
                existingEmails.add(email);
                const ytHandle = `@${(customUrl || cid).toLowerCase()}`;
                const loc = inferCityFromText(`${title} ${desc}`);
                const cat = inferCategoryFromText(`${title} ${desc} ${spec.category}`, spec.category);

                await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                    tx(
                        `INSERT INTO "Creator" (
                            "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "avatarUrl",
                            "primaryEmail", "followersCount", "postsCount", "publicBio",
                            "category", "subGenres", "city", "state",
                            "isVerified", "indiaSignal",
                            "intakeToken", "intakeStatus", "intakeCompletionPct",
                            "emailSource", "discoveryChannel", "discoveryBatchId", "rawHandle",
                            "discoveryEngine", "createdAt", "updatedAt"
                         ) VALUES (
                            $1, $2, $3, 'youtube', $4, $5, $6,
                            $7, $8, $9, $10,
                            $11, $12::text[], $13, $14,
                            false, true,
                            $15, 'SCRAPED_BASELINE', 30,
                            'youtube_about', 'youtube_crosslink', $16, $17,
                            'NODD Free YouTube v3 Feeder', NOW(), NOW()
                         )
                         ON CONFLICT ("workspaceId", "handle") DO UPDATE SET
                            "primaryEmail" = COALESCE("Creator"."primaryEmail", EXCLUDED."primaryEmail"),
                            "followersCount" = GREATEST(COALESCE("Creator"."followersCount", 0), EXCLUDED."followersCount"),
                            "archivedAt" = NULL,
                            "updatedAt" = NOW()`,
                        [
                            `crt_${crypto.randomBytes(8).toString("hex")}`,
                            NODD_MEN_WORKSPACE_ID,
                            ytHandle,
                            title || ytHandle,
                            `https://www.youtube.com/channel/${cid}`,
                            avatar,
                            email,
                            subs,
                            videoCount,
                            desc.slice(0, 600),
                            cat,
                            [cat, "YouTube"].slice(0, 4),
                            loc.city || null,
                            loc.state || null,
                            `nodd_yt_${crypto.randomBytes(8).toString("hex")}`,
                            batchId,
                            ytHandle,
                        ]
                    )
                );
                ytAdmittedWithEmail++;
            }
        }

        if ((i + 1) % 5 === 0 || i === MAX_QUERIES - 1) {
            console.log(
                `[YT Feeder] ${i + 1}/${MAX_QUERIES} queries | channels=${channelsInspected} | ytEmails=+${ytAdmittedWithEmail} | igQueued=+${igHandlesEnqueued}`
            );
        }
    }

    cursor.queryIdx = (cursor.queryIdx + queriesRun) % YT_QUERIES.length;
    cursor.seenChannelIds = Array.from(seenSet);
    saveCursor(cursor);

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `UPDATE "DiscoveryBatch"
             SET "recordsIn" = $1, "recordsOut" = $2, "status" = $3, "completedAt" = NOW()
             WHERE "id" = $4`,
            [channelsInspected, ytAdmittedWithEmail + igHandlesEnqueued, quotaHit ? "PARTIAL" : "COMPLETED", batchId]
        )
    );

    console.log("=== YOUTUBE FEEDER SUMMARY ===", JSON.stringify({
        queriesRun,
        channelsInspected,
        ytAdmittedWithEmail,
        igHandlesEnqueued,
        quotaHit,
        serperCreditsSpent: 0,
    }, null, 2));
}

main().catch((e) => {
    console.error("YT FEEDER FAILED:", e);
    process.exit(1);
});
