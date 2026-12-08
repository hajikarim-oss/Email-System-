/**
 * Serper `site:instagram.com` Discovery + Zero-Call DB Co-Mention Miner (v5.0)
 * ----------------------------------------------------------------------------
 * Replaces fragile 3rd-party lookalike scrapers (SocialCrawl 402 / 22.6% err)
 * with two zero-ban, high-intent Instagram-native discovery lanes:
 *
 *  Lane A: Round-robin across SERPER_API_KEY + SERPER_API_KEY_2 using a
 *          structured Indian matrix (Niches x Cities x Collab/Email intent)
 *          with `-inurl:/p/ -inurl:/reel/` to return clean IG profile handles.
 *  Lane B: Zero-Call DB Caption Co-Mention Miner — extracts `@handle` mentions
 *          from already-stored PostgreSQL `recentMedia` captions + bios
 *          (0 Meta Graph calls wasted!), filtered against a brand/celeb denylist.
 */

import { pgQuery } from "./pg";

export const INDIAN_NICHES = [
    "UGC creator",
    "Tech reviewer",
    "Skincare",
    "Fashion blogger",
    "Personal finance",
    "Fitness coach",
    "Food blogger",
    "Travel creator",
    "Makeup artist",
    "Home decor",
    "Parenting mom",
    "Gaming creator",
    "Infotainment",
    "Coding developer",
    "Automobile bike",
    "Lifestyle creator",
    "Sneakerhead streetwear",
    "Bookstagram",
    "Pet parent",
    "Health nutritionist",
] as const;

export const INDIAN_CITIES = [
    "Bangalore",
    "Mumbai",
    "Delhi",
    "Hyderabad",
    "Pune",
    "Chennai",
    "Kolkata",
    "Ahmedabad",
    "Jaipur",
    "Chandigarh",
    "Kochi",
    "Indore",
    "Gurgaon",
    "Noida",
    "Lucknow",
] as const;

const COLLAB_SIGNALS = [
    'collab OR PR',
    'creator OR influencer',
    'blogger OR reels',
    'UGC OR reviews',
] as const;

/** Strict denylist of non-creator Instagram paths, mega brands, & media pages */
export const NON_CREATOR_HANDLES = new Set([
    "p", "reel", "reels", "explore", "stories", "tv", "accounts", "about", "legal",
    "instagram", "meta", "facebook", "youtube", "whatsapp", "google", "apple",
    "amazonin", "amazondotin", "flipkart", "myntra", "nykaa", "nykaabeauty",
    "nykaafashion", "meesho", "ajio", "zomato", "swiggy", "swiggyindia", "blinkit",
    "zepto", "zeptonow", "bigbasket", "tatacliq", "jiomart", "mamaearth", "sugarcosmetics",
    "boat.nirvana", "oneplus_india", "samsungindia", "realmeindia", "xiaomiindia",
    "nike", "adidas", "puma", "zara", "hm", "uniqlo", "sephora", "sephora_india",
    "starbucksindia", "dominos_india", "netflix_in", "primevideoin", "disneyplushotstar",
    "spotifyindia", "virat.kohli", "narendramodi", "icc", "bcci", "ipl",
]);

let serperKeyIdx = 0;
let matrixCursor = 0;
let ytMatrixCursor = 0;
const serperKeyCooldownUntil = new Map<string, number>();
let ytCooldownUntil = 0;

export function getSerperKeys(): string[] {
    return [
        process.env.SERPER_API_KEY,
        process.env.SERPER_API_KEY_2,
        process.env.SERPER_API_KEY_3,
    ]
        .map((k) => (k || "").trim())
        .filter(Boolean);
}

export function extractInstagramHandle(urlOrText: string): string | null {
    const m = String(urlOrText || "").match(
        /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{2,30})\/?(?:\?|$|\s)/i
    );
    if (!m) return null;
    const h = m[1].toLowerCase().replace(/^\.+|\.+$/g, "");
    if (!h || h.length < 3 || NON_CREATOR_HANDLES.has(h)) return null;
    if (/^\d+$/.test(h)) return null;
    return h;
}

export interface SerperDiscoveryResult {
    query: string;
    handles: string[];
    keyUsed: string;
    creditsUsed: number;
    error?: string;
}

/**
 * Lane A: Query Serper (`site:instagram.com`) with round-robin key failover.
 */
export async function discoverHandlesViaSerper(
    query: string,
    num = 10
): Promise<SerperDiscoveryResult> {
    const keys = getSerperKeys();
    if (keys.length === 0) {
        return { query, handles: [], keyUsed: "none", creditsUsed: 0, error: "SERPER_API_KEY not configured" };
    }

    let lastErr = "unknown";
    const now = Date.now();
    for (let attempt = 0; attempt < keys.length; attempt++) {
        const idx = (serperKeyIdx + attempt) % keys.length;
        const apiKey = keys[idx];
        const keyLabel = `serper_${idx + 1}`;
        const cooldown = serperKeyCooldownUntil.get(keyLabel) || 0;
        if (cooldown > now) {
            lastErr = `${keyLabel} in cooldown`;
            continue;
        }
        try {
            const resp = await fetch("https://google.serper.dev/search", {
                method: "POST",
                headers: {
                    "X-API-KEY": apiKey,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    q: query,
                    gl: "in",
                    hl: "en",
                    num: Math.min(Math.max(num, 1), 10),
                }),
            });

            if (resp.status === 400 || resp.status === 402 || resp.status === 429 || resp.status === 403) {
                // Back off exhausted/rate-limited Serper keys for 6 hours so we don't hammer dead credits every tick
                serperKeyCooldownUntil.set(keyLabel, now + 6 * 60 * 60 * 1000);
                lastErr = `HTTP ${resp.status} on ${keyLabel} (paused 6h)`;
                continue;
            }
            if (!resp.ok) {
                lastErr = `HTTP ${resp.status} on ${keyLabel}`;
                continue;
            }

            serperKeyIdx = (idx + 1) % keys.length;
            const data: any = await resp.json();
            const found = new Set<string>();

            for (const item of data?.organic || []) {
                const fromLink = extractInstagramHandle(item?.link || "");
                if (fromLink) found.add(fromLink);
                // Also inspect title/snippet for @handle
                const titleMatch = String(item?.title || "").match(/\(@([A-Za-z0-9._]{3,30})\)/);
                if (titleMatch) {
                    const h = titleMatch[1].toLowerCase();
                    if (!NON_CREATOR_HANDLES.has(h)) found.add(h);
                }
            }

            return {
                query,
                handles: Array.from(found),
                keyUsed: keyLabel,
                creditsUsed: Number(data?.credits || 1),
            };
        } catch (err: any) {
            lastErr = err?.message || String(err);
        }
    }

    return { query, handles: [], keyUsed: "exhausted", creditsUsed: 0, error: lastErr };
}

/**
 * Generates the next structured Indian Niche x City x Collab query from the matrix.
 */
export function nextIndianMatrixQuery(): { niche: string; city: string; query: string } {
    const totalCities = INDIAN_CITIES.length;
    const totalSignals = COLLAB_SIGNALS.length;
    const nIdx = Math.floor(matrixCursor / (totalCities * totalSignals)) % INDIAN_NICHES.length;
    const cIdx = Math.floor(matrixCursor / totalSignals) % totalCities;
    const sIdx = matrixCursor % totalSignals;
    matrixCursor++;

    const niche = INDIAN_NICHES[nIdx];
    const city = INDIAN_CITIES[cIdx];
    const signal = COLLAB_SIGNALS[sIdx];
    // Unquoted natural niche + city (triple exact quotes caused 0-2 results on Google/Serper!)
    const query = `site:instagram.com ${niche} ${city} ${signal} -inurl:/p/ -inurl:/reel/ -inurl:/tv/`;
    return { niche, city, query };
}

let dbMinerOffset = 0;

/**
 * Lane B: Zero-Call DB Caption Co-Mention Miner ($0, 0 Meta Graph calls!).
 * Pages across ALL verified Indian creators in PostgreSQL using a rotating offset cursor
 * to extract unseen `@handle` co-mentions from stored `recentMedia` captions + bios.
 */
export async function mineUnseenHandlesFromStoredCaptions(limit = 60): Promise<
    { handle: string; coMentions: number; seedHandle: string }[]
> {
    const pageSize = 400;
    const rows = await pgQuery<{
        handle: string;
        bio: string | null;
        captions_text: string | null;
    }>(
        `
        SELECT
            c."handle",
            c."instagramInsights"->>'biography' AS "bio",
            (
                SELECT string_agg(COALESCE(m->>'caption', ''), ' ')
                FROM jsonb_array_elements(COALESCE(c."instagramInsights"->'recentMedia', '[]'::jsonb)) AS m
            ) AS captions_text
        FROM "Creator" c
        WHERE c."indiaSignal" = true
          AND c."instagramInsights" IS NOT NULL
        ORDER BY c."updatedAt" DESC NULLS LAST
        LIMIT $1 OFFSET $2
        `,
        [pageSize, dbMinerOffset]
    );
    dbMinerOffset = rows.length < pageSize ? 0 : dbMinerOffset + pageSize;

    const mentionCounts = new Map<string, { count: number; seed: string }>();
    const existingSet = new Set<string>();

    for (const r of rows) {
        const selfHandle = String(r.handle || "").toLowerCase().replace(/^@+/, "");
        if (selfHandle) existingSet.add(selfHandle);
        const blob = `${r.bio || ""} ${r.captions_text || ""}`;
        // Negative lookbehind prevents matching email domains (e.g. user@outlook.fr -> @outlook.fr)
        const matches = blob.match(/(?<![A-Za-z0-9._+-])@([A-Za-z0-9._]{3,30})/g) || [];
        const seenInRow = new Set<string>();
        for (const raw of matches) {
            const h = raw.slice(1).toLowerCase().replace(/^\.+|\.+$/g, "");
            if (
                !h ||
                h.length < 4 ||
                h === selfHandle ||
                seenInRow.has(h) ||
                NON_CREATOR_HANDLES.has(h) ||
                /^\d+$/.test(h) ||
                /\.(?:com|in|co|org|net|io|ai|fr|uk|de|es|edu|gov|store|shop|tech|xyz|me|info|biz|tv)$/.test(h)
            ) {
                continue;
            }
            seenInRow.add(h);
            const prev = mentionCounts.get(h);
            if (prev) prev.count += 1;
            else mentionCounts.set(h, { count: 1, seed: selfHandle });
        }
    }

    const candidates = Array.from(mentionCounts.entries())
        .filter(([h]) => !existingSet.has(h))
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, limit * 3);

    if (candidates.length === 0) return [];

    // Filter out handles that already exist in "Creator" or "CreatorHarvestQueue"
    const handleList = candidates.map(([h]) => h);
    const alreadyInDb = await pgQuery<{ h: string }>(
        `
        SELECT LOWER(REPLACE("handle", '@', '')) AS h
        FROM "Creator"
        WHERE LOWER(REPLACE("handle", '@', '')) = ANY($1::text[])
        UNION
        SELECT LOWER(REPLACE("handle", '@', '')) AS h
        FROM "CreatorHarvestQueue"
        WHERE LOWER(REPLACE("handle", '@', '')) = ANY($1::text[])
        `,
        [handleList]
    ).catch(() => []);

    const dbSet = new Set(alreadyInDb.map((x) => x.h));
    return candidates
        .filter(([h]) => !dbSet.has(h))
        .slice(0, limit)
        .map(([handle, meta]) => ({
            handle,
            coMentions: meta.count,
            seedHandle: meta.seed,
        }));
}

/**
 * Lane C: ScrapeCreators Native Popular Topic Discovery (`SCRAPECREATORS_API_KEY`, 1 credit = ~12-20 clean Indian creators!).
 */
export async function discoverHandlesViaScrapeCreators(
    query: string,
    limit = 25
): Promise<{ handles: string[]; creditsRemaining?: number; error?: string }> {
    const apiKey = (process.env.SCRAPECREATORS_API_KEY || "").trim();
    if (!apiKey) return { handles: [], error: "SCRAPECREATORS_API_KEY not configured" };

    try {
        const url = `https://api.scrapecreators.com/v1/instagram/search/popular?query=${encodeURIComponent(query)}`;
        const resp = await fetch(url, {
            headers: { "x-api-key": apiKey },
            signal: AbortSignal.timeout(18000),
        });
        if (!resp.ok) {
            return { handles: [], error: `HTTP ${resp.status}` };
        }
        const rawText = await resp.text();
        let data: any = {};
        try {
            data = JSON.parse(rawText);
        } catch {}

        const found = new Set<string>();
        for (const post of data?.posts || []) {
            const u = String(post?.owner?.username || post?.user?.username || post?.username || "")
                .toLowerCase()
                .replace(/^@+/, "")
                .trim();
            if (u && u.length >= 3 && !NON_CREATOR_HANDLES.has(u) && !/^\d+$/.test(u)) {
                found.add(u);
            }
        }
        if (found.size === 0) {
            const matches = rawText.matchAll(/"username"\s*:\s*"([a-zA-Z0-9._]{3,30})"/g);
            for (const m of matches) {
                const u = m[1].toLowerCase().replace(/^\.+|\.+$/g, "");
                if (u && u.length >= 3 && !NON_CREATOR_HANDLES.has(u) && !/^\d+$/.test(u)) {
                    found.add(u);
                    if (found.size >= limit) break;
                }
            }
        }
        return {
            handles: Array.from(found).slice(0, limit),
            creditsRemaining: typeof data?.credits_remaining === "number" ? data.credits_remaining : undefined,
        };
    } catch (err: any) {
        return { handles: [], error: err?.message || String(err) };
    }
}

/**
 * Dedicated YouTube matrix cursor — advances 1 unique (niche, city) per call so YouTube never repeats the same query 4x!
 */
export function nextYoutubeIndianQuery(): { niche: string; city: string } {
    const totalCities = INDIAN_CITIES.length;
    const nIdx = Math.floor(ytMatrixCursor / totalCities) % INDIAN_NICHES.length;
    const cIdx = ytMatrixCursor % totalCities;
    ytMatrixCursor++;
    return { niche: INDIAN_NICHES[nIdx], city: INDIAN_CITIES[cIdx] };
}

/**
 * Lane D ($0): Free YouTube Data API v3 (`YOUTUBE_API_KEY`, 10K free units/day) -> Linked Instagram Handle Harvester.
 * Searches 40 Indian creator videos (`type=video&maxResults=40&regionCode=IN`, 100 units) + batches all unique
 * channel descriptions in 1 `channels.list` call (1 unit) -> 10-20x higher IG handle yield per quota unit!
 */
export async function discoverHandlesViaYoutubeV3(
    niche: string,
    city: string,
    limit = 35
): Promise<{ handles: string[]; error?: string }> {
    const apiKey = (process.env.YOUTUBE_API_KEY || "").trim();
    if (!apiKey) return { handles: [], error: "YOUTUBE_API_KEY not configured" };
    if (Date.now() < ytCooldownUntil) {
        return { handles: [], error: "YT quota cooldown active" };
    }

    try {
        const q = `${niche} ${city || "India"} vlog OR review OR reel`.trim();
        const sResp = await fetch(
            `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&regionCode=IN&maxResults=40&q=${encodeURIComponent(q)}&key=${encodeURIComponent(apiKey)}`,
            { signal: AbortSignal.timeout(14000) }
        );
        if (sResp.status === 429 || sResp.status === 403) {
            // Back off 60 minutes when daily YT quota is exhausted
            ytCooldownUntil = Date.now() + 60 * 60 * 1000;
            return { handles: [], error: `YT quota HTTP ${sResp.status} (paused 60m)` };
        }
        if (!sResp.ok) return { handles: [], error: `YT search HTTP ${sResp.status}` };
        const sData: any = await sResp.json();
        const found = new Set<string>();
        const cidsSet = new Set<string>();

        const scanTextForIg = (text: string) => {
            if (!text) return;
            const urlMatches = text.matchAll(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{3,30})/gi);
            for (const m of urlMatches) {
                const h = m[1].toLowerCase().replace(/^\.+|\.+$/g, "");
                if (h.length >= 3 && !NON_CREATOR_HANDLES.has(h) && !/^\d+$/.test(h)) found.add(h);
            }
            const labelMatches = text.matchAll(/(?:instagram|insta|ig)\s*[:\-–|]\s*@?([a-zA-Z][a-zA-Z0-9._]{2,29})\b/gi);
            for (const m of labelMatches) {
                const h = m[1].toLowerCase().replace(/^\.+|\.+$/g, "");
                if (h.length >= 3 && !NON_CREATOR_HANDLES.has(h) && !/^\d+$/.test(h)) found.add(h);
            }
        };

        for (const it of sData?.items || []) {
            const cid = String(it?.snippet?.channelId || "").trim();
            if (cid) cidsSet.add(cid);
            scanTextForIg(String(it?.snippet?.description || ""));
        }

        const cids = Array.from(cidsSet).slice(0, 50);
        if (cids.length > 0) {
            const cResp = await fetch(
                `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(cids.join(","))}&key=${encodeURIComponent(apiKey)}`,
                { signal: AbortSignal.timeout(14000) }
            );
            if (cResp.ok) {
                const cData: any = await cResp.json();
                for (const ch of cData?.items || []) {
                    scanTextForIg(String(ch?.snippet?.description || ""));
                    if (found.size >= limit) break;
                }
            }
        }
        return { handles: Array.from(found).slice(0, limit) };
    } catch (err: any) {
        return { handles: [], error: err?.message || String(err) };
    }
}
