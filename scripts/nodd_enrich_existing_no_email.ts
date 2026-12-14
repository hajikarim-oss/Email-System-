/**
 * NODD MEN — $0 Deep Email Enrichment Sweep on Existing No-Email Creators
 *
 * Scans ALL existing active org_nodd_men creators with primaryEmail IS NULL:
 *   1. Enhanced Bio Parser: catches spaced/obfuscated emails (name @ gmail . com, [at], (at), [dot]).
 *   2. Deep Link-in-Bio / Website Crawler (concurrency 15): crawls Linktree, Beacons, Wishlink,
 *      Bio.site, Taplink, Stan.store, Komi, personal sites (+ /contact), and mailto: links.
 *   3. YouTube Channel About Fetcher: if website/bio links a YouTube channel, fetches its
 *      description via free YOUTUBE_API_KEY to extract the creator's business email.
 *
 * Spends 0 Serper credits and 0 Meta Graph calls!
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_enrich_existing_no_email.ts
 */

import { withTenantTransaction } from "../server/pg";
import {
    NODD_MEN_WORKSPACE_ID,
    isValidNonGenericCreatorEmail,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";

const YT_KEY = (process.env.YOUTUBE_API_KEY || "").trim();
const CONCURRENCY = 15;

function extractEmailsEnhanced(rawText: string): string[] {
    if (!rawText) return [];
    const normalized = rawText
        // decode HTML entities & mailto
        .replace(/&#64;|%40/gi, "@")
        .replace(/&#46;|%2e/gi, ".")
        // normalize obfuscated [at] / (at) / {at} and [dot] / (dot)
        .replace(/\s*(?:\[at\]|\(at\)|\{at\})\s*/gi, "@")
        .replace(/\s*(?:\[dot\]|\(dot\)|\{dot\})\s*/gi, ".")
        // collapse spaces immediately around @ and . inside email-like tokens
        .replace(/([a-zA-Z0-9._%+-]+)\s*@\s*([a-zA-Z0-9.-]+)\s*\.\s*([a-zA-Z]{2,10})/g, "$1@$2.$3");

    const matches = normalized.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g) || [];
    const valid: string[] = [];
    for (const m of matches) {
        const clean = sanitizeEmail(m);
        if (clean && isValidNonGenericCreatorEmail(clean) && !valid.includes(clean)) {
            valid.push(clean);
        }
    }
    return valid;
}

function isSafeExternalUrl(raw: string): string | null {
    try {
        const withProto = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
        const u = new URL(withProto);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        const h = u.hostname.toLowerCase();
        // Block private/loopback SSRF targets & non-email social domains
        if (
            h === "localhost" ||
            h.startsWith("127.") ||
            h.startsWith("10.") ||
            h.startsWith("192.168.") ||
            h.startsWith("169.254.") ||
            /^(instagram\.com|www\.instagram\.com|facebook\.com|www\.facebook\.com|wa\.me|api\.whatsapp\.com|t\.me|twitter\.com|x\.com|snapchat\.com|open\.spotify\.com)$/i.test(h)
        ) {
            return null;
        }
        return u.toString();
    } catch {
        return null;
    }
}

async function fetchYoutubeEmailFromUrl(url: string): Promise<string | null> {
    if (!YT_KEY) return null;
    try {
        let apiUrl = "";
        const chMatch = url.match(/youtube\.com\/channel\/(UC[A-Za-z0-9_-]{20,})/i);
        const handleMatch = url.match(/youtube\.com\/@([A-Za-z0-9._-]{2,40})/i);
        if (chMatch?.[1]) {
            apiUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(chMatch[1])}&key=${encodeURIComponent(YT_KEY)}`;
        } else if (handleMatch?.[1]) {
            apiUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet&forHandle=${encodeURIComponent(handleMatch[1])}&key=${encodeURIComponent(YT_KEY)}`;
        } else {
            return null;
        }
        const r = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
        if (!r.ok) return null;
        const j = (await r.json()) as any;
        const desc = String(j?.items?.[0]?.snippet?.description || "");
        const emails = extractEmailsEnhanced(desc);
        return emails[0] || null;
    } catch {
        return null;
    }
}

async function crawlExternalUrlForEmail(rawUrl: string): Promise<{ email: string; source: "external_link_crawl" | "youtube_about" } | null> {
    const safeUrl = isSafeExternalUrl(rawUrl);
    if (!safeUrl) return null;

    if (/youtube\.com|youtu\.be/i.test(safeUrl)) {
        const ytEmail = await fetchYoutubeEmailFromUrl(safeUrl);
        if (ytEmail) return { email: ytEmail, source: "youtube_about" };
        return null;
    }

    try {
        const res = await fetch(safeUrl, {
            redirect: "follow",
            headers: {
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml",
            },
            signal: AbortSignal.timeout(7000),
        });
        if (!res.ok) return null;
        const html = (await res.text()).slice(0, 350_000);

        // 1. Check mailto: links first (highest confidence)
        const mailtoMatches = [...html.matchAll(/mailto:([^"'?&\s<>]+)/gi)].map((m) => m[1]);
        for (const raw of mailtoMatches) {
            const found = extractEmailsEnhanced(decodeURIComponent(raw));
            if (found[0]) return { email: found[0], source: "external_link_crawl" };
        }

        // 2. Check full HTML/JSON payload (catches Linktree __NEXT_DATA__, Beacons JSON, plain text)
        const found = extractEmailsEnhanced(html);
        if (found[0]) return { email: found[0], source: "external_link_crawl" };

        // 3. If Linktree/Beacons links a YouTube channel, check that YouTube channel About description too!
        const ytLink = html.match(/https?:\/\/(?:www\.)?youtube\.com\/(?:@[A-Za-z0-9._-]+|channel\/UC[A-Za-z0-9_-]+)/i)?.[0];
        if (ytLink) {
            const ytEmail = await fetchYoutubeEmailFromUrl(ytLink);
            if (ytEmail) return { email: ytEmail, source: "youtube_about" };
        }
    } catch {
        // ignore unreachable / timeout external sites
    }
    return null;
}

async function main() {
    console.log("=== NODD MEN $0 Deep Email Enrichment Sweep (Existing 14K Dataset) ===");

    const { existingEmails, noEmailRows } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const eRows = await tx<{ primaryEmail: string }>(
            `SELECT "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''`,
            [NODD_MEN_WORKSPACE_ID]
        );
        const nRows = await tx<{ id: string; handle: string; publicBio: string | null; website: string | null }>(
            `SELECT id, handle, "publicBio", NULLIF(COALESCE("instagramInsights"->>'website', ''), '') AS website
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND ("primaryEmail" IS NULL OR "primaryEmail" = '')
             ORDER BY COALESCE("followersCount", 0) DESC`,
            [NODD_MEN_WORKSPACE_ID]
        );
        return {
            existingEmails: new Set(eRows.map((r) => sanitizeEmail(r.primaryEmail))),
            noEmailRows: nRows,
        };
    });

    console.log(`Loaded ${noEmailRows.length} no-email creators & ${existingEmails.size} existing unique emails.`);

    let bioRecovered = 0;
    let bioDuplicateSkipped = 0;
    const toCrawl: Array<{ id: string; handle: string; url: string }> = [];

    // PASS 1: Enhanced Bio Email / Obfuscation Recovery
    for (const row of noEmailRows) {
        const bioEmails = extractEmailsEnhanced(row.publicBio || "");
        let assigned = false;
        for (const em of bioEmails) {
            if (!existingEmails.has(em)) {
                existingEmails.add(em);
                await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                    tx(
                        `UPDATE "Creator" SET "primaryEmail" = $1, "emailSource" = 'bio_regex', "updatedAt" = NOW() WHERE id = $2`,
                        [em, row.id]
                    )
                );
                bioRecovered++;
                assigned = true;
                break;
            } else {
                bioDuplicateSkipped++;
            }
        }
        if (!assigned) {
            const urlFromBio = (row.publicBio || "").match(/https?:\/\/[^\s"'<>]+|(?:linktr\.ee|beacons\.ai|wishlink\.com|bio\.site|taplink\.cc|stan\.store)\/[^\s"'<>]+/i)?.[0];
            const candidateUrl = row.website || urlFromBio;
            if (candidateUrl) {
                toCrawl.push({ id: row.id, handle: row.handle, url: candidateUrl });
            }
        }
    }

    console.log(`[Pass 1 — Enhanced Bio Parser] Recovered +${bioRecovered} unique emails (skipped ${bioDuplicateSkipped} already-used duplicate emails).`);
    console.log(`[Pass 2 — Link-in-Bio / Website / YouTube Crawl] Crawling ${toCrawl.length} external URLs (concurrency=${CONCURRENCY})...`);

    let crawlRecovered = 0;
    let ytRecovered = 0;
    let crawlDuplicateSkipped = 0;
    let crawled = 0;

    async function worker(queue: typeof toCrawl) {
        while (queue.length > 0) {
            const item = queue.shift();
            if (!item) break;
            const res = await crawlExternalUrlForEmail(item.url);
            crawled++;
            if (res?.email) {
                if (!existingEmails.has(res.email)) {
                    existingEmails.add(res.email);
                    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
                        tx(
                            `UPDATE "Creator" SET "primaryEmail" = $1, "emailSource" = $2, "updatedAt" = NOW() WHERE id = $3`,
                            [res.email, res.source, item.id]
                        )
                    );
                    if (res.source === "youtube_about") ytRecovered++;
                    else crawlRecovered++;
                } else {
                    crawlDuplicateSkipped++;
                }
            }
            if (crawled % 150 === 0) {
                console.log(`[Pass 2] ${crawled}/${toCrawl.length} crawled | +${crawlRecovered} link emails | +${ytRecovered} YT emails`);
            }
        }
    }

    const sharedQueue = [...toCrawl];
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(sharedQueue)));

    console.log("\n=== $0 DEEP ENRICHMENT SUMMARY ===", JSON.stringify({
        noEmailCreatorsScanned: noEmailRows.length,
        bioRecovered,
        externalLinkRecovered: crawlRecovered,
        youtubeAboutRecovered: ytRecovered,
        totalNewUniqueEmailsAdded: bioRecovered + crawlRecovered + ytRecovered,
        duplicateEmailsSkipped: bioDuplicateSkipped + crawlDuplicateSkipped,
        newTotalEmailReady: existingEmails.size,
        serperCreditsSpent: 0,
        metaGraphCallsSpent: 0,
    }, null, 2));
}

main().catch((e) => {
    console.error("ENRICH SWEEP FAILED:", e);
    process.exit(1);
});
