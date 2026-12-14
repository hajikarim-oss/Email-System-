/**
 * NODD MEN — SocialCrawl Max-Yield Instagram Lookalike Harvester
 *
 * Maximizes unique Indian creator discovery per SocialCrawl credit:
 *   - Uses ONLY `GET /v1/instagram/similar?handle=<seed>&limit=80` (5 credits flat, NO `include=profile`)
 *     -> up to 80 lookalike accounts per 5 credits (= 16 handles/credit!).
 *   - Picks maximally diverse 25K–180K verified Indian Email-Ready seeds from `org_nodd_men`
 *     across distinct states & target niches (excluding bridal MUA, salons, clinics, fitness coaches).
 *   - Tracks expanded seeds in `"CreatorExpandedSeed"` so future API keys never duplicate a seed.
 *   - Pre-filters obvious foreign/brand/salon/academy/MUA `display_name`s BEFORE enqueuing.
 *   - Deduplicates against `"Creator"` & `"CreatorHarvestQueue"` and enqueues brand-new handles
 *     directly into `org_nodd_men`'s `"CreatorHarvestQueue"` (`PENDING`) for $0 VPS Meta Graph hydration.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_socialcrawl_lookalike.ts --api-key=sc_... --seeds=19
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID } from "../server/nodd_discovery_pipeline";

const API_KEY = (
    process.argv.find((a) => a.startsWith("--api-key="))?.split("=").slice(1).join("=") ||
    process.env.SOCIALCRAWL_API_KEY ||
    ""
).trim();

const MAX_SEEDS = Math.max(
    1,
    Number(process.argv.find((a) => a.startsWith("--seeds="))?.split("=")[1] || 19)
);
const LIMIT_PER_SEED = Math.min(
    80,
    Math.max(1, Number(process.argv.find((a) => a.startsWith("--limit="))?.split("=")[1] || 80))
);

const NOISE_DISPLAY_RE =
    /\b(dubai|uae|usa|united states|uk|london|canada|toronto|australia|pakistan|lahore|karachi|islamabad|bangladesh|dhaka|nepal|kathmandu|singapore|malaysia|makeup artist|bridal|makeover|academy|salon|parlour|parlor|skin clinic|derma clinic|clinic|hospital|pharmacy|boutique|jewellery|jewelry|official store|store|wholesale|manufacturer|agency|media|memes?|fan\s?page|fitness coach|gym trainer)\b/i;

const NOISE_HANDLE_RE =
    /(?:makeover|bridal|mua$|_mua|salon|academy|clinic|hospital|pharmacy|store$|_store|officialstore|boutique|jewels|jewellery|agency|media$|memes?$|fanpage|_fp$|_fc$|wholesale|enterprise|pvtltd)/i;

interface SeedRow {
    handle: string;
    followersCount: number;
    state: string;
    publicBio: string;
}

interface SocialCrawlItem {
    author?: {
        id?: string;
        username?: string;
        display_name?: string;
        is_verified?: boolean;
    };
    username?: string;
    handle?: string;
    display_name?: string;
}

async function selectDiverseSeeds(limit: number): Promise<SeedRow[]> {
    return withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        // Pull top diverse verified Indian Email-Ready target-niche creators (25K–180K)
        // that have NOT already been expanded in CreatorExpandedSeed
        const rows = await tx<SeedRow>(
            `SELECT
                lower(replace(c.handle, '@', '')) AS handle,
                COALESCE(c."followersCount", 0) AS "followersCount",
                COALESCE(NULLIF(trim(c.state), ''), 'Unknown') AS state,
                COALESCE(c."publicBio", '') AS "publicBio"
             FROM "Creator" c
             WHERE c."workspaceId" = $1
               AND c."archivedAt" IS NULL
               AND c."primaryEmail" IS NOT NULL AND c."primaryEmail" <> ''
               AND COALESCE(c."followersCount", 0) BETWEEN 25000 AND 180000
               AND lower(COALESCE(c."publicBio", '')) ~ '(skincare|grooming|beauty|haircare|mens|beard|fragrance|selfcare|ugc|fashion|style|lifestyle|routine|derma)'
               AND lower(COALESCE(c."publicBio", '')) !~ '(makeup artist|bridal|makeover|academy|salon|clinic|fitness coach|gym trainer|dubai|pakistan|usa|london)'
               AND lower(replace(c.handle, '@', '')) !~ '(makeover|bridal|mua$|salon|academy|clinic|store$|official)'
               AND NOT EXISTS (
                   SELECT 1 FROM "CreatorExpandedSeed" ces
                   WHERE lower(replace(ces.handle, '@', '')) = lower(replace(c.handle, '@', ''))
               )
             ORDER BY COALESCE(c."followersCount", 0) DESC
             LIMIT 300`,
            [NODD_MEN_WORKSPACE_ID]
        );

        // Spread across distinct Indian states first, then fill remaining slots
        const picked: SeedRow[] = [];
        const seenStates = new Set<string>();
        const seenHandles = new Set<string>();

        for (const r of rows) {
            if (picked.length >= limit) break;
            if (r.state !== "Unknown" && !seenStates.has(r.state) && !seenHandles.has(r.handle)) {
                seenStates.add(r.state);
                seenHandles.add(r.handle);
                picked.push(r);
            }
        }
        for (const r of rows) {
            if (picked.length >= limit) break;
            if (!seenHandles.has(r.handle)) {
                seenHandles.add(r.handle);
                picked.push(r);
            }
        }
        return picked;
    });
}

async function fetchSocialCrawlSimilar(seedHandle: string): Promise<{
    items: Array<{ username: string; displayName: string }>;
    creditsUsed: number;
    creditsRemaining: number | null;
    cached: boolean;
    error?: string;
}> {
    const url = `https://www.socialcrawl.dev/v1/instagram/similar?handle=${encodeURIComponent(seedHandle)}&limit=${LIMIT_PER_SEED}`;
    const res = await fetch(url, {
        headers: {
            "x-api-key": API_KEY,
            "Accept": "application/json",
        },
        signal: AbortSignal.timeout(30_000),
    });

    const creditsUsedHeader = Number(res.headers.get("x-credits-used") || 0);
    const creditsRemainingHeader = res.headers.get("x-credits-remaining");
    const creditsRemaining = creditsRemainingHeader !== null ? Number(creditsRemainingHeader) : null;

    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return {
            items: [],
            creditsUsed: creditsUsedHeader,
            creditsRemaining,
            cached: false,
            error: `HTTP ${res.status}: ${errText.slice(0, 200)}`,
        };
    }

    const json = (await res.json()) as any;
    const rawItems: SocialCrawlItem[] = Array.isArray(json?.data?.items)
        ? json.data.items
        : Array.isArray(json?.data)
            ? json.data
            : [];

    const items = rawItems
        .map((it) => {
            const username = String(it?.author?.username || it?.username || it?.handle || "")
                .replace(/^@+/, "")
                .toLowerCase()
                .trim();
            const displayName = String(it?.author?.display_name || it?.display_name || "").trim();
            return { username, displayName };
        })
        .filter((it) => /^[a-z0-9_.]{2,30}$/.test(it.username));

    return {
        items,
        creditsUsed: Number(json?.credits_used ?? creditsUsedHeader ?? 5),
        creditsRemaining: json?.credits_remaining !== undefined ? Number(json.credits_remaining) : creditsRemaining,
        cached: Boolean(json?.cached),
    };
}

async function main() {
    if (!API_KEY) {
        console.error("Missing --api-key=sc_... or SOCIALCRAWL_API_KEY env var.");
        process.exit(1);
    }

    console.log(`=== NODD MEN SocialCrawl Lookalike Harvest (maxSeeds=${MAX_SEEDS}, limit=${LIMIT_PER_SEED}, no include=profile) ===`);

    const seeds = await selectDiverseSeeds(MAX_SEEDS);
    console.log(`Selected ${seeds.length} diverse verified Indian seeds across ${new Set(seeds.map((s) => s.state)).size} states.`);

    // Load all existing handles in org_nodd_men Creator + CreatorHarvestQueue once for fast O(1) dedupe
    const existingSet = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const [cRows, qRows] = await Promise.all([
            tx<{ h: string }>(
                `SELECT lower(replace(handle, '@', '')) AS h FROM "Creator" WHERE "workspaceId" = $1`,
                [NODD_MEN_WORKSPACE_ID]
            ),
            tx<{ h: string }>(
                `SELECT lower(replace(handle, '@', '')) AS h FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1`,
                [NODD_MEN_WORKSPACE_ID]
            ),
        ]);
        const s = new Set<string>();
        for (const r of cRows) if (r.h) s.add(r.h);
        for (const r of qRows) if (r.h) s.add(r.h);
        return s;
    });
    console.log(`Loaded ${existingSet.size} existing DB + Queue handles for instant dedupe.`);

    let totalCreditsUsed = 0;
    let lastCreditsRemaining: number | null = null;
    let totalRawReturned = 0;
    let totalNoiseFiltered = 0;
    let totalDupSkipped = 0;
    let totalNewlyQueued = 0;
    let seedsProcessed = 0;

    for (const seed of seeds) {
        if (lastCreditsRemaining !== null && lastCreditsRemaining < 5) {
            console.log(`Stopping cleanly: credits_remaining=${lastCreditsRemaining} (< 5).`);
            break;
        }

        const res = await fetchSocialCrawlSimilar(seed.handle);
        if (res.error) {
            console.warn(`  [Seed @${seed.handle}] ERROR: ${res.error}`);
            if (/402|insufficient|credit/i.test(res.error)) break;
            continue;
        }

        seedsProcessed++;
        totalCreditsUsed += res.creditsUsed;
        if (res.creditsRemaining !== null) lastCreditsRemaining = res.creditsRemaining;
        totalRawReturned += res.items.length;

        const freshForSeed: string[] = [];
        let seedNoise = 0;
        let seedDup = 0;

        for (const item of res.items) {
            if (NOISE_HANDLE_RE.test(item.username) || NOISE_DISPLAY_RE.test(item.displayName)) {
                seedNoise++;
                totalNoiseFiltered++;
                continue;
            }
            if (existingSet.has(item.username)) {
                seedDup++;
                totalDupSkipped++;
                continue;
            }
            existingSet.add(item.username);
            freshForSeed.push(item.username);
        }

        let insertedCount = 0;
        if (freshForSeed.length > 0) {
            const ids = freshForSeed.map(() => `hq_${crypto.randomBytes(8).toString("hex")}`);
            const depths = freshForSeed.map(() => 1);
            insertedCount = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                const ins = await tx<{ id: string }>(
                    `INSERT INTO "CreatorHarvestQueue" ("id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory", "status")
                     SELECT u.id, $1, u.handle, $2, u.depth, 'socialcrawl_similar', 'PENDING'
                     FROM UNNEST($3::text[], $4::text[], $5::int[]) AS u(id, handle, depth)
                     ON CONFLICT ("handle") DO NOTHING
                     RETURNING "id"`,
                    [NODD_MEN_WORKSPACE_ID, `@${seed.handle}`, ids, freshForSeed, depths]
                );
                await tx(
                    `INSERT INTO "CreatorExpandedSeed" ("handle", "provider", "lookalikesFound")
                     VALUES ($1, 'socialcrawl_similar', $2)
                     ON CONFLICT ("handle") DO UPDATE SET "lookalikesFound" = EXCLUDED."lookalikesFound", "expandedAt" = NOW()`,
                    [seed.handle, res.items.length]
                ).catch(() => {});
                return ins.length;
            });
            totalNewlyQueued += insertedCount;
        } else {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                await tx(
                    `INSERT INTO "CreatorExpandedSeed" ("handle", "provider", "lookalikesFound")
                     VALUES ($1, 'socialcrawl_similar', $2)
                     ON CONFLICT ("handle") DO UPDATE SET "lookalikesFound" = EXCLUDED."lookalikesFound", "expandedAt" = NOW()`,
                    [seed.handle, res.items.length]
                ).catch(() => {});
            });
        }

        console.log(
            `  [${seedsProcessed}/${seeds.length}] @${seed.handle} (${seed.state}, ${Math.round(seed.followersCount / 1000)}K) -> ` +
            `raw=${res.items.length}, +queued=${insertedCount}, noise=${seedNoise}, dup=${seedDup} | ` +
            `cost=${res.creditsUsed}cr, rem=${res.creditsRemaining ?? "?"}`
        );
    }

    console.log("\n=== SOCIALCRAWL LOOKALIKE HARVEST SUMMARY ===", JSON.stringify({
        seedsProcessed,
        totalCreditsUsed,
        creditsRemaining: lastCreditsRemaining,
        totalRawReturned,
        avgRawPerSeed: seedsProcessed ? Number((totalRawReturned / seedsProcessed).toFixed(1)) : 0,
        rawPerCredit: totalCreditsUsed ? Number((totalRawReturned / totalCreditsUsed).toFixed(2)) : 0,
        totalNoiseFiltered,
        totalDupSkipped,
        totalNewlyQueued,
        newlyQueuedPerCredit: totalCreditsUsed ? Number((totalNewlyQueued / totalCreditsUsed).toFixed(2)) : 0,
    }, null, 2));
}

main().catch((e) => {
    console.error("SOCIALCRAWL HARVEST FAILED:", e);
    process.exit(1);
});
