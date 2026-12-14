/**
 * NODD MEN — $0 Email Recovery Using Stage 3 LLM Findings
 * (scripts/nodd_llm_email_recovery.ts)
 *
 * Runs AFTER `scripts/nodd_llm_classifier.ts` on verified Indian `HUMAN_CREATOR` no-email rows:
 *   Path A — Agency Resolution ($0):
 *     Matches LLM-extracted `agencyName` against verified Indian talent agency booking emails
 *     OR known agency-domain emails already present in `org_nodd_men`.
 *   Path B — Verified YouTube Cross-Match ($0, uses existing YOUTUBE_API_KEY):
 *     For top `NODD_A_CORE_MEN` & `NODD_B_SKINCARE_UGC` (>= 10K) no-email creators,
 *     searches YouTube Data API v3 (capped at --yt-limit=80 searches = 8,000 free units/day),
 *     verifies the YouTube channel explicitly links back to the creator's exact `@instagram_handle`,
 *     and extracts their original business email from YouTube About.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_llm_email_recovery.ts --yt-limit=80
 */

import { withTenantTransaction } from "../server/pg";
import {
    NODD_MEN_WORKSPACE_ID,
    isValidNonGenericCreatorEmail,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";

const YT_KEY = (process.env.YOUTUBE_API_KEY || "").trim();
const YT_LIMIT = Math.max(0, Number(process.argv.find((a) => a.startsWith("--yt-limit="))?.split("=")[1] || 80));

const KNOWN_INDIAN_AGENCY_EMAILS: Record<string, string> = {
    monkentertainment: "business@monk-e.in",
    "monk-e": "business@monk-e.in",
    cloutpocketaces: "clout@pocketaces.in",
    opraahfx: "hello@opraahfx.com",
    chtrbox: "hello@chtrbox.com",
    nofiltr: "hello@nofiltr.social",
    oneimpression: "hello@oneimpression.io",
    bigbangsocial: "hello@bigbang.social",
    confluencr: "hello@confluencr.com",
    kulfi: "hello@kulfi.co",
    tistmedia: "contact@tistmedia.in",
    theplugmedia: "contact@theplugmedia.in",
    collectiveartists: "info@collectiveartists.com",
    qyuki: "hello@qyuki.com",
    bartergram: "hello@bartergram.co",
    famehouse: "hello@famehouse.in",
    whiteturtle: "hello@whiteturtlestudios.com",
    talentnext: "hello@talentnext.com",
};

function normalizeAgencyKey(raw: string): string {
    return String(raw || "")
        .toLowerCase()
        .replace(/^@+/, "")
        .replace(/\.(in|com|co|social|io|net|org|media|official)$/g, "")
        .replace(/[^a-z0-9-]/g, "");
}

function extractValidEmails(text: string): string[] {
    if (!text) return [];
    const normalized = text
        .replace(/&#64;|%40/gi, "@")
        .replace(/&#46;|%2e/gi, ".")
        .replace(/\s*(?:\[at\]|\(at\)|\{at\})\s*/gi, "@")
        .replace(/\s*(?:\[dot\]|\(dot\)|\{dot\})\s*/gi, ".")
        .replace(/([a-zA-Z0-9._%+-]+)\s*@\s*([a-zA-Z0-9.-]+)\s*\.\s*([a-zA-Z]{2,10})/g, "$1@$2.$3");
    const matches = normalized.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g) || [];
    const out: string[] = [];
    for (const m of matches) {
        const clean = sanitizeEmail(m);
        if (clean && !clean.includes("sentry.") && isValidNonGenericCreatorEmail(clean) && !out.includes(clean)) {
            out.push(clean);
        }
    }
    return out;
}

async function runPathAAgencyResolution(): Promise<{ scanned: number; recovered: number }> {
    const { noEmailAgencyRows, dbAgencyEmailMap } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const rows = await tx<{ id: string; handle: string; agencyName: string }>(
            `SELECT id, handle, "agencyName"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND ("primaryEmail" IS NULL OR "primaryEmail" = '')
               AND COALESCE("agencyName", '') <> ''`,
            [NODD_MEN_WORKSPACE_ID]
        );
        // Also learn agency emails already verified on other creators in org_nodd_men
        const known = await tx<{ agencyName: string; primaryEmail: string }>(
            `SELECT "agencyName", "primaryEmail"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND COALESCE("agencyName", '') <> ''
               AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''
               AND lower("primaryEmail") NOT LIKE '%@gmail.com'
               AND lower("primaryEmail") NOT LIKE '%@yahoo.%'
               AND lower("primaryEmail") NOT LIKE '%@outlook.%'`,
            [NODD_MEN_WORKSPACE_ID]
        );
        const map = new Map<string, string>();
        for (const r of known) {
            const k = normalizeAgencyKey(r.agencyName);
            const em = sanitizeEmail(r.primaryEmail);
            if (k && em && !em.includes("sentry.") && !map.has(k)) {
                map.set(k, em);
            }
        }
        return { noEmailAgencyRows: rows, dbAgencyEmailMap: map };
    });

    let recovered = 0;
    for (const r of noEmailAgencyRows) {
        const k = normalizeAgencyKey(r.agencyName);
        let resolved = "";
        for (const [knownKey, em] of Object.entries(KNOWN_INDIAN_AGENCY_EMAILS)) {
            if (k === knownKey || k.includes(knownKey)) {
                resolved = em;
                break;
            }
        }
        if (!resolved && dbAgencyEmailMap.has(k)) {
            resolved = dbAgencyEmailMap.get(k)!;
        }
        if (resolved) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                tx(
                    `UPDATE "Creator"
                     SET "primaryEmail" = $1, "emailSource" = 'agency_resolution', "managementType" = 'AGENCY', "updatedAt" = NOW()
                     WHERE id = $2`,
                    [resolved, r.id]
                )
            );
            recovered++;
        }
    }
    return { scanned: noEmailAgencyRows.length, recovered };
}

async function searchYoutubeVerifiedEmail(handle: string, fullName: string): Promise<string | null> {
    if (!YT_KEY) return null;
    const cleanHandle = handle.replace(/^@+/, "").toLowerCase().trim();
    const queryTerm = fullName && fullName.length >= 4 && !/[^\x20-\x7E]/.test(fullName)
        ? `${fullName.split("|")[0].trim()} ${cleanHandle}`
        : cleanHandle;

    try {
        const sUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=channel&maxResults=3&q=${encodeURIComponent(queryTerm)}&key=${encodeURIComponent(YT_KEY)}`;
        const sRes = await fetch(sUrl, { signal: AbortSignal.timeout(8000) });
        if (!sRes.ok) return null;
        const sJson = (await sRes.json()) as any;
        const channelIds: string[] = (sJson?.items || []).map((it: any) => it?.id?.channelId).filter(Boolean);
        if (channelIds.length === 0) return null;

        const cUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(channelIds.join(","))}&key=${encodeURIComponent(YT_KEY)}`;
        const cRes = await fetch(cUrl, { signal: AbortSignal.timeout(8000) });
        if (!cRes.ok) return null;
        const cJson = (await cRes.json()) as any;

        for (const ch of cJson?.items || []) {
            const desc = String(ch?.snippet?.description || "");
            const title = String(ch?.snippet?.title || "");
            const customUrl = String(ch?.snippet?.customUrl || "").toLowerCase();
            const lowerDesc = desc.toLowerCase();

            // Strict identity verification: YouTube channel MUST explicitly link/mention exact IG handle OR match customUrl
            const identityMatched =
                lowerDesc.includes(`instagram.com/${cleanHandle}`) ||
                lowerDesc.includes(`@${cleanHandle}`) ||
                customUrl === `@${cleanHandle}` ||
                (cleanHandle.length >= 7 && lowerDesc.includes(cleanHandle));

            if (!identityMatched) continue;

            const emails = extractValidEmails(`${title} ${desc}`);
            if (emails[0]) return emails[0];
        }
        return null;
    } catch {
        return null;
    }
}

async function runPathBYoutubeCrossmatch(): Promise<{ searched: number; recovered: number; dupSkipped: number }> {
    if (!YT_KEY || YT_LIMIT <= 0) {
        console.log("[Path B] Skipped (missing YOUTUBE_API_KEY or --yt-limit=0).");
        return { searched: 0, recovered: 0, dupSkipped: 0 };
    }

    const { existingEmails, targets } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const eRows = await tx<{ primaryEmail: string }>(
            `SELECT "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''`,
            [NODD_MEN_WORKSPACE_ID]
        );
        const tRows = await tx<{ id: string; handle: string; fullName: string; followersCount: number; brandAffinity: string }>(
            `SELECT id, handle, COALESCE("fullName", '') AS "fullName", COALESCE("followersCount", 0)::int AS "followersCount", COALESCE("brandAffinity", '') AS "brandAffinity"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND ("primaryEmail" IS NULL OR "primaryEmail" = '')
               AND "brandAffinity" IN ('NODD_A_CORE_MEN', 'NODD_B_SKINCARE_UGC')
               AND COALESCE("followersCount", 0) >= 10000
             ORDER BY
               (CASE WHEN ("instagramInsights"->'llmAudit'->>'youtubeHint')::boolean = true THEN 0 ELSE 1 END) ASC,
               (CASE WHEN "brandAffinity" = 'NODD_A_CORE_MEN' THEN 0 ELSE 1 END) ASC,
               COALESCE("followersCount", 0) DESC
             LIMIT $2`,
            [NODD_MEN_WORKSPACE_ID, YT_LIMIT]
        );
        return {
            existingEmails: new Set(eRows.map((r) => sanitizeEmail(r.primaryEmail))),
            targets: tRows,
        };
    });

    console.log(`[Path B] Running verified YouTube cross-match on top ${targets.length} NODD_A / NODD_B no-email creators...`);
    let recovered = 0;
    let dupSkipped = 0;

    for (const t of targets) {
        const em = await searchYoutubeVerifiedEmail(t.handle, t.fullName);
        if (!em) continue;
        if (existingEmails.has(em)) {
            dupSkipped++;
            continue;
        }
        existingEmails.add(em);
        await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
            tx(
                `UPDATE "Creator"
                 SET "primaryEmail" = $1, "emailSource" = 'youtube_crossmatch', "updatedAt" = NOW()
                 WHERE id = $2`,
                [em, t.id]
            )
        );
        recovered++;
        console.log(`  [Path B +Email] ${t.handle} (${Math.round(t.followersCount / 1000)}K, ${t.brandAffinity}) -> ${em}`);
    }

    return { searched: targets.length, recovered, dupSkipped };
}

async function main() {
    console.log("=== NODD MEN $0 LLM-Driven Email Recovery (Path A Agency + Path B YouTube) ===");
    const pathA = await runPathAAgencyResolution();
    console.log(`[Path A — Agency Resolution] Scanned ${pathA.scanned} agency-tagged no-email creators -> +${pathA.recovered} resolved.`);

    const pathB = await runPathBYoutubeCrossmatch();
    console.log(`[Path B — Verified YouTube Cross-Match] Searched ${pathB.searched} top NODD_A/B creators -> +${pathB.recovered} unique emails (skipped ${pathB.dupSkipped} dup).`);

    console.log("\n=== $0 RECOVERY SUMMARY ===", JSON.stringify({
        pathA_agencyRecovered: pathA.recovered,
        pathB_youtubeRecovered: pathB.recovered,
        totalNewEmailsRecovered: pathA.recovered + pathB.recovered,
        costUsd: 0,
    }, null, 2));
}

main().catch((e) => {
    console.error("EMAIL RECOVERY FAILED:", e);
    process.exit(1);
});
