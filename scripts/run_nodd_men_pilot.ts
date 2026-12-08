/**
 * NODD MEN Local Pilot Runner (scripts/run_nodd_men_pilot.ts)
 * -----------------------------------------------------------
 * Supports two modes (runs locally against your active DB tunnel):
 *   1. `--mode=dry-run` (default, $0): Tests YouTube v3 -> Meta Graph -> 3-Stage Email Waterfall ->
 *      RLS-isolated `org_nodd_men` ingestion (`DiscoveryBatch` + `CreatorIdentity` + `CreatorAdmissionEvent`).
 *   2. `--mode=apify-pilot`: Runs the real Apify Brand-Tagged + Cookie-Free Hydration pilot (~$2)
 *      across 5 Indian men's grooming/skincare brands (`beardo.official`, `minimalist__`, `themancompany`, `letshyphen`, `snitch.co.in`).
 */

import {
    NODD_MEN_WORKSPACE_ID,
    discoverBrandTaggedCandidates,
    discoverHashtagReelCandidates,
    discoverYoutubeCrossLinkCandidates,
    hydrateProfilesCookieFree,
    ingestBatchIntoWorkspace,
    type HydratedProfile,
} from "../server/nodd_discovery_pipeline";
import { lookupAndSyncInstagramProfile } from "../server/instagram_graph";
import { withTenantTransaction } from "../server/pg";

async function main() {
    const mode = process.argv.find((a) => a.startsWith("--mode="))?.split("=")[1] || "dry-run";
    console.log(`=== NODD MEN Local Pilot Runner (mode=${mode}, workspace=${NODD_MEN_WORKSPACE_ID}) ===`);

    if (mode === "1k-test") {
        // Pure Indian Men's Grooming, Men's Skincare & Menswear brands (Layer 1: ~700 raw tagged posts)
        const menBrands = [
            "beardo.official",
            "ustraa",
            "themancompany",
            "bombayshavingcompany",
            "manmatters",
            "nykaaman",
            "urbangabru",
            "spruceshaveclub",
            "snitch.co.in",
            "thedermacoindia",
        ];
        // Pure Indian Men's Grooming, Skincare & Menswear hashtags (Layer 2: ~300 raw posts)
        const menHashtags = [
            "mensgroomingindia",
            "mensskincareindia",
            "mensfashionindia",
            "nykaaman",
            "snitchhaul",
            "menslifestyleindia",
        ];

        console.log(`\n[1K TEST] Step 1/4: Layer 1 Brand-Tagged Discovery across ${menBrands.length} Indian Men's brands...`);
        const brandDisc = await discoverBrandTaggedCandidates(menBrands, 70);
        console.log(`  -> Layer 1 found ${brandDisc.candidates.length} unique brand-tagged handles (cost=$${brandDisc.costUsd.toFixed(4)})`);

        console.log(`\n[1K TEST] Step 2/4: Layer 2 Hashtag Discovery across ${menHashtags.length} Indian Men's hashtags...`);
        const hashDisc = await discoverHashtagReelCandidates(menHashtags, 50);
        console.log(`  -> Layer 2 found ${hashDisc.candidates.length} unique hashtag handles (cost=$${hashDisc.costUsd.toFixed(4)})`);

        // Merge & deduplicate by canonicalKey (brand_tagged takes priority over hashtag)
        const mergedMap = new Map<string, (typeof brandDisc.candidates)[number]>();
        for (const c of [...brandDisc.candidates, ...hashDisc.candidates]) {
            if (!mergedMap.has(c.canonicalKey)) mergedMap.set(c.canonicalKey, c);
        }
        // Cap hydration at 650 unique handles to stay safely inside Apify $3.13 remaining balance
        const allCandidates = Array.from(mergedMap.values()).slice(0, 650);
        console.log(`\n[1K TEST] Step 3/4: Cookie-Free Profile Hydration on ${allCandidates.length} unique handles (batches of 80)...`);
        const { hydrated, incompleteHandles, totalCostUsd: hydrateCost } = await hydrateProfilesCookieFree(
            allCandidates.map((c) => c.platformHandle),
            80
        );
        console.log(
            `  -> Hydrated ${hydrated.size}/${allCandidates.length} profiles (incomplete=${incompleteHandles.length}, cost=$${hydrateCost.toFixed(4)})`
        );

        console.log(`\n[1K TEST] Step 4/4: Strict Indian Gate + NODD MEN Brand-Fit Gate + 3-Stage $0 Email Waterfall -> org_nodd_men...`);
        const res = await ingestBatchIntoWorkspace({
            workspaceId: NODD_MEN_WORKSPACE_ID,
            channel: "brand_tagged",
            sourceList: [...menBrands, ...menHashtags.map((h) => `#${h}`)],
            actorId: "apify~instagram-tagged-scraper+hashtag-scraper+profile-scraper",
            actorRunId: brandDisc.runId || hashDisc.runId,
            costUsd: brandDisc.costUsd + hashDisc.costUsd + hydrateCost,
            candidates: allCandidates,
            hydratedMap: hydrated,
            incompleteHandles,
            minFollowers: 3000,
            requireEmail: false,
        });

        console.log("\n=== NODD MEN 1K CREATOR TEST RESULT ===");
        console.log(
            JSON.stringify(
                {
                    rawDiscoveredBrandTagged: brandDisc.candidates.length,
                    rawDiscoveredHashtags: hashDisc.candidates.length,
                    uniqueSentToHydration: allCandidates.length,
                    hydratedCount: hydrated.size,
                    incompleteHydration: incompleteHandles.length,
                    totalApifyCostUsd: Number((brandDisc.costUsd + hashDisc.costUsd + hydrateCost).toFixed(4)),
                    ...res,
                    emailYieldPct: res.admitted > 0 ? Number(((res.withEmail / res.admitted) * 100).toFixed(1)) : 0,
                },
                null,
                2
            )
        );
        process.exit(0);
    }

    if (mode === "apify-pilot") {
        const seedBrands = ["beardo.official", "minimalist__", "themancompany", "letshyphen", "snitch.co.in"];
        console.log(`Layer 1: Apify Brand-Tagged Discovery across ${seedBrands.join(", ")}...`);
        const disc = await discoverBrandTaggedCandidates(seedBrands, 30);
        console.log(`Discovered ${disc.candidates.length} unique brand-tagged handles (cost=$${disc.costUsd.toFixed(4)})`);

        const { hydrated, incompleteHandles, totalCostUsd } = await hydrateProfilesCookieFree(
            disc.candidates.map((c) => c.platformHandle)
        );
        console.log(
            `Hydrated ${hydrated.size}/${disc.candidates.length} profiles cookie-free (incomplete=${incompleteHandles.length}, cost=$${totalCostUsd.toFixed(4)})`
        );

        const res = await ingestBatchIntoWorkspace({
            workspaceId: NODD_MEN_WORKSPACE_ID,
            channel: "brand_tagged",
            sourceList: seedBrands,
            actorId: "apify~instagram-tagged-scraper",
            actorRunId: disc.runId,
            costUsd: disc.costUsd + totalCostUsd,
            candidates: disc.candidates,
            hydratedMap: hydrated,
            incompleteHandles,
            minFollowers: 3000,
            requireEmail: false,
        });
        console.log("=== APIFY PILOT RESULT ===");
        console.log(JSON.stringify(res, null, 2));
        process.exit(0);
    }

    if (mode === "hashtag-pilot") {
        const tags = ["mensskincareindia", "grwmindia", "nykaaman", "indianugccreator", "skincareindia"];
        console.log(`Layer 2: Apify Hashtag Reel Discovery across ${tags.join(", ")}...`);
        const disc = await discoverHashtagReelCandidates(tags, 30);
        const { hydrated, incompleteHandles, totalCostUsd } = await hydrateProfilesCookieFree(
            disc.candidates.map((c) => c.platformHandle)
        );
        const res = await ingestBatchIntoWorkspace({
            workspaceId: NODD_MEN_WORKSPACE_ID,
            channel: "hashtag",
            sourceList: tags,
            actorId: "apify~instagram-hashtag-scraper",
            actorRunId: disc.runId,
            costUsd: disc.costUsd + totalCostUsd,
            candidates: disc.candidates,
            hydratedMap: hydrated,
            incompleteHandles,
            minFollowers: 3000,
            requireEmail: false,
        });
        console.log("=== HASHTAG PILOT RESULT ===");
        console.log(JSON.stringify(res, null, 2));
        process.exit(0);
    }

    // Default: $0 dry-run using YouTube v3 + free Meta Graph hydration on 12 handles
    const ytQueries = [
        { niche: "mens skincare routine", city: "Mumbai" },
        { niche: "mens grooming GRWM", city: "Delhi" },
    ];
    console.log("Layer 3 ($0): YouTube India Shorts -> IG Cross-Link Discovery...");
    const disc = await discoverYoutubeCrossLinkCandidates(ytQueries, 15);
    const sample = disc.candidates.slice(0, 12);
    console.log(`Discovered ${disc.candidates.length} handles via YouTube v3; hydrating sample of ${sample.length} via free Meta Graph...`);

    const hydratedMap = new Map<string, HydratedProfile>();
    const incompleteHandles: string[] = [];
    for (const c of sample) {
        const prof = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (txQuery) =>
            lookupAndSyncInstagramProfile(txQuery, {
                token: "new",
                handle: c.platformHandle,
                workspaceId: NODD_MEN_WORKSPACE_ID,
            })
        ).catch(() => null);
        if (!prof || !prof.followersCount) {
            incompleteHandles.push(c.platformHandle);
            continue;
        }
        hydratedMap.set(c.platformHandle, {
            platformHandle: c.platformHandle,
            fullName: prof.fullName || c.platformHandle,
            biography: prof.biography || "",
            externalUrl: prof.website || undefined,
            profilePictureUrl: prof.profilePictureUrl || undefined,
            followersCount: Number(prof.followersCount || 0),
            followingCount: Number(prof.followingCount || 0),
            postsCount: Number(prof.postsCount || 0),
            isPrivate: false,
            isVerified: Boolean(prof.isVerified),
            recentCaptions: (prof.recentMedia || []).map((m) => String(m?.caption || "")).filter(Boolean),
            sampleReelUrl: prof.recentMedia?.[0]?.permalink,
        });
    }

    const res = await ingestBatchIntoWorkspace({
        workspaceId: NODD_MEN_WORKSPACE_ID,
        channel: "youtube_crosslink",
        sourceList: ytQueries.map((q) => `${q.niche} (${q.city})`),
        candidates: sample,
        hydratedMap,
        incompleteHandles,
        minFollowers: 3000,
        requireEmail: false,
    });
    console.log("=== $0 DRY-RUN RESULT ===");
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
}

main().catch((e) => {
    console.error("PILOT FAILED:", e);
    process.exit(1);
});
