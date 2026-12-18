/**
 * 1-Way Verified Indian Human Creator Sync: org_nodd_men -> org_troops_outreach
 * (scripts/sync_nodd_to_troops.ts)
 *
 * Strict 1-way isolation:
 *   - org_nodd_men NEVER reads or receives data from org_troops_outreach.
 *   - org_troops_outreach receives ONLY clean, LLM-verified Indian HUMAN_CREATOR rows
 *     not already present in org_troops_outreach (deduped by normalized @handle, ON CONFLICT DO NOTHING).
 *   - Strips NODD-specific pills from subGenres and sets brandAffinity = NULL in Troops so
 *     the main agency roster stays clean and brand-neutral.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/sync_nodd_to_troops.ts
 *   npx tsx --env-file=.env scripts/sync_nodd_to_troops.ts --dry-run
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID } from "../server/nodd_discovery_pipeline";

const TROOPS_WORKSPACE_ID = "org_troops_outreach";
const DRY_RUN = process.argv.includes("--dry-run");
const EMAIL_ONLY = process.argv.includes("--email-only");

interface SourceCreator {
    handle: string;
    rawHandle: string | null;
    platform: string;
    fullName: string;
    profileUrl: string;
    avatarUrl: string | null;
    primaryEmail: string | null;
    phone: string | null;
    followersRaw: string | null;
    followersCount: string;
    followingCount: number | null;
    postsCount: number | null;
    publicBio: string | null;
    category: string;
    subGenres: string[] | null;
    languages: string[] | null;
    isVerified: boolean | null;
    whatsappNumber: string | null;
    city: string | null;
    state: string | null;
    contentDescription: string | null;
    managementType: string | null;
    agencyName: string | null;
    instagramInsights: any;
    emailSource: string | null;
    discoveryChannel: string | null;
}

function normHandle(h: string): string {
    return String(h || "").replace(/^@+/, "").trim().toLowerCase();
}

export async function runOneWayNoddToTroopsSync(opts?: { dryRun?: boolean; emailOnly?: boolean; silent?: boolean }) {
    const dryRun = opts?.dryRun ?? DRY_RUN;
    const emailOnly = opts?.emailOnly ?? EMAIL_ONLY;
    const silent = opts?.silent ?? false;

    const emailSql = emailOnly ? `AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''` : "";

    // 1. Read clean, LLM-verified Indian HUMAN_CREATOR rows from org_nodd_men
    const sourceRows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<SourceCreator>(
            `SELECT
                handle, "rawHandle", platform, "fullName", "profileUrl", "avatarUrl",
                "primaryEmail", phone, "followersRaw", "followersCount"::text AS "followersCount",
                "followingCount", "postsCount", "publicBio", category, "subGenres", languages,
                "isVerified", "whatsappNumber", city, state, "contentDescription",
                "managementType", "agencyName", "instagramInsights", "emailSource", "discoveryChannel"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "isSuppressed" = false
               AND COALESCE("instagramInsights"->'llmAudit'->>'entityType', '') = 'HUMAN_CREATOR'
               AND COALESCE("instagramInsights"->'llmAudit'->>'isIndian', 'YES') <> 'NO'
               AND COALESCE(("instagramInsights"->'llmAudit'->>'minorFlag')::boolean, false) = false
               ${emailSql}
             ORDER BY COALESCE("followersCount", 0) DESC`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    // 2. Read existing normalized handles in org_troops_outreach
    const existingRows = await withTenantTransaction(TROOPS_WORKSPACE_ID, (tx) =>
        tx<{ h: string }>(
            `SELECT lower(replace(handle, '@', '')) AS h FROM "Creator" WHERE "workspaceId" = $1`,
            [TROOPS_WORKSPACE_ID]
        )
    );
    const existingSet = new Set(existingRows.map((r) => r.h).filter(Boolean));

    const toInsert: SourceCreator[] = [];
    const seenBatch = new Set<string>();
    for (const r of sourceRows) {
        const nh = normHandle(r.handle);
        if (!nh || existingSet.has(nh) || seenBatch.has(nh)) continue;
        seenBatch.add(nh);
        toInsert.push(r);
    }

    const withEmailCount = toInsert.filter((r) => r.primaryEmail && r.primaryEmail.trim() !== "").length;
    if (!silent) {
        console.log(
            `=== 1-Way Sync (org_nodd_men -> org_troops_outreach, dryRun=${dryRun}, emailOnly=${emailOnly}) ===\n` +
            `  Source verified Indian humans: ${sourceRows.length}\n` +
            `  Already in Troops Outreach:    ${sourceRows.length - toInsert.length}\n` +
            `  New creators to sync:          ${toInsert.length} (${withEmailCount} Email-Ready, ${toInsert.length - withEmailCount} No-Email)`
        );
    }

    if (dryRun || toInsert.length === 0) {
        return { scanned: sourceRows.length, inserted: 0, wouldInsert: toInsert.length, withEmail: withEmailCount };
    }

    // 3. Insert in batches of 200 inside org_troops_outreach tenant transaction
    let inserted = 0;
    const BATCH = 200;
    for (let i = 0; i < toInsert.length; i += BATCH) {
        const slice = toInsert.slice(i, i + BATCH);
        await withTenantTransaction(TROOPS_WORKSPACE_ID, async (tx) => {
            for (const r of slice) {
                const cleanSubGenres = (Array.isArray(r.subGenres) ? r.subGenres : []).filter(
                    (tag) => !/^NODD\b/i.test(String(tag || "").trim())
                );
                const newId = `cr_sync_${crypto.randomBytes(8).toString("hex")}`;
                const intakeToken = crypto.randomBytes(16).toString("hex");
                const normalizedHandle = r.handle.startsWith("@") ? r.handle : `@${r.handle}`;

                const res = await tx<{ id: string }>(
                    `INSERT INTO "Creator" (
                        id, "workspaceId", handle, "rawHandle", platform, "fullName", "profileUrl", "avatarUrl",
                        "primaryEmail", phone, "followersRaw", "followersCount", "followingCount", "postsCount",
                        "publicBio", category, "subGenres", languages, "brandAffinity",
                        "discoveryEngine", "discoveryChannel", "isVerified", "indiaSignal", "scrapedAt",
                        "intakeStatus", "intakeToken", "intakeCompletionPct",
                        "whatsappNumber", city, state, "contentDescription",
                        "managementType", "agencyName", "instagramInsights", "emailSource",
                        "createdAt", "updatedAt"
                     ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7, $8,
                        $9, $10, $11, $12::bigint, $13, $14,
                        $15, $16, $17::text[], $18::text[], NULL,
                        'nodd_sync', $19, $20, true, NOW(),
                        'NOT_STARTED', $21, 0,
                        $22, $23, $24, $25,
                        $26, $27, $28::jsonb, $29,
                        NOW(), NOW()
                     )
                     ON CONFLICT ("workspaceId", handle) DO NOTHING
                     RETURNING id`,
                    [
                        newId,
                        TROOPS_WORKSPACE_ID,
                        normalizedHandle,
                        r.rawHandle || normHandle(r.handle),
                        r.platform || "INSTAGRAM",
                        r.fullName || normHandle(r.handle),
                        r.profileUrl || `https://www.instagram.com/${normHandle(r.handle)}/`,
                        r.avatarUrl,
                        r.primaryEmail,
                        r.phone,
                        r.followersRaw,
                        r.followersCount || "0",
                        r.followingCount,
                        r.postsCount,
                        r.publicBio,
                        r.category || "Lifestyle",
                        cleanSubGenres,
                        Array.isArray(r.languages) && r.languages.length > 0 ? r.languages : ["English"],
                        r.discoveryChannel || "nodd_sync",
                        Boolean(r.isVerified),
                        intakeToken,
                        r.whatsappNumber,
                        r.city,
                        r.state,
                        r.contentDescription,
                        r.managementType || "DIRECT",
                        r.agencyName,
                        JSON.stringify(r.instagramInsights || {}),
                        r.emailSource,
                    ]
                );
                if (res.length > 0) inserted++;
            }
        });
    }

    if (!silent) {
        console.log(`Synced +${inserted} verified Indian human creators into org_troops_outreach!`);
    }
    return { scanned: sourceRows.length, inserted, wouldInsert: toInsert.length, withEmail: withEmailCount };
}

if (String(process.argv[1] || "").includes("sync_nodd_to_troops")) {
    runOneWayNoddToTroopsSync()
        .then(() => process.exit(0))
        .catch((err) => {
            console.error("SYNC FAILED:", err);
            process.exit(1);
        });
}
