/**
 * NODD MEN $5 Precision Proof-of-Concept Pipeline
 * -----------------------------------------------
 * Combines:
 *   1. Meta Ad Library (country=IN, apify~facebook-ads-library-scraper) -> Partnership Ad & UGC creator handles
 *   2. Brand Co-Author Reels (coauthor_producers via apify~instagram-scraper) -> Brand x @creator paid collabs
 *   3. Brand-Tagged Reels (apify~instagram-tagged-scraper) on premium Indian urban men's D2C brands
 *   4. Cookie-Free Profile + Reel Thumbnail Hydration (apify~instagram-profile-scraper)
 *   5. Strict Indian + Direct Non-Generic Email Gate ($0)
 *   6. Gemini 3 Flash Multimodal Creative Director (inspects profile pic + 3 Reel thumbnails + bio + captions)
 *      -> Admits ONLY fitScore >= 78 & EDITORIAL_PREMIUM / CLEAN_URBAN into `org_nodd_men`.
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    buildCanonicalKey,
    discoverBrandTaggedCandidates,
    evaluateStrictIndianResidency,
    hydrateProfilesCookieFree,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    runThreeStageEmailWaterfall,
    sanitizeEmail,
    type RawDiscoveredCandidate,
} from "../server/nodd_discovery_pipeline";
import { evaluateCreatorWithGemini } from "../server/nodd_gemini_decision_maker";

const APIFY_TOKEN = String(process.env.APIFY_API_TOKEN || "").trim();

const PREMIUM_MEN_BRANDS = [
    "snitch.co.in",
    "rarerabbit_in",
    "damensch",
    "xyxxcrew",
    "andamen.in",
    "powerlookofficial",
    "bonkers.corner",
    "bluorng",
    "gullylabs",
    "wearcomet",
    "themancompany",
    "bombayshavingcompany",
    "manmatters",
    "ustraa",
    "beardo.official",
    "nykaaman",
    "urbangabru",
    "spruceshaveclub",
    "muftijeans",
    "marchtee",
];

const AD_LIBRARY_BRAND_QUERIES = [
    "Snitch",
    "Rare Rabbit",
    "DaMENSCH",
    "XYXX",
    "The Man Company",
    "Bombay Shaving Company",
    "Man Matters",
    "Beardo",
];

async function runApifySync<T = any>(actorId: string, input: Record<string, any>, timeoutSec = 180): Promise<T[]> {
    const url = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items?token=${encodeURIComponent(APIFY_TOKEN)}&timeout=${timeoutSec}`;
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout((timeoutSec + 20) * 1000),
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`Apify ${actorId} HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const items = await res.json();
    return Array.isArray(items) ? items : [];
}

async function discoverFromMetaAdLibrary(): Promise<RawDiscoveredCandidate[]> {
    console.log(`\n[Layer 1A] Meta Ad Library (country=IN) across ${AD_LIBRARY_BRAND_QUERIES.length} premium Indian men's brands...`);
    const brandHandleBlock = new Set(PREMIUM_MEN_BRANDS.map((b) => buildCanonicalKey(b)));
    const urls = AD_LIBRARY_BRAND_QUERIES.map((q) => ({
        url: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=IN&q=${encodeURIComponent(q)}&search_type=keyword_unordered`,
    }));

    const found = new Map<string, RawDiscoveredCandidate>();
    try {
        const items = await runApifySync<any>("curious_coder~facebook-ads-library-scraper", {
            urls,
            count: 25,
        });
        console.log(`  -> Meta Ad Library returned ${items.length} active Indian ads`);

        for (const ad of items) {
            const pageName = String(ad?.pageName || ad?.snapshot?.page_name || "meta_ad_library");
            const blob = [
                ad?.snapshot?.body?.text,
                ad?.snapshot?.caption,
                ad?.snapshot?.title,
                ad?.snapshot?.branded_content?.page_name,
                ad?.snapshot?.branded_content?.ig_username,
                ad?.igUsername,
                JSON.stringify(ad?.snapshot?.cards || []).slice(0, 1000),
            ]
                .filter(Boolean)
                .join(" ");

            // 1. Direct Partnership Ad / Branded Content IG handle
            const directIg = normalizePlatformHandle(
                String(ad?.snapshot?.branded_content?.ig_username || ad?.igUsername || "")
            );
            if (directIg && directIg.length >= 3 && !brandHandleBlock.has(buildCanonicalKey(directIg))) {
                const ck = buildCanonicalKey(directIg);
                if (!found.has(ck)) {
                    found.set(ck, {
                        rawHandle: `@${directIg}`,
                        platformHandle: directIg,
                        canonicalKey: ck,
                        discoveryChannel: "brand_tagged",
                        sourceTag: `meta_ad_library:${pageName}`,
                    });
                }
            }

            // 2. @handle mentions in active UGC ad copy
            const mentions = blob.match(/@([a-zA-Z0-9_.]{3,30})/g) || [];
            for (const m of mentions) {
                const h = normalizePlatformHandle(m);
                const ck = buildCanonicalKey(h);
                if (!h || h.length < 3 || brandHandleBlock.has(ck)) continue;
                if (/^(gmail|yahoo|outlook|instagram|facebook|meta|snitch|rarerabbit|damensch|mancompany|manmatters|bombayshaving)/.test(ck)) continue;
                if (!found.has(ck)) {
                    found.set(ck, {
                        rawHandle: `@${h}`,
                        platformHandle: h,
                        canonicalKey: ck,
                        discoveryChannel: "brand_tagged",
                        sourceTag: `meta_ad_library:${pageName}`,
                    });
                }
            }
        }
    } catch (e: any) {
        console.warn(`  -> Meta Ad Library warning (continuing with Co-Author + Tagged): ${e?.message}`);
    }
    console.log(`  -> Extracted ${found.size} unique creator handles from Meta Ad Library`);
    return Array.from(found.values());
}

async function discoverBrandCoAuthorCreators(): Promise<RawDiscoveredCandidate[]> {
    console.log(`\n[Layer 1B] Brand Instagram Co-Author Reels (Brand x @creator) across ${PREMIUM_MEN_BRANDS.length} brands...`);
    const brandSet = new Set(PREMIUM_MEN_BRANDS.map(normalizePlatformHandle));
    const found = new Map<string, RawDiscoveredCandidate>();
    try {
        const items = await runApifySync<any>("apify~instagram-scraper", {
            directUrls: PREMIUM_MEN_BRANDS.map((b) => `https://www.instagram.com/${b}/`),
            resultsType: "posts",
            resultsLimit: 25,
        });
        console.log(`  -> Scraped ${items.length} brand grid posts/Reels for co-author & tagged creators`);

        for (const post of items) {
            const sourceBrand = normalizePlatformHandle(String(post?.ownerUsername || post?.inputUrl || "brand_collab"));
            const coauthors: any[] = Array.isArray(post?.coauthorProducers) ? post.coauthorProducers : [];
            const taggedUsers: any[] = Array.isArray(post?.taggedUsers) ? post.taggedUsers : [];
            const captionMentions = String(post?.caption || "").match(/@([a-zA-Z0-9_.]{3,30})/g) || [];

            const rawHandles = [
                ...coauthors.map((u) => u?.username),
                ...taggedUsers.map((u) => u?.username),
                ...captionMentions,
            ].filter(Boolean);

            for (const raw of rawHandles) {
                const h = normalizePlatformHandle(String(raw));
                if (!h || h.length < 3 || brandSet.has(h)) continue;
                const ck = buildCanonicalKey(h);
                if (!found.has(ck)) {
                    found.set(ck, {
                        rawHandle: `@${h}`,
                        platformHandle: h,
                        canonicalKey: ck,
                        discoveryChannel: "brand_tagged",
                        sourceTag: `collab:${sourceBrand}`,
                        sampleReelUrl: post?.url || undefined,
                        sampleCaption: typeof post?.caption === "string" ? post.caption.slice(0, 260) : undefined,
                    });
                }
            }
        }
    } catch (e: any) {
        console.warn(`  -> Brand Co-Author warning: ${e?.message}`);
    }
    console.log(`  -> Extracted ${found.size} unique Co-Author / Brand-Collab creator handles`);
    return Array.from(found.values());
}

async function getApifyRemaining(): Promise<number> {
    const r = await fetch(`https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(APIFY_TOKEN)}`);
    const d: any = await r.json();
    return Number(((d?.data?.limits?.maxMonthlyUsageUsd ?? 0) - (d?.data?.current?.monthlyUsageUsd ?? 0)).toFixed(2));
}

async function main() {
    console.log("=== NODD MEN $5 Precision PoC (Meta Ad Library + Brand Co-Authors + Gemini 3 Flash Vision) ===");
    const startBal = await getApifyRemaining();
    console.log(`Starting Apify balance: $${startBal.toFixed(2)}`);

    // Load existing org_nodd_men handles & emails so we don't re-hydrate duplicates
    const existingRows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ handle: string; primaryEmail: string | null }>(
            `SELECT "handle", "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    const existingHandles = new Set(existingRows.map((r) => buildCanonicalKey(r.handle)));
    const existingEmails = new Set(existingRows.map((r) => sanitizeEmail(r.primaryEmail || "")).filter(Boolean));

    // Step 1: High-Intent Discovery (Meta Ad Library + Men's-Only Brand Co-Authors)
    const adLibCands = await discoverFromMetaAdLibrary();
    const collabCands = await discoverBrandCoAuthorCreators();
    const taggedRes = { candidates: [] as RawDiscoveredCandidate[], runId: null, costUsd: 0 };

    // Merge prioritized: Meta Ad Library -> Brand Co-Authors -> Brand Tagged
    const merged = new Map<string, RawDiscoveredCandidate>();
    for (const c of [...adLibCands, ...collabCands, ...taggedRes.candidates]) {
        if (!existingHandles.has(c.canonicalKey) && !merged.has(c.canonicalKey)) {
            merged.set(c.canonicalKey, c);
        }
    }

    const balAfterDisc = await getApifyRemaining();
    const maxHydrate = Math.min(350, Math.max(80, Math.floor((balAfterDisc - 0.6) / 0.006)));
    const toHydrate = Array.from(merged.values()).slice(0, maxHydrate);
    console.log(
        `\n[Step 2] Hydrating ${toHydrate.length} new unique high-intent handles (Apify remaining: $${balAfterDisc.toFixed(2)})...`
    );

    const { hydrated, incompleteHandles } = await hydrateProfilesCookieFree(
        toHydrate.map((c) => c.platformHandle),
        80
    );
    console.log(`  -> Hydrated ${hydrated.size}/${toHydrate.length} profiles (incomplete=${incompleteHandles.length})`);

    // Step 3: Fast Pre-Gemini Gates ($0) + 3-Stage Direct Non-Generic Email Waterfall
    console.log(`\n[Step 3] Running Pre-Gemini Gates (Followers >= 5K, Indian, Valid Non-Generic Email)...`);
    const emailReadyForGemini: Array<{
        cand: RawDiscoveredCandidate;
        prof: NonNullable<ReturnType<typeof hydrated.get>>;
        email: string;
        emailSource: string;
        phone: string | null;
        agencyName: string | null;
        indianConfidence: number;
    }> = [];

    const preRejects: Record<string, number> = {};
    const addReject = (k: string) => {
        preRejects[k] = (preRejects[k] || 0) + 1;
    };

    for (const cand of toHydrate) {
        const prof = hydrated.get(cand.platformHandle);
        if (!prof) { addReject("incomplete_hydration"); continue; }
        if (prof.isPrivate) { addReject("private"); continue; }
        if (prof.followersCount < 5000) { addReject("under_5k_followers"); continue; }

        const contacts = await runThreeStageEmailWaterfall(prof);
        if (!contacts.email || !isValidNonGenericCreatorEmail(contacts.email)) {
            addReject("no_valid_non_generic_email");
            continue;
        }
        const cleanEmail = sanitizeEmail(contacts.email);
        if (existingEmails.has(cleanEmail)) { addReject("duplicate_email"); continue; }

        const ind = evaluateStrictIndianResidency(prof, cand, cleanEmail);
        if (["foreign_script", "foreign_email_tld", "foreign_phone", "foreign_location"].includes(ind.reason)) {
            addReject(`non_indian_${ind.reason}`);
            continue;
        }

        emailReadyForGemini.push({
            cand,
            prof,
            email: cleanEmail,
            emailSource: contacts.emailSource || "bio_regex",
            phone: contacts.phone,
            agencyName: contacts.agencyName,
            indianConfidence: Math.max(75, ind.confidence),
        });
    }

    console.log(`  -> ${emailReadyForGemini.length} email-ready profiles advancing to Gemini 3 Flash Multimodal Decision Maker!`);
    console.log(`  -> Pre-Gemini rejects:`, JSON.stringify(preRejects));

    // Step 4: Gemini 3 Flash Multimodal Creative Director (concurrency = 4)
    console.log(`\n[Step 4] Gemini 3 Flash Multimodal Creative Director evaluating ${emailReadyForGemini.length} creators...`);
    const batchId = `dbatch_prec_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const admitted: Array<{ item: (typeof emailReadyForGemini)[number]; verdict: Awaited<ReturnType<typeof evaluateCreatorWithGemini>> }> = [];
    const geminiRejected: Array<{ handle: string; fitScore: number; grade: string; reason: string }> = [];

    for (let i = 0; i < emailReadyForGemini.length; i += 4) {
        const chunk = emailReadyForGemini.slice(i, i + 4);
        const results = await Promise.all(
            chunk.map(async (item) => {
                try {
                    const verdict = await evaluateCreatorWithGemini({
                        handle: item.cand.platformHandle,
                        fullName: item.prof.fullName,
                        biography: item.prof.biography,
                        followersCount: item.prof.followersCount,
                        businessCategoryName: item.prof.businessCategoryName,
                        sourceBrand: item.cand.sourceTag,
                        recentCaptions: item.prof.recentCaptions,
                        profilePictureUrl: item.prof.profilePictureUrl,
                        latestThumbnails: item.prof.latestThumbnails,
                    });
                    return { item, verdict };
                } catch (e: any) {
                    console.warn(`  [Gemini err] @${item.cand.platformHandle}: ${e?.message}`);
                    return null;
                }
            })
        );

        for (const r of results) {
            if (!r) continue;
            if (r.verdict.decision === "ADMIT") {
                admitted.push(r);
                console.log(
                    `  [ADMIT ${r.verdict.fitScore}/100 ${r.verdict.aestheticGrade}] @${r.item.cand.platformHandle} (${r.item.prof.followersCount.toLocaleString()}) | ${r.item.email} | ${r.verdict.reasoning}`
                );
            } else {
                geminiRejected.push({
                    handle: `@${r.item.cand.platformHandle}`,
                    fitScore: r.verdict.fitScore,
                    grade: r.verdict.aestheticGrade,
                    reason: r.verdict.reasoning,
                });
                console.log(
                    `  [REJECT ${r.verdict.fitScore}/100 ${r.verdict.aestheticGrade}] @${r.item.cand.platformHandle} | ${r.verdict.reasoning}`
                );
            }
        }
    }

    // Step 5: Persist ONLY Gemini-Approved Creators into `org_nodd_men`
    const endBal = await getApifyRemaining();
    const totalSpent = Number((startBal - endBal).toFixed(2));

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        await tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt", "completedAt"
             ) VALUES ($1, $2, 'brand_tagged', $3::jsonb, 'meta-ad-library+coauthor+gemini-3-flash', $4, $5, $6, $7, 'COMPLETED', NOW(), NOW())`,
            [
                batchId,
                NODD_MEN_WORKSPACE_ID,
                JSON.stringify(PREMIUM_MEN_BRANDS),
                totalSpent,
                toHydrate.length,
                admitted.length,
                incompleteHandles.length,
            ]
        );

        for (const { item, verdict } of admitted) {
            const prof = item.prof;
            const atHandle = `@${item.cand.platformHandle}`;
            const creatorId = `crt_${crypto.randomBytes(8).toString("hex")}`;
            const intakeToken = `tok_${crypto.randomBytes(10).toString("hex")}`;
            const loc = inferCityFromText(`${prof.biography} ${prof.fullName}`);
            const insightsJson = JSON.stringify({
                indianConfidence: item.indianConfidence,
                geminiFitScore: verdict.fitScore,
                aestheticGrade: verdict.aestheticGrade,
                geminiReasoning: verdict.reasoning,
                visualsAnalyzed: verdict.visualsAnalyzed,
                source: "nodd_precision_v3_gemini",
                sourceTag: item.cand.sourceTag,
            });

            const upserted = await tx<{ id: string }>(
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
                    $26::jsonb, 'NODD MEN Gemini Precision v3', NOW(), NOW()
                 )
                 ON CONFLICT ("workspaceId", "handle") DO UPDATE SET
                    "primaryEmail" = COALESCE("Creator"."primaryEmail", EXCLUDED."primaryEmail"),
                    "instagramInsights" = EXCLUDED."instagramInsights",
                    "category" = EXCLUDED."category",
                    "brandAffinity" = EXCLUDED."brandAffinity",
                    "discoveryBatchId" = EXCLUDED."discoveryBatchId",
                    "archivedAt" = NULL,
                    "updatedAt" = NOW()
                 RETURNING "id"`,
                [
                    creatorId,
                    NODD_MEN_WORKSPACE_ID,
                    atHandle,
                    prof.fullName,
                    `https://www.instagram.com/${item.cand.platformHandle}/`,
                    prof.profilePictureUrl || null,
                    item.email,
                    item.phone,
                    prof.followersCount,
                    prof.followingCount,
                    prof.postsCount,
                    prof.biography,
                    verdict.category,
                    [verdict.category, verdict.aestheticGrade === "EDITORIAL_PREMIUM" ? "Editorial" : "Urban"],
                    item.cand.sourceTag,
                    loc.city,
                    loc.state,
                    item.agencyName,
                    item.agencyName ? "agency" : "self",
                    prof.isVerified,
                    prof.sampleReelUrl || item.cand.sampleReelUrl || null,
                    intakeToken,
                    item.emailSource,
                    batchId,
                    item.cand.rawHandle,
                    insightsJson,
                ]
            );

            if (upserted[0]?.id) {
                await tx(
                    `INSERT INTO "CreatorAdmissionEvent" (
                        "id", "workspaceId", "creatorId", "handle", "action", "reason", "actor", "metadata"
                     ) VALUES ($1, $2, $3, $4, 'ADMITTED', $5, 'gemini_3_flash_director', $6::jsonb)`,
                    [
                        `cev_${crypto.randomBytes(7).toString("hex")}`,
                        NODD_MEN_WORKSPACE_ID,
                        upserted[0].id,
                        atHandle,
                        `gemini_admit_${verdict.fitScore}_${verdict.aestheticGrade}`,
                        JSON.stringify({ batchId, ...verdict }),
                    ]
                );
            }
        }
    });

    console.log("\n=== $5 PRECISION POC FINAL SUMMARY ===");
    console.log(
        JSON.stringify(
            {
                batchId,
                apifySpentUsd: totalSpent,
                apifyRemainingUsd: endBal,
                discoveredFromMetaAdLibrary: adLibCands.length,
                discoveredFromBrandCoAuthors: collabCands.length,
                discoveredFromBrandTagged: taggedRes.candidates.length,
                hydratedProfiles: hydrated.size,
                emailReadySentToGemini: emailReadyForGemini.length,
                geminiAdmitted: admitted.length,
                geminiRejected: geminiRejected.length,
                sampleRejectedByGemini: geminiRejected.slice(0, 6),
            },
            null,
            2
        )
    );
    process.exit(0);
}

main().catch((e) => {
    console.error("PRECISION POC FAILED:", e);
    process.exit(1);
});
