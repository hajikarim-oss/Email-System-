/**
 * Autonomous 8K/Day Creator Harvester Daemon (scripts/daily_8k_harvester.ts)
 *
 * Uses your 2-token Meta Graph pool (400 calls/hr = 8,640 free creators/day) +
 * YouTube Data API v3 (10 Long + 10 Shorts) + Dynamic AI + SocialCrawl lookalikes.
 *
 * Cycles through curated Indian sample seed profiles across high-demand brand niches
 * (Tech & Gaming, WFH & Home Decor, Skincare & Beauty, Finance, Food & Travel, UGC/Infotainment),
 * pacing ticks safely so both Meta tokens stay green 24/7.
 */

import {
    autoExpandNextSeedInTree,
    enqueueSeedAndLookalikes,
    getHarvestQueueStatus,
    processHarvestQueueBatch,
} from "../server/harvest_queue";
import { getMetaTokenPoolTelemetry, lookupAndSyncInstagramProfile } from "../server/instagram_graph";
import {
    discoverHandlesViaScrapeCreators,
    discoverHandlesViaSerper,
    discoverHandlesViaYoutubeV3,
    mineUnseenHandlesFromStoredCaptions,
    nextIndianMatrixQuery,
    nextYoutubeIndianQuery,
} from "../server/serper_discovery";
import { pgQuery } from "../server/pg";

const WORKSPACE_ID = process.env.HARVEST_WORKSPACE_ID || "org_troops_outreach";
const BATCH_SIZE = Number(process.env.HARVEST_BATCH_SIZE || 4);
// 2 tokens = 400 calls/hr = ~111 batches of 4 per hour -> 34s interval keeps both tokens comfortably under 200/hr!
const TICK_INTERVAL_MS = Number(process.env.HARVEST_TICK_MS || 34_000);
const DAILY_TARGET = Number(process.env.HARVEST_DAILY_TARGET || 8000);
const SCRAPECREATORS_DAILY_CALL_CAP = Number(process.env.SCRAPECREATORS_DAILY_CALL_CAP || 50);
let scrapeCreatorsCallsToday = 0;
let scrapeCreatorsDayKey = new Date().toISOString().slice(0, 10);

// 10 diverse Indian creators across 10 distinct niches spanning Micro (28K) -> Macro (453K)
const SAMPLE_INDIAN_SEEDS: { handle: string; category: string; tier: string }[] = [
    { handle: "rahulkumarkhurana01", category: "Tech", tier: "Micro (31K)" },
    { handle: "thestylepoint.in", category: "Fashion", tier: "Micro (28K)" },
    { handle: "studybuddyts", category: "Education", tier: "Micro (40K)" },
    { handle: "meenakshiuphar", category: "Traveller", tier: "Micro (69K)" },
    { handle: "theskintellectualgirl", category: "Skincare", tier: "Macro (206K)" },
    { handle: "javi_show_", category: "Fitness", tier: "Macro (225K)" },
    { handle: "kannav_bhardwaj", category: "Gaming", tier: "Macro (370K)" },
    { handle: "the.finance.engineer", category: "Finance", tier: "Macro (375K)" },
    { handle: "riseandshinefamily", category: "Home Decor", tier: "Macro (379K)" },
    { handle: "cookingwithreshu_", category: "Food Blogger", tier: "Macro (453K)" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BLOCKED_MENTIONS = new Set([
    "instagram", "meta", "youtube", "google", "facebook", "whatsapp", "reels", "explore",
    "amazon", "amazonin", "flipkart", "myntra", "nykaa", "meesho", "zomato", "swiggy",
    "spotify", "netflix_in", "primevideoin", "apple", "samsungindia", "oneplus_india",
]);

let graphWalkerOffset = 0;

/**
 * $0 Perpetual Meta Graph Co-Creator Walker:
 * Uses the free 8,000/day Meta Graph token pool to sync existing Indian creators
 * (starting with unsynced/stale profiles across all 8,600+ rows) AND mine every
 * unseen @co_creator mentioned in their bio + 25 recent Reel captions straight into
 * CreatorHarvestQueue — keeps the 8K harvester feeding 24/7 even when Serper/YouTube are throttled!
 */
async function walkFreeMetaGraphCoCreators(batchSeeds = 5): Promise<number> {
    // Prioritize verified Meta-accessible Indian creators (10K–1M followers) so business_discovery succeeds & returns 25 fresh Reels with @co_creators
    const seeds = await pgQuery<{ handle: string; category: string | null }>(
        `
        SELECT "handle", "category"
        FROM "Creator"
        WHERE "indiaSignal" = true
          AND COALESCE("followersCount", 0) BETWEEN 10000 AND 1500000
          AND "instagramInsights" IS NOT NULL
        ORDER BY "igLastSyncedAt" ASC NULLS FIRST, "updatedAt" ASC NULLS FIRST
        LIMIT $1 OFFSET $2
        `,
        [batchSeeds, graphWalkerOffset]
    ).catch(() => []);

    graphWalkerOffset = seeds.length < batchSeeds ? 0 : graphWalkerOffset + batchSeeds;
    if (seeds.length === 0) return 0;

    let totalQueued = 0;
    for (const s of seeds) {
        const cleanSeed = String(s.handle || "").replace(/^@+/, "").toLowerCase();
        if (!cleanSeed) continue;
        const prof = await lookupAndSyncInstagramProfile(pgQuery, { token: "new", handle: cleanSeed }).catch(() => null);
        if (!prof) continue;

        const textBlob = [
            prof.biography || "",
            ...((prof.recentMedia || []).map((m: any) => String(m?.caption || ""))),
        ].join(" ");

        const matches = Array.from(textBlob.matchAll(/(?<![A-Za-z0-9._+-])@([a-zA-Z0-9._]{4,30})/g))
            .map((m) => m[1].toLowerCase().replace(/^\.+|\.+$/g, ""))
            .filter(
                (h) =>
                    h.length >= 4 &&
                    h !== cleanSeed &&
                    !BLOCKED_MENTIONS.has(h) &&
                    !/^\d+$/.test(h) &&
                    !/\.(?:com|in|co|org|net|io|ai|fr|uk|de|es|edu|gov|store|shop|tech|xyz|me|info|biz|tv)$/.test(h)
            );

        const uniqueHandles = Array.from(new Set(matches)).slice(0, 40);
        if (uniqueHandles.length > 0) {
            const added = await insertHandlesIntoQueue(
                uniqueHandles,
                `ig_walk:${cleanSeed}`,
                s.category || "Lifestyle"
            );
            totalQueued += added;
        }
    }
    return totalQueued;
}

/**
 * $0 Fallback Lookalike Extractor (when SocialCrawl returns 402 / 0 credits):
 * Uses free Meta Graph (35 Reels + Bio) to extract real Indian co-creators & @mentions tagged by the seed,
 * deduplicates against PostgreSQL "Creator" & "CreatorHarvestQueue", and inserts PENDING rows!
 */
async function enqueueFreeMentionLookalikes(seedHandle: string, category: string): Promise<number> {
    const cleanSeed = seedHandle.replace(/^@+/, "").toLowerCase();
    const prof = await lookupAndSyncInstagramProfile(pgQuery, { token: "new", handle: cleanSeed });
    if (!prof) return 0;

    const textBlob = [
        prof.biography || "",
        ...((prof.recentMedia || []).map((m: any) => String(m?.caption || ""))),
    ].join(" ");

    const matches = Array.from(textBlob.matchAll(/(?<![A-Za-z0-9._+-])@([a-zA-Z0-9._]{4,30})/g))
        .map((m) => m[1].toLowerCase().replace(/^\.+|\.+$/g, ""))
        .filter((h) => h.length >= 4 && h !== cleanSeed && !BLOCKED_MENTIONS.has(h) && !/^\d+$/.test(h));

    const uniqueHandles = Array.from(new Set(matches)).slice(0, 45);
    if (uniqueHandles.length === 0) return 0;

    let inserted = 0;
    for (const h of uniqueHandles) {
        const exists = await pgQuery<{ id: string }>(
            `SELECT "id" FROM "Creator" WHERE LOWER(REPLACE("handle", '@', '')) = $1 LIMIT 1`,
            [h]
        ).catch(() => []);
        if (exists.length > 0) continue;

        const qExists = await pgQuery<{ id: string }>(
            `SELECT "id" FROM "CreatorHarvestQueue" WHERE LOWER(REPLACE("handle", '@', '')) = $1 LIMIT 1`,
            [h]
        ).catch(() => []);
        if (qExists.length > 0) continue;

        const qid = `hq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        await pgQuery(
            `INSERT INTO "CreatorHarvestQueue" ("id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory", "status", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', NOW(), NOW())`,
            [qid, WORKSPACE_ID, h, cleanSeed, category]
        ).catch(() => {});
        inserted++;
    }
    return inserted;
}

async function insertHandlesIntoQueue(
    handles: string[],
    seedLabel: string,
    category: string
): Promise<number> {
    if (handles.length === 0) return 0;
    const cleanList = Array.from(new Set(handles.map((h) => h.replace(/^@+/, "").toLowerCase()).filter(Boolean)));
    const existing = await pgQuery<{ h: string }>(
        `
        SELECT LOWER(REPLACE("handle", '@', '')) AS h FROM "Creator" WHERE LOWER(REPLACE("handle", '@', '')) = ANY($1::text[])
        UNION
        SELECT LOWER(REPLACE("handle", '@', '')) AS h FROM "CreatorHarvestQueue" WHERE LOWER(REPLACE("handle", '@', '')) = ANY($1::text[])
        `,
        [cleanList]
    ).catch(() => []);
    const skipSet = new Set(existing.map((r) => r.h));
    const toInsert = cleanList.filter((h) => !skipSet.has(h));
    if (toInsert.length === 0) return 0;

    const ids = toInsert.map(() => `hq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    const inserted = await pgQuery<{ id: string }>(
        `INSERT INTO "CreatorHarvestQueue" ("id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory", "status", "createdAt", "updatedAt")
         SELECT u.id, $1, u.handle, $2, 1, $3, 'PENDING', NOW(), NOW()
         FROM UNNEST($4::text[], $5::text[]) AS u(id, handle)
         ON CONFLICT ("handle") DO NOTHING
         RETURNING "id"`,
        [WORKSPACE_ID, seedLabel, category, ids, toInsert]
    ).catch(() => []);
    return inserted.length;
}

/**
 * 30% Freshness Quota: Refresh 1 verified Indian creator whose Meta sync is >30 days old.
 */
async function refreshOneStaleCreator(): Promise<boolean> {
    const stale = await pgQuery<{ handle: string }>(
        `
        SELECT "handle"
        FROM "Creator"
        WHERE "indiaSignal" = true
          AND (
            COALESCE("instagramInsights"->>'syncedAt', '') = ''
            OR NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz < NOW() - INTERVAL '30 days'
          )
        ORDER BY "followersCount" DESC NULLS LAST
        LIMIT 1
        `
    ).catch(() => []);
    if (!stale[0]?.handle) return false;
    const clean = stale[0].handle.replace(/^@+/, "").toLowerCase();
    const prof = await lookupAndSyncInstagramProfile(pgQuery, { token: "new", handle: clean }).catch(() => null);
    if (prof) {
        console.log(`[8K-Harvester] ♻️ Refreshed >30d stale Indian creator @${clean} (30% freshness lane)`);
        return true;
    }
    return false;
}

async function ensureSeedsQueued(seedCursor: { idx: number }) {
    const status = await getHarvestQueueStatus(WORKSPACE_ID);
    if (status.pending >= 25) return;

    // PRIMARY ENGINE (when HIKERAPI_TOKEN is set): Native 1->50 Instagram Chaining Lookalike BFS!
    if (process.env.HIKERAPI_TOKEN?.trim()) {
        if (seedCursor.idx < SAMPLE_INDIAN_SEEDS.length) {
            const seed = SAMPLE_INDIAN_SEEDS[seedCursor.idx++];
            const res = await enqueueSeedAndLookalikes(seed.handle, {
                workspaceId: WORKSPACE_ID,
                targetCategory: seed.category,
                depth: 1,
                limit: 55,
            }).catch(() => ({ newlyQueued: 0, seedHandle: seed.handle, provider: "none" }));
            if (res.newlyQueued > 0) {
                console.log(`[8K-Harvester] 🌲 HikerAPI Seed @${res.seedHandle} (${res.provider}): +${res.newlyQueued} lookalikes queued`);
                return;
            }
        }
        const exp = await autoExpandNextSeedInTree({ workspaceId: WORKSPACE_ID }).catch(() => ({
            expanded: false,
            seedHandle: "",
            newlyQueued: 0,
            provider: "none",
        }));
        if (exp.expanded && (exp.newlyQueued || 0) > 0) {
            console.log(`[8K-Harvester] 🌲 HikerAPI BFS Expand ${exp.seedHandle} (${exp.provider}): +${exp.newlyQueued} lookalikes queued`);
            return;
        }
    }

    const todayKey = new Date().toISOString().slice(0, 10);
    if (todayKey !== scrapeCreatorsDayKey) {
        scrapeCreatorsDayKey = todayKey;
        scrapeCreatorsCallsToday = 0;
    }

    // Fallback Lane 1 ($0 Zero-Call Rotating Full-DB Caption Co-Mention Miner — 0 API calls burned!)
    const mined = await mineUnseenHandlesFromStoredCaptions(50).catch(() => []);
    if (mined.length > 0) {
        const added = await insertHandlesIntoQueue(
            mined.map((m) => m.handle),
            mined[0].seedHandle || "db_comention",
            "Lifestyle"
        );
        console.log(`[8K-Harvester] 🆓 Zero-Call DB Caption Miner: +${added} unseen Indian co-creators queued (0 API calls)`);
        if (added >= 10) return;
    }

    // Lane 2 ($0): Free YouTube Data API v3 (10K units/day, dedicated non-repeating niche x city cursor, 40 videos + batched channels)
    const ytMat = nextYoutubeIndianQuery();
    const ytRes = await discoverHandlesViaYoutubeV3(ytMat.niche, ytMat.city, 35).catch(() => ({ handles: [] }));
    if (ytRes.handles.length > 0) {
        const added = await insertHandlesIntoQueue(ytRes.handles, `yt_v3:${ytMat.city}`, ytMat.niche);
        console.log(`[8K-Harvester] ▶️ YouTube v3 [${ytMat.niche} · ${ytMat.city}]: found=${ytRes.handles.length}, queued=+${added}`);
        if (added >= 8) return;
    }

    // Lane 2.5 ($0 Perpetual Meta Graph Co-Creator Walker — uses free 8K/day Meta tokens to enrich stale Indian creators & harvest their tagged co-creators!)
    const walkedAdded = await walkFreeMetaGraphCoCreators(5).catch(() => 0);
    if (walkedAdded > 0) {
        console.log(`[8K-Harvester] 🕸️ Free Meta Graph Co-Creator Walker: +${walkedAdded} unseen Indian co-creators queued ($0)`);
        if (walkedAdded >= 8) return;
    }

    // Lane 3: ScrapeCreators Native Popular Topic Discovery (1 credit = 12-20 clean Indian creators, daily-capped)
    const mat = nextIndianMatrixQuery();
    if (scrapeCreatorsCallsToday < SCRAPECREATORS_DAILY_CALL_CAP) {
        const scQ = `indian ${mat.niche.split(" ")[0].toLowerCase()}`;
        const scRes = await discoverHandlesViaScrapeCreators(scQ, 25).catch(() => ({ handles: [] as string[] }));
        if (scRes.handles.length > 0) {
            scrapeCreatorsCallsToday++;
            const added = await insertHandlesIntoQueue(scRes.handles, `scrapecreators:${scQ}`, mat.niche);
            console.log(
                `[8K-Harvester] ⚡ ScrapeCreators [${scQ}]: found=${scRes.handles.length}, queued=+${added} (calls=${scrapeCreatorsCallsToday}/${SCRAPECREATORS_DAILY_CALL_CAP}, rem=${(scRes as any).creditsRemaining ?? "?"})`
            );
            if (added >= 8) return;
        }
    }

    // Lane 4: Fixed Unquoted 2-Key Serper `site:instagram.com` Indian Matrix
    const serperRes = await discoverHandlesViaSerper(mat.query, 10);
    if (serperRes.handles.length > 0) {
        const added = await insertHandlesIntoQueue(serperRes.handles, `serper:${mat.city}`, mat.niche);
        console.log(
            `[8K-Harvester] 🔍 Serper (${serperRes.keyUsed}) [${mat.niche} · ${mat.city}]: found=${serperRes.handles.length}, queued=+${added}`
        );
        if (added >= 5) return;
    }

    // Lane 5: Curated 10 Micro-to-Macro seed expansion + BFS Tree Auto-Expand (10K-3M Indian seeds)
    if (seedCursor.idx < SAMPLE_INDIAN_SEEDS.length) {
        const seed = SAMPLE_INDIAN_SEEDS[seedCursor.idx++];
        const res = await enqueueSeedAndLookalikes(seed.handle, {
            workspaceId: WORKSPACE_ID,
            targetCategory: seed.category,
            depth: 1,
            limit: 40,
        }).catch(() => ({ newlyQueued: 0, seedHandle: seed.handle, provider: "none" }));
        if (res.newlyQueued > 0) {
            console.log(`[8K-Harvester] ✅ Seeded @${res.seedHandle} (${res.provider}): +${res.newlyQueued} queued`);
            return;
        }
    }

    // Final fallback: auto-expand BFS tree (10K–3M verified Indian seeds)
    await autoExpandNextSeedInTree({ workspaceId: WORKSPACE_ID }).catch(() => {});
}

async function runDaemon() {
    console.log(
        `[8K-Harvester] 🚀 Starting Autonomous 8K/Day Harvester (target=${DAILY_TARGET}/day, batch=${BATCH_SIZE}, pace=${TICK_INTERVAL_MS / 1000}s)`
    );
    const seedCursor = { idx: 0 };
    let sessionHydrated = 0;
    let tickCount = 0;

    while (true) {
        try {
            tickCount++;
            // Check Meta token pool health before ticking
            const tokens = await getMetaTokenPoolTelemetry();
            const calls24h = tokens.reduce((s, t) => s + t.callsLast24h, 0);
            const activeTokens = tokens.filter((t) => t.status === "active");

            if (calls24h >= DAILY_TARGET) {
                console.log(`[8K-Harvester] 🎯 Daily target reached (${calls24h}/${DAILY_TARGET} calls in 24h). Sleeping 10m...`);
                await sleep(10 * 60 * 1000);
                continue;
            }

            if (activeTokens.length === 0 && tokens.length > 0) {
                const minCooldown = Math.min(...tokens.map((t) => t.cooldownRemainingSec || 300));
                console.log(`[8K-Harvester] ⏳ All Meta tokens in cooldown. Waiting ${minCooldown + 10}s...`);
                await sleep((minCooldown + 10) * 1000);
                continue;
            }

            // 30% Freshness Quota: every 3rd tick, refresh 1 >30d stale Indian creator
            if (tickCount % 3 === 0) {
                await refreshOneStaleCreator();
            }

            await ensureSeedsQueued(seedCursor);

            const tick = await processHarvestQueueBatch({ batchSize: BATCH_SIZE, workspaceId: WORKSPACE_ID });
            sessionHydrated += tick.stored;
            console.log(
                `[8K-Harvester] ⚡ Tick done: processed=${tick.processed} stored=+${tick.stored} emails=${tick.withEmail} skipped=${tick.skipped} | sessionTotal=${sessionHydrated} | tokens24h=${calls24h}/${DAILY_TARGET}`
            );

            // Dynamic pacing based on active Meta token count:
            // 1 active token = 200 calls/hr max -> batch of 4 every 80s (~180 calls/hr, zero 429s!)
            // 2 active tokens = 400 calls/hr max -> batch of 4 every 40s (~360 calls/hr)
            const activeCount = Math.max(1, activeTokens.length);
            const safePaceMs = Math.max(TICK_INTERVAL_MS, Math.ceil((BATCH_SIZE / (activeCount * 180)) * 3600 * 1000));
            const maxHourlyUsed = activeTokens.reduce((s, t) => s + t.callsLastHour, 0);
            const maxHourlyCap = activeCount * 190;

            if (maxHourlyUsed >= maxHourlyCap) {
                console.log(`[8K-Harvester] ⏳ Hourly Meta budget reached (${maxHourlyUsed}/${maxHourlyCap} across ${activeCount} token(s)). Sleeping 5m...`);
                await sleep(5 * 60 * 1000);
                continue;
            }

            if (tick.processed === 0) {
                await sleep(15_000);
            } else {
                await sleep(safePaceMs);
            }
        } catch (err: any) {
            console.error(`[8K-Harvester] ❌ Loop error: ${err?.message || err}`);
            await sleep(20_000);
        }
    }
}

runDaemon().catch((e) => {
    console.error(e);
    process.exit(1);
});
