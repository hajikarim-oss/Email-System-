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
import { pgQuery } from "../server/pg";

const WORKSPACE_ID = process.env.HARVEST_WORKSPACE_ID || "org_troops_outreach";
const BATCH_SIZE = Number(process.env.HARVEST_BATCH_SIZE || 4);
// 2 tokens = 400 calls/hr = ~111 batches of 4 per hour -> 34s interval keeps both tokens comfortably under 200/hr!
const TICK_INTERVAL_MS = Number(process.env.HARVEST_TICK_MS || 34_000);
const DAILY_TARGET = Number(process.env.HARVEST_DAILY_TARGET || 8000);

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

    const matches = Array.from(textBlob.matchAll(/@([a-zA-Z0-9._]{3,30})/g))
        .map((m) => m[1].toLowerCase().replace(/\.+$/, ""))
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

async function ensureSeedsQueued(seedCursor: { idx: number }) {
    const status = await getHarvestQueueStatus(WORKSPACE_ID);
    if (status.pending >= 15) return;

    // 1. Seed from our 10 curated Micro-to-Macro Indian profiles first
    while (seedCursor.idx < SAMPLE_INDIAN_SEEDS.length) {
        const seed = SAMPLE_INDIAN_SEEDS[seedCursor.idx++];
        console.log(`[8K-Harvester] 🌱 Seeding ${seed.tier} @${seed.handle} (${seed.category})...`);
        try {
            const res = await enqueueSeedAndLookalikes(seed.handle, {
                workspaceId: WORKSPACE_ID,
                targetCategory: seed.category,
                depth: 1,
                limit: 55,
            });
            let newlyQueued = res.newlyQueued;
            if (newlyQueued === 0) {
                // SocialCrawl 402 fallback -> extract real Indian @mentions from 35 Reels via $0 Meta Graph!
                newlyQueued = await enqueueFreeMentionLookalikes(seed.handle, seed.category);
                console.log(
                    `[8K-Harvester] 🆓 Meta-Mention Fallback on @${seed.handle}: +${newlyQueued} fresh co-creators queued ($0)`
                );
            } else {
                console.log(
                    `[8K-Harvester] ✅ Seeded @${res.seedHandle}: +${newlyQueued} queued (provider=${res.provider})`
                );
            }
            if (newlyQueued >= 5) return;
        } catch (err: any) {
            console.warn(`[8K-Harvester] ⚠️ Seed @${seed.handle} failed: ${err?.message || err}`);
        }
    }

    // 2. Once all 10 sample seeds are expanded, auto-expand BFS children (or $0 mention fallback on latest completed creators!)
    console.log(`[8K-Harvester] 🌿 Expanding next verified BFS seed in tree...`);
    try {
        const exp = await autoExpandNextSeedInTree({ workspaceId: WORKSPACE_ID });
        if ((exp.newlyQueued || 0) > 0) {
            console.log(`[8K-Harvester] ✅ BFS expanded @${exp.seedHandle}: +${exp.newlyQueued} queued`);
            return;
        }
        // Fallback: pick a recently hydrated Indian creator and mine their 35 Reel @mentions for $0
        const recent = await pgQuery<{ handle: string; category: string }>(
            `SELECT "handle", COALESCE("category", 'Lifestyle') AS "category"
             FROM "Creator"
             WHERE "indiaSignal" = true AND "followersCount" BETWEEN 15000 AND 600000
             ORDER BY RANDOM() LIMIT 1`
        ).catch(() => []);
        if (recent[0]) {
            const added = await enqueueFreeMentionLookalikes(recent[0].handle, recent[0].category);
            console.log(`[8K-Harvester] 🆓 BFS Meta-Mention Fallback on ${recent[0].handle}: +${added} queued ($0)`);
        }
    } catch (err: any) {
        console.warn(`[8K-Harvester] ⚠️ BFS expand failed: ${err?.message || err}`);
    }
}

async function runDaemon() {
    console.log(
        `[8K-Harvester] 🚀 Starting Autonomous 8K/Day Harvester (target=${DAILY_TARGET}/day, batch=${BATCH_SIZE}, pace=${TICK_INTERVAL_MS / 1000}s)`
    );
    const seedCursor = { idx: 0 };
    let sessionHydrated = 0;

    while (true) {
        try {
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

            await ensureSeedsQueued(seedCursor);

            const tick = await processHarvestQueueBatch({ batchSize: BATCH_SIZE, workspaceId: WORKSPACE_ID });
            sessionHydrated += tick.stored;
            console.log(
                `[8K-Harvester] ⚡ Tick done: processed=${tick.processed} stored=+${tick.stored} emails=${tick.withEmail} skipped=${tick.skipped} | sessionTotal=${sessionHydrated} | tokens24h=${calls24h}/${DAILY_TARGET}`
            );

            if (tick.processed === 0) {
                await sleep(15_000);
            } else {
                await sleep(TICK_INTERVAL_MS);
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
