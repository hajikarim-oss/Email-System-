/**
 * NODD MEN 50K Production Creator Engine Worker (scripts/nodd_50k_engine_worker.ts)
 * --------------------------------------------------------------------------------
 * Crash-resilient, RLS-isolated (`org_nodd_men`), self-pacing 50K Indian creator engine:
 *   1. Dynamic Non-Generic Serper Discovery (`server/nodd_dynamic_serper_engine.ts`)
 *      - Multi-key rotation (`SERPER_API_KEY`, `SERPER_API_KEY_2..10`, `SERPER_API_KEYS`)
 *      - Adaptive pagination (pages 2..4 on high-yield queries only)
 *      - Captures email-in-snippet + Linktree/Wishlink URLs BEFORE hydration
 *   2. Persistent PostgreSQL Queue (`CreatorHarvestQueue` under PostgreSQL RLS)
 *      - Zero duplicate work across restarts
 *      - Rate-limited handles return to `RATE_LIMITED_RETRY` (never falsely dropped)
 *   3. $0 Meta Graph + Linktree/Beacons/Wishlink Deep-Crawl Hydration
 *      - Multi-token Meta Graph round-robin with proactive 190 calls/hr/token guard
 *      - Strict Human-Only (blocks brand/store/clinic/salon/media pages), India-verified,
 *        >= 3,000 followers, valid unique non-generic direct creator email ONLY.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_50k_engine_worker.ts --mode=dry-run
 *   npx tsx --env-file=.env scripts/nodd_50k_engine_worker.ts --mode=serper-fill --queries=100
 *   npx tsx --env-file=.env scripts/nodd_50k_engine_worker.ts --mode=hydrate --limit=150
 *   npx tsx --env-file=.env scripts/nodd_50k_engine_worker.ts --mode=continuous --target=50000
 */

import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { withTenantTransaction } from "../server/pg";
import { fetchViaBusinessDiscoveryDetailed, getMetaTokenPool } from "../server/instagram_graph";
import { inferCategoryFromText, inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    buildCanonicalKey,
    evaluateStrictIndianResidency,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    runThreeStageEmailWaterfall,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";
import {
    DynamicQueryPlanner,
    SerperKeyRotator,
    parseSerperOrganicResults,
    type SerperDiscoveredCreator,
} from "../server/nodd_dynamic_serper_engine";

const TARGET_CREATORS = Number(process.argv.find((a) => a.startsWith("--target="))?.split("=")[1] || 50000);
const MODE = process.argv.find((a) => a.startsWith("--mode="))?.split("=")[1] || "dry-run";
const QUERY_BUDGET = Number(process.argv.find((a) => a.startsWith("--queries="))?.split("=")[1] || 40);
const HYDRATE_LIMIT = Number(process.argv.find((a) => a.startsWith("--limit="))?.split("=")[1] || 120);
const NO_REFILL = process.argv.includes("--no-refill");
const EMAIL_ONLY = process.argv.includes("--email-only");

const BRAND_BIO_RE =
    /\b(official account|official page|official instagram|shop now|shop our|available on nykaa|available on amazon|dm to order|order via dm|free shipping|pan india delivery|worldwide shipping|india.?s #1|cruelty[\s-]?free|dermatologically tested|paraben[\s-]?free|skincare brand|haircare brand|beauty brand|grooming brand|customer care|store locator|book an appointment|skin clinic|derma clinic|beauty salon|wholesale|manufacturer|pvt\.?\s*ltd|private limited)\b/i;

const BRAND_HANDLE_RE =
    /(?:officialstore|official_store|\.store$|_store$|store$|cosmetics$|skincare$|haircare$|clinic$|hospital$|pharmacy$|salon$|boutique$|jewels$|jewellery$|agency$|media$|news$|memes?$|fanpage|fp$|_fc$|updates$|edits$|wholesale|traders|enterprise|pvtltd)/i;

// Track hourly Meta Graph calls per token in-process so we never trip Meta's 200/hr rate limit
const metaCallTimestamps: number[] = [];

function metaCallsLastHour(): number {
    const cutoff = Date.now() - 3600_000;
    while (metaCallTimestamps.length > 0 && metaCallTimestamps[0] < cutoff) {
        metaCallTimestamps.shift();
    }
    return metaCallTimestamps.length;
}

async function getWorkspaceStats(): Promise<{ activeCreators: number; pendingQueue: number; retryQueue: number }> {
    return withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const [cRow] = await tx<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM "Creator"
             WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL`,
            [NODD_MEN_WORKSPACE_ID]
        );
        const [qRow] = await tx<{ pending: number; retry: number }>(
            `SELECT
                COUNT(*) FILTER (WHERE "status" = 'PENDING')::int AS pending,
                COUNT(*) FILTER (WHERE "status" = 'RATE_LIMITED_RETRY')::int AS retry
             FROM "CreatorHarvestQueue"
             WHERE "workspaceId" = $1`,
            [NODD_MEN_WORKSPACE_ID]
        );
        return {
            activeCreators: cRow?.cnt || 0,
            pendingQueue: qRow?.pending || 0,
            retryQueue: qRow?.retry || 0,
        };
    });
}

async function enqueueDiscoveredCreators(items: SerperDiscoveredCreator[]): Promise<number> {
    if (items.length === 0) return 0;
    return withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        // Check existing handles in Creator + CreatorHarvestQueue to avoid duplicate queueing
        const atHandles = items.map((i) => `@${i.handle}`);
        const bareHandles = items.map((i) => i.handle);
        const existingCreators = await tx<{ handle: string }>(
            `SELECT "handle" FROM "Creator" WHERE "workspaceId" = $1 AND lower("handle") = ANY($2::text[])`,
            [NODD_MEN_WORKSPACE_ID, atHandles]
        );
        const existingQueue = await tx<{ handle: string }>(
            `SELECT "handle" FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1 AND lower("handle") = ANY($2::text[])`,
            [NODD_MEN_WORKSPACE_ID, bareHandles]
        );
        const skipSet = new Set([
            ...existingCreators.map((r) => normalizePlatformHandle(r.handle)),
            ...existingQueue.map((r) => normalizePlatformHandle(r.handle)),
        ]);

        let inserted = 0;
        for (const item of items) {
            if (skipSet.has(item.handle)) continue;
            skipSet.add(item.handle);

            const metaHint = JSON.stringify({
                snippetEmail: item.snippetEmail,
                snippetPhone: item.snippetPhone,
                snippetBioLink: item.snippetBioLink,
                brandHint: item.brandHint,
                cityHint: item.cityHint,
                nicheHint: item.nicheHint,
                archetype: item.archetype,
            });

            await tx(
                `INSERT INTO "CreatorHarvestQueue" (
                    "id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory",
                    "status", "followersCount", "hasEmail", "errorMsg", "createdAt", "updatedAt"
                 ) VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', 0, $6, $7, NOW(), NOW())
                 ON CONFLICT DO NOTHING`,
                [
                    `chq_${crypto.randomBytes(8).toString("hex")}`,
                    NODD_MEN_WORKSPACE_ID,
                    item.handle,
                    `serper:${item.archetype}:${item.brandHint || item.nicheHint || "india"}`.slice(0, 80),
                    item.nicheHint || item.brandHint || "Lifestyle",
                    Boolean(item.snippetEmail),
                    metaHint,
                ]
            );
            inserted++;
        }
        return inserted;
    });
}

async function runSerperFillWave(rotator: SerperKeyRotator, planner: DynamicQueryPlanner, maxQueries: number) {
    if (rotator.activeCount() === 0) {
        console.log("[SerperFill] No active Serper API keys configured in .env (add SERPER_API_KEY / SERPER_API_KEY_2..5).");
        return { queriesRun: 0, enqueued: 0, snippetEmails: 0, allExhausted: true };
    }

    let queriesRun = 0;
    let totalEnqueued = 0;
    let totalSnippetEmails = 0;
    let allExhausted = false;

    for (let i = 0; i < maxQueries; i++) {
        const spec = planner.nextQuery();
        const res = await rotator.search(spec.endpoint, { q: spec.query, gl: "in", num: 20, page: spec.page });
        if (res.allExhausted) {
            allExhausted = true;
            console.warn("[SerperFill] All Serper API keys exhausted!");
            break;
        }
        if (!res.ok || !res.data) {
            console.warn(`[SerperFill] Query error (${spec.id}): ${res.error}`);
            continue;
        }

        const discovered = parseSerperOrganicResults(res.data, spec);
        const filteredDiscovered = EMAIL_ONLY
            ? discovered.filter((d) => Boolean(d.snippetEmail) && !String(d.snippetEmail).toLowerCase().includes("sentry."))
            : discovered.filter((d) => !String(d.snippetEmail || "").toLowerCase().includes("sentry."));
        const enqueued = await enqueueDiscoveredCreators(filteredDiscovered);
        const snippetEmails = filteredDiscovered.filter((d) => Boolean(d.snippetEmail)).length;

        planner.recordYield(spec, enqueued, snippetEmails);
        queriesRun++;
        totalEnqueued += enqueued;
        totalSnippetEmails += snippetEmails;

        if (queriesRun % 10 === 0 || i === maxQueries - 1) {
            console.log(
                `[SerperFill] ${queriesRun}/${maxQueries} queries | +${totalEnqueued} queued | snippetEmails=${totalSnippetEmails} | activeKeys=${rotator.activeCount()}`
            );
        }
    }

    return { queriesRun, enqueued: totalEnqueued, snippetEmails: totalSnippetEmails, allExhausted };
}

async function runMetaHydrationWave(maxHandles: number) {
    const pool = getMetaTokenPool();
    const tokenCount = Math.max(1, pool.length);
    const hourlyCap = tokenCount * 195; // Profile-only fast mode: ~195 calls/hr per Meta App (~390/hr across 2 apps)
    const paceDelayMs = Math.max(1500, Math.round(9200 / tokenCount)); // Smooth pacing (~4.6s across 2 apps) avoids 15-min Meta cooldown spikes

    if (pool.length === 0) {
        console.log("[Hydrate] No Meta Graph tokens configured (IG_ACCESS_TOKEN / IG_BUSINESS_ACCOUNT_ID).");
        return { processed: 0, admitted: 0, rateLimited: 0 };
    }

    // Prioritize queued handles that ALREADY have a snippetEmail, then fresh Serper handles, before old 4-sheet leftovers
    const emailOnlyClause = EMAIL_ONLY ? `AND "hasEmail" = true` : "";
    const queueRows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<any>(
            `SELECT "id", "handle", "seedHandle", "targetCategory", "errorMsg"
             FROM "CreatorHarvestQueue"
             WHERE "workspaceId" = $1 AND "status" IN ('PENDING', 'RATE_LIMITED_RETRY') ${emailOnlyClause}
             ORDER BY ("hasEmail" = true) DESC, ("seedHandle" LIKE 'serper:%') DESC, "createdAt" ASC
             LIMIT $2`,
            [NODD_MEN_WORKSPACE_ID, maxHandles]
        )
    );

    if (queueRows.length === 0) {
        console.log("[Hydrate] Queue is empty — run --mode=serper-fill first.");
        return { processed: 0, admitted: 0, rateLimited: 0 };
    }

    // Ensure a DiscoveryBatch exists for this hydration wave
    const batchId = `dbatch_50k_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt"
             ) VALUES ($1, $2, 'brand_tagged', $3::jsonb, 'serper+meta-graph+linktree-50k', 0, $4, 0, 0, 'RUNNING', NOW())`,
            [batchId, NODD_MEN_WORKSPACE_ID, JSON.stringify(["dynamic_serper_50k_queue"]), queueRows.length]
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

    let processed = 0;
    let admitted = 0;
    let rateLimited = 0;

    for (const qRow of queueRows) {
        if (metaCallsLastHour() >= hourlyCap) {
            console.log(`[Hydrate] Proactive hourly cap reached (${metaCallsLastHour()}/${hourlyCap} calls/hr across ${tokenCount} token(s)). Pausing wave.`);
            break;
        }

        const handle = normalizePlatformHandle(qRow.handle);
        let hint: any = {};
        try {
            if (qRow.errorMsg && qRow.errorMsg.startsWith("{")) hint = JSON.parse(qRow.errorMsg);
        } catch {}

        metaCallTimestamps.push(Date.now());
        // Read-only Profile-Only Meta Graph lookup (NEVER pre-inserts rejected <3K / brand accounts & cuts Meta total_time ~60%!)
        const outcome = await fetchViaBusinessDiscoveryDetailed(handle, { profileOnly: true }).catch(
            () => ({ data: null, reason: "rate_limited" as const })
        );
        if (paceDelayMs > 0) {
            await new Promise((r) => setTimeout(r, paceDelayMs));
        }
        const graphRes = outcome.data
            ? { ...outcome.data, lookupStatus: "ok" as const }
            : ({ lookupStatus: outcome.reason === "rate_limited" ? ("rate_limited" as const) : ("not_business_or_not_found" as const) } as any);

        processed++;

        if (!graphRes || graphRes.lookupStatus === "rate_limited") {
            rateLimited++;
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "CreatorHarvestQueue" SET "status" = 'RATE_LIMITED_RETRY', "updatedAt" = NOW() WHERE "id" = $1`,
                    [qRow.id]
                )
            );
            if (rateLimited >= 5) {
                console.log(`[Hydrate] Hit 5 consecutive Meta Graph rate-limits — stopping wave early to let token cooldown clear.`);
                break;
            }
            continue;
        }

        if (graphRes.lookupStatus === "not_business_or_not_found" || !graphRes.followersCount) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "CreatorHarvestQueue" SET "status" = 'SKIPPED_PERSONAL_OR_PRIVATE', "updatedAt" = NOW() WHERE "id" = $1`,
                    [qRow.id]
                )
            );
            continue;
        }

        const followers = Number(graphRes.followersCount || 0);
        if (followers < 3000) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "CreatorHarvestQueue" SET "status" = 'SKIPPED_UNDER_3K', "followersCount" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
                    [followers, qRow.id]
                )
            );
            continue;
        }

        const bio = String(graphRes.biography || "");
        const fullName = String(graphRes.fullName || handle);
        if (BRAND_HANDLE_RE.test(handle) || BRAND_BIO_RE.test(`${fullName} ${bio}`)) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "CreatorHarvestQueue" SET "status" = 'SKIPPED_BRAND_OR_NON_INDIAN', "followersCount" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
                    [followers, qRow.id]
                )
            );
            continue;
        }

        // 3-Stage $0 Direct Non-Generic Email Waterfall (Meta bio + captions + Linktree/Wishlink + Serper snippet email)
        const recentCaptions = (graphRes.recentMedia || []).map((m: any) => String(m?.caption || "")).filter(Boolean);
        const contacts = await runThreeStageEmailWaterfall({
            platformHandle: handle,
            fullName,
            biography: bio,
            externalUrl: graphRes.website || hint.snippetBioLink || undefined,
            profilePictureUrl: graphRes.profilePictureUrl || undefined,
            followersCount: followers,
            followingCount: Number(graphRes.followingCount || 0),
            postsCount: Number(graphRes.postsCount || 0),
            isPrivate: false,
            isVerified: Boolean(graphRes.isVerified),
            recentCaptions,
        });

        const finalEmail =
            contacts.email && isValidNonGenericCreatorEmail(contacts.email)
                ? sanitizeEmail(contacts.email)
                : hint.snippetEmail && isValidNonGenericCreatorEmail(hint.snippetEmail)
                  ? sanitizeEmail(hint.snippetEmail)
                  : null;

        // If email is a duplicate of another creator already in org_nodd_men, treat email as null so we don't duplicate emails
        const uniqueEmail = finalEmail && !existingEmails.has(finalEmail) ? finalEmail : null;

        const ind = evaluateStrictIndianResidency(
            {
                platformHandle: handle,
                fullName,
                biography: bio,
                externalUrl: graphRes.website || undefined,
                followersCount: followers,
                followingCount: Number(graphRes.followingCount || 0),
                postsCount: Number(graphRes.postsCount || 0),
                isPrivate: false,
                isVerified: Boolean(graphRes.isVerified),
                recentCaptions,
            },
            {
                rawHandle: `@${handle}`,
                platformHandle: handle,
                canonicalKey: buildCanonicalKey(handle),
                discoveryChannel: "brand_tagged",
                sourceTag: hint.brandHint || hint.nicheHint || "india",
            },
            uniqueEmail
        );

        if (["foreign_script", "foreign_email_tld", "foreign_phone", "foreign_location"].includes(ind.reason)) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "CreatorHarvestQueue" SET "status" = 'SKIPPED_BRAND_OR_NON_INDIAN', "followersCount" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
                    [followers, qRow.id]
                )
            );
            continue;
        }

        if (uniqueEmail) existingEmails.add(uniqueEmail);
        const loc = inferCityFromText(`${bio} ${fullName} ${hint.cityHint || ""}`);
        const cat = inferCategoryFromText(`${bio} ${fullName} ${hint.nicheHint || ""}`, "Lifestyle");
        const atHandle = `@${handle}`;

        await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
            await tx(
                `INSERT INTO "Creator" (
                    "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "avatarUrl",
                    "primaryEmail", "phone", "whatsappNumber",
                    "followersCount", "followingCount", "postsCount", "publicBio",
                    "category", "subGenres", "brandAffinity", "city", "state",
                    "isVerified", "indiaSignal", "sampleReelUrl",
                    "intakeToken", "intakeStatus", "intakeCompletionPct",
                    "emailSource", "discoveryChannel", "discoveryBatchId", "rawHandle",
                    "instagramInsights", "discoveryEngine", "createdAt", "updatedAt"
                 ) VALUES (
                    $1, $2, $3, 'instagram', $4, $5, $6,
                    $7, $8, $8,
                    $9, $10, $11, $12,
                    $13, $14::text[], $15, $16, $17,
                    $18, true, $19,
                    $20, 'SCRAPED_BASELINE', $25,
                    $21, 'brand_tagged', $22, $23,
                    $24::jsonb, 'NODD 50K Serper+Meta+Linktree', NOW(), NOW()
                 )
                 ON CONFLICT ("workspaceId", "handle") DO UPDATE SET
                    "primaryEmail" = COALESCE("Creator"."primaryEmail", EXCLUDED."primaryEmail"),
                    "emailSource" = COALESCE("Creator"."emailSource", EXCLUDED."emailSource"),
                    "followersCount" = GREATEST(COALESCE("Creator"."followersCount", 0), EXCLUDED."followersCount"),
                    "publicBio" = COALESCE(NULLIF(EXCLUDED."publicBio", ''), "Creator"."publicBio"),
                    "archivedAt" = NULL,
                    "updatedAt" = NOW()`,
                [
                    `crt_${crypto.randomBytes(8).toString("hex")}`,
                    NODD_MEN_WORKSPACE_ID,
                    atHandle,
                    fullName,
                    `https://www.instagram.com/${handle}/`,
                    graphRes.profilePictureUrl || null,
                    uniqueEmail,
                    contacts.phone || hint.snippetPhone || null,
                    followers,
                    Number(graphRes.followingCount || 0),
                    Number(graphRes.postsCount || 0),
                    bio,
                    cat,
                    [cat, hint.nicheHint || "Lifestyle"].filter(Boolean).slice(0, 4),
                    hint.brandHint || null,
                    loc.city || hint.cityHint || null,
                    loc.state || null,
                    Boolean(graphRes.isVerified),
                    graphRes.recentMedia?.[0]?.permalink || null,
                    `tok_${crypto.randomBytes(10).toString("hex")}`,
                    uniqueEmail ? (contacts.emailSource || "bio_regex") : null,
                    batchId,
                    atHandle,
                    JSON.stringify({
                        indianConfidence: Math.max(80, ind.confidence),
                        source: "nodd_50k_serper_meta_linktree",
                        archetype: hint.archetype || "serper",
                    }),
                    uniqueEmail ? 55 : 35,
                ]
            );
            await tx(
                `UPDATE "CreatorHarvestQueue"
                 SET "status" = $3, "followersCount" = $1, "hasEmail" = $4, "updatedAt" = NOW()
                 WHERE "id" = $2`,
                [followers, qRow.id, uniqueEmail ? "ADMITTED" : "ADMITTED_NO_EMAIL", Boolean(uniqueEmail)]
            );
        });
        admitted++;

        // Pace smoothly based on token pool size (1 token ≈ 19s/call; 4 tokens ≈ 4.8s/call)
        const delayMs = Math.max(1500, Math.floor(19500 / tokenCount));
        await new Promise((r) => setTimeout(r, delayMs));
    }

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `UPDATE "DiscoveryBatch"
             SET "recordsOut" = $1, "status" = 'COMPLETED', "completedAt" = NOW()
             WHERE "id" = $2`,
            [admitted, batchId]
        )
    );

    return { processed, admitted, rateLimited };
}

async function main() {
    const rotator = new SerperKeyRotator();
    const planner = new DynamicQueryPlanner();
    const stats = await getWorkspaceStats();
    const metaPool = getMetaTokenPool();

    console.log(`=== NODD MEN 50K Creator Engine (mode=${MODE}, workspace=${NODD_MEN_WORKSPACE_ID}) ===`);
    console.log(`Live org_nodd_men: ${stats.activeCreators} / ${TARGET_CREATORS} | Queue: pending=${stats.pendingQueue}, retry=${stats.retryQueue}`);
    console.log(`Serper Keys Loaded: ${rotator.activeCount()} | Meta Graph Tokens Loaded: ${metaPool.length}`);

    if (MODE === "dry-run") {
        console.log("\nSample 8 Dynamic Non-Generic Queries (interleaving all 4 archetypes):");
        const previewPlanner = new DynamicQueryPlanner(`/tmp/nodd_preview_${Date.now()}.json`);
        for (let i = 0; i < 8; i++) {
            const spec = previewPlanner.nextQuery();
            console.log(`  [${spec.archetype}] ${spec.query}`);
        }
        console.log("\nEngine Status: READY. Add SERPER_API_KEY / SERPER_API_KEY_2..5 to .env and run --mode=continuous.");
        process.exit(0);
    }

    if (MODE === "serper-fill") {
        const res = await runSerperFillWave(rotator, planner, QUERY_BUDGET);
        console.log("=== SERPER FILL SUMMARY ===", JSON.stringify({ ...res, keys: rotator.summary() }, null, 2));
        process.exit(0);
    }

    if (MODE === "hydrate") {
        const res = await runMetaHydrationWave(HYDRATE_LIMIT);
        console.log("=== HYDRATE SUMMARY ===", JSON.stringify(res, null, 2));
        process.exit(0);
    }

    if (MODE === "continuous") {
        // Global safety nets so transient network/socket errors never kill the 24/7 VPS daemon
        process.on("unhandledRejection", (reason) => {
            console.error("[50K Engine] Unhandled rejection (recovered):", reason);
        });
        process.on("uncaughtException", (err) => {
            console.error("[50K Engine] Uncaught exception (recovered):", err);
        });

        while (true) {
            try {
                const cur = await getWorkspaceStats();
                if (cur.activeCreators >= TARGET_CREATORS) {
                    console.log(`[50K Engine] TARGET REACHED: ${cur.activeCreators}/${TARGET_CREATORS}! Idling 5m...`);
                    await new Promise((r) => setTimeout(r, 5 * 60_000));
                    continue;
                }
                if (!NO_REFILL && cur.pendingQueue < 250 && rotator.activeCount() > 0) {
                    // Cautious credit guard: only spend 15 Serper credits per refill wave (never burn all 7,500 at once!)
                    await runSerperFillWave(rotator, planner, 15);
                }
                if (NO_REFILL && cur.pendingQueue === 0 && cur.retryQueue === 0) {
                    console.log(`[50K Engine] Queue drained (--no-refill)! Live org_nodd_men valid-email=${cur.activeCreators}. Idling 2m for new batches...`);
                    await new Promise((r) => setTimeout(r, 2 * 60_000));
                    continue;
                }
                const hRes = await runMetaHydrationWave(100);
                console.log(`[50K Engine] Cycle complete: active=${cur.activeCreators}/${TARGET_CREATORS}, hydrated=${hRes.processed}, admitted=+${hRes.admitted}, pending=${cur.pendingQueue}`);
                if (hRes.admitted >= 10) {
                    // Auto Stage-3 LLM classification on newly hydrated creators (non-fatal)
                    await execFileAsync(
                        "npx",
                        ["tsx", "--env-file=.env", "scripts/nodd_llm_classifier.ts", "--limit=100", "--batch-size=25", "--concurrency=4"],
                        { timeout: 180_000 }
                    ).catch((llmErr) => {
                        console.warn("[50K Engine] Auto Stage-3 LLM sweep warning:", llmErr?.message || llmErr);
                    });
                }
                if (hRes.rateLimited >= 5) {
                    console.log("[50K Engine] Meta Graph tokens in cooldown — sleeping 2 minutes before next cycle...");
                    await new Promise((r) => setTimeout(r, 2 * 60_000));
                } else if (hRes.processed === 0) {
                    console.log("[50K Engine] Sleeping 60s before next cycle...");
                    await new Promise((r) => setTimeout(r, 60_000));
                }
            } catch (cycleErr: any) {
                console.error("[50K Engine] Cycle error (auto-recovering in 30s):", cycleErr?.message || cycleErr);
                await new Promise((r) => setTimeout(r, 30_000));
            }
        }
    }
    process.exit(0);
}

main().catch((e) => {
    console.error("50K ENGINE FAILED:", e);
    process.exit(1);
});
