/**
 * NODD MEN Phase 2 & 3 Pipeline (server/nodd_discovery_pipeline.ts)
 * -----------------------------------------------------------------
 * Strictly scoped to Creator Scouting & Enrichment for `org_nodd_men` (PRD v2.1):
 *   - Layer 1: Brand-Tagged & Collab Discovery (`apify~instagram-tagged-scraper`)
 *   - Layer 2: India Review / GRWM / UGC Hashtag Reels (`apify~instagram-hashtag-scraper`)
 *   - Layer 3: $0 YouTube India Shorts -> IG Cross-Link Feeder
 *   - Hydration: Cookie-Free `apify~instagram-profile-scraper` (<=100/run, bounded retries, zero session cookies)
 *   - Pre-Enrichment Discard Gate (Private, Personal, <minFollowers, Brand/Clinic/Store)
 *   - Canonical Identity Resolution (`CreatorIdentity`) + `DiscoveryBatch` + `CreatorAdmissionEvent`
 *   - 3-Stage $0 Original-Email Waterfall: bio_regex -> external_link_crawl (HTML + __NEXT_DATA__) -> youtube_about / agency_desk
 *   - All DB writes run inside `withTenantTransaction(workspaceId, ...)` enforcing PostgreSQL RLS.
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "./pg";
import { discoverHandlesViaYoutubeV3 } from "./serper_discovery";
import { inferCategoryFromText, inferCityFromText } from "./creator_scout";

export const NODD_MEN_WORKSPACE_ID = "org_nodd_men";

export const NODD_MEN_SEED_BRANDS = [
    "beardo.official",
    "ustraa",
    "themancompany",
    "bombayshavingcompany",
    "minimalist__",
    "thedermacoindia",
    "letshyphen",
    "dotandkey.skincare",
    "foxtaleskin",
    "deconstruct_skincare",
    "pilgrim",
    "mcaffeineofficial",
    "manmatters",
    "snitch.co.in",
    "thesouledstore",
    "bewakoofofficial",
    "muscleblaze",
    "boat.nirvana",
    "bellavita.official",
    "nykaaman",
    "plumgoodness",
    "cetaphil_india",
    "ceraveindia",
    "urbangabru",
    "spruceshaveclub",
] as const;

export const NODD_MEN_HASHTAGS = [
    "mensskincareindia",
    "grwmindia",
    "skincareindia",
    "nykaaman",
    "amazonfindsindia",
    "myntrahaul",
    "indianugccreator",
    "mensgroomingindia",
    "snitchhaul",
    "prunboxingindia",
    "mensfashionindia",
    "indianskincareblogger",
    "skincarereviewindia",
    "ugccreatorindia",
    "menslifestyleindia",
] as const;

export type DiscoveryChannel = "brand_tagged" | "hashtag" | "youtube_crosslink" | "manual";
export type EmailSource = "bio_regex" | "external_link_crawl" | "youtube_about" | "agency_desk" | "enriched_db" | "manual";

export interface RawDiscoveredCandidate {
    rawHandle: string;
    platformHandle: string;
    canonicalKey: string;
    discoveryChannel: DiscoveryChannel;
    sourceTag: string;
    sampleReelUrl?: string;
    sampleCaption?: string;
}

export interface HydratedProfile {
    platformHandle: string;
    platformUserId?: string;
    fullName: string;
    biography: string;
    externalUrl?: string;
    profilePictureUrl?: string;
    followersCount: number;
    followingCount: number;
    postsCount: number;
    isPrivate: boolean;
    isVerified: boolean;
    isBusinessAccount?: boolean;
    businessCategoryName?: string;
    recentCaptions: string[];
    latestThumbnails?: string[];
    sampleReelUrl?: string;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+?91[\s.-]?|0)?([6-9]\d{9})(?!\d)/;
const WA_RE = /(?:wa\.me\/|api\.whatsapp\.com\/send\?phone=)\+?(\d{10,13})/i;
const BIO_LINK_RE =
    /(?:https?:\/\/)?(?:linktr\.ee|beacons\.ai|bio\.link|linkin\.bio|taplink\.cc|campsite\.bio|wishlink\.com|cosmofeed\.com|stan\.store)\/[A-Za-z0-9_.\-/]+/gi;

const BLOCKED_EMAIL_DOMAINS =
    /(?:linktr\.ee|linktw\.in|beacons\.ai|bio\.link|linkin\.bio|taplink\.cc|campsite\.bio|stan\.store|wishlink\.com|cosmofeed\.com|exlyapp\.com|example\.com|instagram\.com|facebook\.com|google\.com|sentry\.io|wixpress\.com|cloudflare\.com|w3\.org|schema\.org|noreply@|no-reply@|support@|gmail\.co$)/i;

const BRAND_OR_STORE_HANDLE_RE =
    /(?:officialstore|official_store|\.store$|_store$|store$|cosmetics$|skincare$|clinic$|hospital$|pharmacy$|salon$|boutique$|jewels$|jewellery$|agency$|media$|news$|memes?$|fanpage|fp$|_fc$|updates$|edits$|wholesale|traders|enterprise|pvtltd|barbershop|hairstudio|dermatology|medspa|astrolog|tarot|realestate|property|betting|casino|crypto)/i;

const FOREIGN_SCRIPT_RE = /[\u0600-\u06FF\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0E00-\u0E7F]/;
const INDIAN_SCRIPT_RE = /[\u0900-\u0D7F]/;
const FOREIGN_FLAG_RE = /🇺🇸|🇬🇧|🇨🇦|🇦🇺|🇵🇰|🇧🇩|🇦🇪|🇸🇦|🇮🇩|🇲🇾|🇵🇭|🇸🇬|🇩🇪|🇫🇷|🇪🇸|🇮🇹|🇧🇷|🇲🇽|🇯🇵|🇰🇷|🇳🇬|🇿🇦|🇹🇷|🇪🇬|🇱🇰|🇳🇵/;
const FOREIGN_LOC_RE =
    /\b(usa|u\.s\.a|united states|new york|nyc|los angeles|california|texas|chicago|miami|seattle|atlanta|boston|london|u\.k\.|united kingdom|manchester|birmingham|canada|toronto|vancouver|montreal|australia|sydney|melbourne|pakistan|karachi|lahore|islamabad|rawalpindi|bangladesh|dhaka|chittagong|indonesia|jakarta|bali|malaysia|kuala lumpur|philippines|manila|singapore|dubai|uae|abu dhabi|saudi|riyadh|jeddah|qatar|doha|kuwait|oman|bahrain|germany|berlin|france|paris|spain|madrid|italy|milan|brazil|mexico|nigeria|lagos|south africa|johannesburg|egypt|cairo|turkey|istanbul)\b/i;
const FOREIGN_PHONE_RE = /(?:\+1[\s.-]?\d{3}|\+44|\+92|\+880|\+971|\+966|\+61|\+62|\+60|\+63|\+65|\+49|\+33|\+234)\b/;
const FOREIGN_EMAIL_TLD_RE = /\.(pk|uk|ca|au|ae|sg|my|id|ph|de|fr|br|ng|za|bd|tr|eg)$/i;

const INDIAN_SIGNAL_TEXT_RE =
    /🇮🇳|\b(india|indian|bharat|hindustan|desi|dilli|bambai|mumbai|delhi|new delhi|bengaluru|bangalore|hyderabad|chennai|kolkata|pune|ahmedabad|jaipur|chandigarh|indore|lucknow|surat|noida|gurgaon|gurugram|kochi|goa|nagpur|bhopal|vadodara|coimbatore|nashik|patna|guwahati|dehradun|ncr|maharashtra|karnataka|gujarat|punjab|rajasthan|kerala|tamil nadu|telangana|west bengal|uttar pradesh|inr|rupees)\b|₹|\+91\b/i;

const INDIAN_BRAND_TEXT_RE =
    /\b(beardo|ustraa|themancompany|man company|bombay shaving|bombayshavingcompany|manmatters|man matters|nykaaman|nykaa|snitch|minimalist|dermaco|the derma co|hyphen|urbangabru|spruce|mufti|rare rabbit|souled store|thesouledstore|bewakoof|muscleblaze|myntra|ajio|flipkart|amazon\.in|zepto|blinkit|meesho|mamaearth|plum|foxtale|dot\s*&\s*key|deconstruct|mcaffeine|pilgrim|bellavita)\b/i;

const INDIAN_MEN_BRAND_SET = new Set([
    "beardo.official",
    "ustraa",
    "themancompany",
    "bombayshavingcompany",
    "manmatters",
    "nykaaman",
    "urbangabru",
    "spruceshaveclub",
    "snitch.co.in",
    "thesouledstore",
    "bewakoofofficial",
    "muscleblaze",
    "minimalist__",
    "thedermacoindia",
    "letshyphen",
    "rarerabbit_in",
]);

const OFF_NICHE_BIO_RE =
    /\b(bridal makeup|mehendi|mehndi|saree draping|lehenga|real estate|property dealer|astrologer|numerology|tarot|stock market tips|crypto trader|forex|betting|dream11|meme page|memes daily|fan page|fanpage|unofficial fan|news portal|breaking news|dermatology clinic|hair transplant clinic|wholesale supplier|manufacturer|order via dm|dm to order|shipping worldwide|worldwide shipping)\b/i;

const NODD_MEN_FIT_RE =
    /\b(men'?s?\s*(grooming|skincare|fashion|style|lifestyle|wear|care|hair|beard)|grooming|menswear|beard|skincare|skin care|grwm|self[\s-]?care|lifestyle|fashion|style|fitness|gym|workout|aesthetic|ugc|content creator|digital creator|influencer|model|actor|blogger|reviewer|unboxing|haul|fragrance|perfume|hairstyle|haircare|hair care)\b/i;

export function evaluateStrictIndianResidency(
    prof: HydratedProfile,
    cand: RawDiscoveredCandidate,
    email?: string | null
): { isIndian: boolean; confidence: number; reason: string } {
    const bioAndName = `${prof.fullName || ""} ${prof.biography || ""}`;
    const fullBlob = `${bioAndName} ${prof.externalUrl || ""} ${(prof.recentCaptions || []).slice(0, 5).join(" ")}`;
    const loc = inferCityFromText(bioAndName);
    const hasIndianCity = Boolean(loc.city || loc.state);
    const hasIndianText = INDIAN_SIGNAL_TEXT_RE.test(fullBlob) || INDIAN_SCRIPT_RE.test(bioAndName);
    const hasIndianEmail = Boolean(email && /\.in$/i.test(email));
    const hasIndianBrandText = INDIAN_BRAND_TEXT_RE.test(fullBlob);
    const hasIndianAgency = AGENCY_DESKS.some((ag) => ag.handles.some((h) => fullBlob.toLowerCase().includes(h)));
    const fromIndianBrandSeed =
        cand.discoveryChannel === "brand_tagged" && INDIAN_MEN_BRAND_SET.has(cand.sourceTag.toLowerCase());

    // Hard foreign script reject (Arabic, Cyrillic, CJK, Thai)
    if (FOREIGN_SCRIPT_RE.test(bioAndName)) {
        return { isIndian: false, confidence: 5, reason: "foreign_script" };
    }
    // Hard foreign TLD / phone reject unless explicitly India-based
    if (email && FOREIGN_EMAIL_TLD_RE.test(email) && !hasIndianCity && !hasIndianText) {
        return { isIndian: false, confidence: 10, reason: "foreign_email_tld" };
    }
    if (FOREIGN_PHONE_RE.test(bioAndName) && !hasIndianCity && !hasIndianText) {
        return { isIndian: false, confidence: 10, reason: "foreign_phone" };
    }
    if ((FOREIGN_FLAG_RE.test(bioAndName) || FOREIGN_LOC_RE.test(bioAndName)) && !hasIndianCity && !hasIndianText) {
        return { isIndian: false, confidence: 15, reason: "foreign_location" };
    }

    let score = 0;
    if (hasIndianCity) score += 50;
    if (hasIndianText) score += 45;
    if (hasIndianEmail) score += 40;
    if (hasIndianAgency) score += 40;
    if (hasIndianBrandText) score += 35;
    if (fromIndianBrandSeed) score += 35;
    if (cand.discoveryChannel === "hashtag" && /india|nykaaman|snitch|beardo|desi/i.test(cand.sourceTag)) score += 20;
    if (/\b(collab|barter|pr|paid collab|dm for collab)\b/i.test(bioAndName) && (fromIndianBrandSeed || hasIndianBrandText)) {
        score += 15;
    }

    const capped = Math.min(99, score);
    // Require genuine Indian verification (>= 50 if from verified Indian brand tag, >= 65 otherwise)
    const threshold = fromIndianBrandSeed ? 50 : 65;
    if (capped < threshold) {
        return { isIndian: false, confidence: capped, reason: "insufficient_india_signal" };
    }
    return { isIndian: true, confidence: Math.max(70, capped), reason: "verified_indian" };
}

export function evaluateNoddMenFit(
    prof: HydratedProfile,
    cand: RawDiscoveredCandidate
): { isFit: boolean; category: string; subGenres: string[]; reason: string } {
    const blob = `${prof.fullName || ""} ${prof.biography || ""} ${prof.businessCategoryName || ""} ${(prof.recentCaptions || []).slice(0, 4).join(" ")}`;
    if (OFF_NICHE_BIO_RE.test(blob)) {
        return { isFit: false, category: "Other", subGenres: [], reason: "off_niche_bio" };
    }
    const lower = blob.toLowerCase();
    const subGenres: string[] = [];
    if (/\b(grooming|beard|shav|trimmer|hair\s*wax|hair\s*care|hairstyle|mens?\s*grooming)\b/i.test(lower)) subGenres.push("Men's Grooming");
    if (/\b(skincare|skin\s*care|sunscreen|serum|face\s*wash|cleanser|moisturizer|acne|derma)\b/i.test(lower)) subGenres.push("Skincare");
    if (/\b(menswear|men'?s?\s*fashion|men'?s?\s*style|streetwear|outfit|ootd|snitch|fashion)\b/i.test(lower)) subGenres.push("Menswear");
    if (/\b(grwm|get ready with me)\b/i.test(lower)) subGenres.push("GRWM");
    if (/\b(ugc|product review|unboxing|haul|review)\b/i.test(lower)) subGenres.push("UGC");
    if (/\b(fitness|gym|workout|physique|athlete|bodybuilding|calisthenics)\b/i.test(lower)) subGenres.push("Fitness");
    if (/\b(fragrance|perfume|cologne)\b/i.test(lower)) subGenres.push("Fragrance");
    if (/\b(lifestyle|self[\s-]?care|daily\s*routine|vlog)\b/i.test(lower)) subGenres.push("Lifestyle");

    const hasFitSignal = subGenres.length > 0 || NODD_MEN_FIT_RE.test(blob);
    const fromMenBrand = INDIAN_MEN_BRAND_SET.has(cand.sourceTag.toLowerCase());

    if (!hasFitSignal && !fromMenBrand) {
        return { isFit: false, category: "Other", subGenres: [], reason: "no_nodd_men_fit" };
    }

    const category =
        subGenres.includes("Men's Grooming")
            ? "Men's Grooming"
            : subGenres.includes("Skincare")
              ? "Skincare"
              : subGenres.includes("Menswear")
                ? "Menswear"
                : subGenres.includes("Fitness")
                  ? "Fitness"
                  : subGenres.includes("UGC")
                    ? "UGC"
                    : inferCategoryFromText(blob, "Lifestyle");

    return {
        isFit: true,
        category,
        subGenres: subGenres.length > 0 ? subGenres.slice(0, 4) : ["Lifestyle", "Men's Grooming"],
        reason: "nodd_men_fit",
    };
}

const AGENCY_DESKS: Array<{ handles: string[]; name: string; email: string }> = [
    { handles: ["iplix", "iplixmedia"], name: "IPLIX Media", email: "contact@iplix.in" },
    { handles: ["monk_e", "monk-e", "monketalent", "monkentertainment"], name: "Monk-E", email: "talent@monk-e.in" },
    { handles: ["honeycombmedia", "honeycomb"], name: "Honeycomb Media", email: "info@honeycombmedia.in" },
    { handles: ["chtrbox", "chatterbox"], name: "Chtrbox Talent", email: "talent@chtrbox.com" },
    { handles: ["cloutpocketaces", "pocketaces"], name: "Clout by Pocket Aces", email: "clout@pocketaces.in" },
    { handles: ["nofiltr", "nofiltr.social", "nofiltrsocial"], name: "Nofiltr.Group", email: "hello@nofiltr.social" },
    { handles: ["opraahfx", "opraah"], name: "OpraahFx", email: "connect@opraahfx.com" },
    { handles: ["schbang", "schbanginfluence"], name: "Schbang Influence", email: "bd@schbang.com" },
    { handles: ["wldd", "wldd.social"], name: "WLDD Social", email: "hello@wldd.in" },
    { handles: ["madinfluence", "mad_influence"], name: "Mad Influence", email: "info@madinfluence.com" },
    { handles: ["collectiveartists", "bigbangsocial"], name: "Collective Artists", email: "info@collectiveartists.com" },
];

export function normalizePlatformHandle(raw: string): string {
    return String(raw || "")
        .replace(/.*instagram\.com\//i, "")
        .replace(/[/?#].*/g, "")
        .replace(/^@+/, "")
        .trim()
        .toLowerCase();
}

export function buildCanonicalKey(platformHandle: string): string {
    return normalizePlatformHandle(platformHandle).replace(/[._-]+/g, "");
}

function getApifyToken(): string {
    return String(process.env.APIFY_API_TOKEN || "").trim();
}

async function runApifyActorSync<T = any>(
    actorId: string,
    input: Record<string, any>,
    timeoutSec = 180
): Promise<{ items: T[]; runId: string | null; costUsd: number }> {
    const token = getApifyToken();
    if (!token) throw new Error("APIFY_API_TOKEN is not configured in .env");

    const url = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}&timeout=${timeoutSec}`;
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout((timeoutSec + 20) * 1000),
    });

    if (!res.ok) {
        const err = await res.text().catch(() => "");
        throw new Error(`Apify ${actorId} HTTP ${res.status}: ${err.slice(0, 200)}`);
    }

    const items = (await res.json()) as T[];
    const runId = res.headers.get("x-apify-run-id") || null;
    const costHeader = Number(res.headers.get("x-apify-run-cost-usd") || 0);
    return {
        items: Array.isArray(items) ? items : [],
        runId,
        costUsd: Number.isFinite(costHeader) ? costHeader : 0,
    };
}

/**
 * Layer 1: Brand-Tagged & Collab Discovery (apify~instagram-tagged-scraper)
 */
export async function discoverBrandTaggedCandidates(
    brands: string[],
    resultsPerBrand = 40
): Promise<{ candidates: RawDiscoveredCandidate[]; runId: string | null; costUsd: number }> {
    const brandSet = new Set(brands.map(normalizePlatformHandle));
    const { items, runId, costUsd } = await runApifyActorSync<any>("apify~instagram-tagged-scraper", {
        username: Array.from(brandSet),
        resultsLimit: resultsPerBrand,
    });

    const seen = new Map<string, RawDiscoveredCandidate>();
    for (const post of items) {
        const rawHandle = String(post?.ownerUsername || post?.owner?.username || "").trim();
        const platformHandle = normalizePlatformHandle(rawHandle);
        if (!platformHandle || platformHandle.length < 3 || brandSet.has(platformHandle)) continue;
        if (!seen.has(platformHandle)) {
            seen.set(platformHandle, {
                rawHandle: rawHandle.startsWith("@") ? rawHandle : `@${platformHandle}`,
                platformHandle,
                canonicalKey: buildCanonicalKey(platformHandle),
                discoveryChannel: "brand_tagged",
                sourceTag: String(post?.inputUrl || post?.taggedBrand || brands[0] || "brand_tagged"),
                sampleReelUrl: post?.url || (post?.shortCode ? `https://www.instagram.com/reel/${post.shortCode}/` : undefined),
                sampleCaption: typeof post?.caption === "string" ? post.caption.slice(0, 300) : undefined,
            });
        }
    }
    return { candidates: Array.from(seen.values()), runId, costUsd };
}

/**
 * Layer 2: India Review / GRWM / UGC Hashtag Reel Discovery (apify~instagram-hashtag-scraper)
 */
export async function discoverHashtagReelCandidates(
    hashtags: string[],
    resultsPerTag = 50
): Promise<{ candidates: RawDiscoveredCandidate[]; runId: string | null; costUsd: number }> {
    const cleanTags = hashtags.map((h) => h.replace(/^#+/, "").trim().toLowerCase()).filter(Boolean);
    const { items, runId, costUsd } = await runApifyActorSync<any>("apify~instagram-hashtag-scraper", {
        hashtags: cleanTags,
        resultsType: "reels",
        resultsLimit: resultsPerTag,
    });

    const seen = new Map<string, RawDiscoveredCandidate>();
    for (const post of items) {
        const rawHandle = String(post?.ownerUsername || post?.owner?.username || "").trim();
        const platformHandle = normalizePlatformHandle(rawHandle);
        if (!platformHandle || platformHandle.length < 3) continue;
        if (!seen.has(platformHandle)) {
            seen.set(platformHandle, {
                rawHandle: rawHandle.startsWith("@") ? rawHandle : `@${platformHandle}`,
                platformHandle,
                canonicalKey: buildCanonicalKey(platformHandle),
                discoveryChannel: "hashtag",
                sourceTag: `#${post?.hashtag || cleanTags[0] || "hashtag"}`,
                sampleReelUrl: post?.url || (post?.shortCode ? `https://www.instagram.com/reel/${post.shortCode}/` : undefined),
                sampleCaption: typeof post?.caption === "string" ? post.caption.slice(0, 300) : undefined,
            });
        }
    }
    return { candidates: Array.from(seen.values()), runId, costUsd };
}

/**
 * Layer 3 ($0): YouTube India Shorts -> IG Cross-Link Discovery
 */
export async function discoverYoutubeCrossLinkCandidates(
    queries: Array<{ niche: string; city: string }>,
    limitPerQuery = 30
): Promise<{ candidates: RawDiscoveredCandidate[]; costUsd: number }> {
    const seen = new Map<string, RawDiscoveredCandidate>();
    for (const q of queries) {
        const res = await discoverHandlesViaYoutubeV3(q.niche, q.city, limitPerQuery).catch(() => ({ handles: [] as string[] }));
        for (const h of res.handles) {
            const platformHandle = normalizePlatformHandle(h);
            if (!platformHandle || platformHandle.length < 3 || seen.has(platformHandle)) continue;
            seen.set(platformHandle, {
                rawHandle: `@${platformHandle}`,
                platformHandle,
                canonicalKey: buildCanonicalKey(platformHandle),
                discoveryChannel: "youtube_crosslink",
                sourceTag: `${q.niche} · ${q.city}`,
            });
        }
    }
    return { candidates: Array.from(seen.values()), costUsd: 0 };
}

/**
 * Cookie-Free Batch Hydration (apify~instagram-profile-scraper, <=100/run + 1 bounded retry)
 * Explicitly cookie-free: does NOT use IG session cookies and does NOT rely on redacted public_email.
 */
export async function hydrateProfilesCookieFree(
    handles: string[]
): Promise<{ hydrated: Map<string, HydratedProfile>; incompleteHandles: string[]; totalCostUsd: number }> {
    const hydrated = new Map<string, HydratedProfile>();
    const uniqueHandles = Array.from(new Set(handles.map(normalizePlatformHandle).filter(Boolean)));
    const BATCH_SIZE = 80;
    let totalCostUsd = 0;

    const mapItem = (item: any): HydratedProfile | null => {
        const platformHandle = normalizePlatformHandle(item?.username || item?.inputUrl || "");
        if (!platformHandle) return null;
        const posts = Array.isArray(item?.latestPosts) ? item.latestPosts : [];
        const recentCaptions = posts
            .slice(0, 12)
            .map((p: any) => String(p?.caption || "").trim())
            .filter(Boolean);
        const latestThumbnails = posts
            .slice(0, 4)
            .map((p: any) => String(p?.displayUrl || p?.thumbnailSrc || "").trim())
            .filter(Boolean);
        return {
            platformHandle,
            platformUserId: item?.id ? String(item.id) : undefined,
            fullName: String(item?.fullName || platformHandle).trim(),
            biography: String(item?.biography || "").trim(),
            externalUrl: item?.externalUrl ? String(item.externalUrl).trim() : undefined,
            profilePictureUrl: item?.profilePicUrlHD || item?.profilePicUrl || undefined,
            followersCount: Number(item?.followersCount || 0),
            followingCount: Number(item?.followsCount || 0),
            postsCount: Number(item?.postsCount || 0),
            isPrivate: Boolean(item?.private),
            isVerified: Boolean(item?.verified),
            isBusinessAccount: typeof item?.isBusinessAccount === "boolean" ? item.isBusinessAccount : undefined,
            businessCategoryName: item?.businessCategoryName ? String(item.businessCategoryName) : undefined,
            recentCaptions,
            latestThumbnails,
            sampleReelUrl: posts[0]?.url || undefined,
        };
    };

    const runChunk = async (chunk: string[]) => {
        const { items, costUsd } = await runApifyActorSync<any>("apify~instagram-profile-scraper", {
            usernames: chunk,
        });
        totalCostUsd += costUsd;
        for (const it of items) {
            const prof = mapItem(it);
            if (prof) hydrated.set(prof.platformHandle, prof);
        }
    };

    for (let i = 0; i < uniqueHandles.length; i += BATCH_SIZE) {
        const chunk = uniqueHandles.slice(i, i + BATCH_SIZE);
        try {
            await runChunk(chunk);
        } catch (e: any) {
            console.warn(`[NODD-Hydrate] Batch ${i}-${i + chunk.length} failed, retrying once:`, e?.message);
            await runChunk(chunk).catch(() => {});
        }
    }

    // 1 bounded retry for any missing/incomplete handles
    const missing = uniqueHandles.filter((h) => !hydrated.has(h));
    if (missing.length > 0 && missing.length <= 80) {
        await runChunk(missing).catch(() => {});
    }

    const incompleteHandles = uniqueHandles.filter((h) => !hydrated.has(h));
    return { hydrated, incompleteHandles, totalCostUsd };
}

/**
 * Phase 3: 3-Stage $0 Original-Email Extraction Waterfall
 * Stage 1: bio_regex (bio + last 12 captions)
 * Stage 2: external_link_crawl (HTML + __NEXT_DATA__ hydration JSON for Linktree/Beacons/Wishlink/Cosmofeed)
 * Stage 3: agency_desk / youtube_about fallback + strict junk-domain blocklist
 */
const GENERIC_ROLE_PREFIX_RE =
    /^(info|support|admin|legal|hr|sales|help|careers|privacy|press|billing|office|customercare|care|service|feedback|noreply|no-reply|donotreply|webmaster|postmaster|customerservice|orders|returns|marketing|hello|contact|enquiry|enquiries|team|talent|bd|pr|partnerships|media|business|collab|collaborations)@/i;
const PERSONAL_EMAIL_DOMAINS_RE =
    /@(gmail\.com|googlemail\.com|yahoo\.com|yahoo\.co\.in|yahoo\.in|outlook\.com|hotmail\.com|live\.com|icloud\.com|me\.com|rediffmail\.com|protonmail\.com|proton\.me)$/i;

export function sanitizeEmail(raw: string): string {
    return String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/^(?:e-?mail|mail|contact|collab|business|pr)[:\-_]+/i, "")
        .replace(/^[-_.'":;,\s]+/, "")
        .replace(/[-_.'":;,\s]+$/, "");
}

export function isValidNonGenericCreatorEmail(rawEmail: string | null | undefined): boolean {
    if (!rawEmail) return false;
    const clean = sanitizeEmail(rawEmail);
    if (!/^[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean)) return false;
    if (BLOCKED_EMAIL_DOMAINS.test(clean)) return false;
    // Reject generic role/company/agency-desk emails on custom domains (e.g. legal@makeindiasafe.com, hello@guardian.in, talent@chtrbox.com, info@honeycombmedia.in)
    if (!PERSONAL_EMAIL_DOMAINS_RE.test(clean) && GENERIC_ROLE_PREFIX_RE.test(clean)) {
        return false;
    }
    // Reject ultra-generic local parts even on free domains (e.g. info@gmail.com, admin@gmail.com)
    if (/^(info|support|admin|noreply|no-reply|test|example|user|email|mail)@/i.test(clean)) {
        return false;
    }
    return true;
}

export function extractEmailAndPhoneFromText(text: string): { email: string | null; phone: string | null } {
    const rawEmails = String(text || "").match(EMAIL_RE) || [];
    let email: string | null = null;
    for (const raw of rawEmails) {
        const clean = sanitizeEmail(raw);
        if (isValidNonGenericCreatorEmail(clean)) {
            email = clean;
            break;
        }
    }
    const wa = String(text || "").match(WA_RE);
    const phone = wa ? wa[1] : (String(text || "").match(PHONE_RE)?.[1] || null);
    return { email, phone };
}

async function crawlExternalLinkForContacts(url: string): Promise<{ email: string | null; phone: string | null }> {
    const fullUrl = url.startsWith("http") ? url : `https://${url}`;
    try {
        const res = await fetch(fullUrl, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
                Accept: "text/html,application/xhtml+xml",
            },
            signal: AbortSignal.timeout(8000),
            redirect: "follow",
        });
        if (!res.ok) return { email: null, phone: null };
        const html = (await res.text()).slice(0, 220_000);
        // Parses both visible HTML AND embedded __NEXT_DATA__ / JSON payloads used by Linktree/Beacons/Cosmofeed!
        const unescaped = html.replace(/\\u0040/g, "@").replace(/\\\//g, "/");
        return extractEmailAndPhoneFromText(unescaped);
    } catch {
        return { email: null, phone: null };
    }
}

export async function runThreeStageEmailWaterfall(prof: HydratedProfile): Promise<{
    email: string | null;
    emailSource: EmailSource | null;
    phone: string | null;
    agencyName: string | null;
}> {
    // Stage 1: Bio + Last 12 Captions Regex
    const bioHit = extractEmailAndPhoneFromText(prof.biography);
    if (bioHit.email) {
        return { email: bioHit.email, emailSource: "bio_regex", phone: bioHit.phone, agencyName: null };
    }
    const captionsText = prof.recentCaptions.join(" ");
    const capHit = extractEmailAndPhoneFromText(captionsText);
    if (capHit.email) {
        return { email: capHit.email, emailSource: "bio_regex", phone: bioHit.phone || capHit.phone, agencyName: null };
    }

    // Stage 2: Link-in-Bio Deep Crawl (Linktree, Beacons, Wishlink, Cosmofeed, Stan.store, Website)
    const bioLinks = prof.biography.match(BIO_LINK_RE) || [];
    const targetUrl = prof.externalUrl || bioLinks[0] || "";
    let phone = bioHit.phone || capHit.phone || null;
    if (targetUrl && !/instagram\.com|youtube\.com\/watch/i.test(targetUrl)) {
        const linkHit = await crawlExternalLinkForContacts(targetUrl);
        if (linkHit.phone && !phone) phone = linkHit.phone;
        if (linkHit.email) {
            return { email: linkHit.email, emailSource: "external_link_crawl", phone, agencyName: null };
        }
    }

    // Stage 3: Indian Talent Agency tagging (do NOT inject generic desk emails as primary creator email)
    const lowerBlob = `${prof.biography} ${captionsText}`.toLowerCase();
    for (const ag of AGENCY_DESKS) {
        if (ag.handles.some((h) => lowerBlob.includes(`@${h}`))) {
            return { email: null, emailSource: null, phone, agencyName: ag.name };
        }
    }

    return { email: null, emailSource: null, phone, agencyName: null };
}

/**
 * Ingests hydrated candidates into the target RLS-protected workspace (`org_nodd_men`),
 * recording `DiscoveryBatch`, `CreatorIdentity`, `CreatorAdmissionEvent`, and provenance fields.
 */
export async function ingestBatchIntoWorkspace(params: {
    workspaceId?: string;
    channel: DiscoveryChannel;
    sourceList: string[];
    actorId?: string;
    actorRunId?: string | null;
    costUsd?: number;
    candidates: RawDiscoveredCandidate[];
    hydratedMap: Map<string, HydratedProfile>;
    incompleteHandles?: string[];
    minFollowers?: number;
    requireEmail?: boolean;
}): Promise<{
    batchId: string;
    admitted: number;
    rejected: number;
    rejectionReasons: Record<string, number>;
    withEmail: number;
}> {
    const workspaceId = params.workspaceId || NODD_MEN_WORKSPACE_ID;
    const minFollowers = params.minFollowers ?? 3000;
    const requireEmail = params.requireEmail ?? false;
    const batchId = `dbatch_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

    const rejectionReasons: Record<string, number> = {};
    const countReject = (reason: string) => {
        rejectionReasons[reason] = (rejectionReasons[reason] || 0) + 1;
    };

    // Pre-extract emails in parallel outside the DB transaction so transactions stay fast & lock-free
    const evaluated: Array<{
        cand: RawDiscoveredCandidate;
        prof?: HydratedProfile;
        admitted: boolean;
        rejectReason?: string;
        email?: string | null;
        emailSource?: EmailSource | null;
        phone?: string | null;
        agencyName?: string | null;
        indianConfidence?: number;
        category?: string;
        subGenres?: string[];
    }> = [];

    for (const cand of params.candidates) {
        const prof = params.hydratedMap.get(cand.platformHandle);
        if (!prof) {
            countReject("incomplete_hydration");
            evaluated.push({ cand, admitted: false, rejectReason: "incomplete_hydration" });
            continue;
        }
        if (prof.isPrivate) {
            countReject("private_account");
            evaluated.push({ cand, prof, admitted: false, rejectReason: "private_account" });
            continue;
        }
        if (prof.followersCount < minFollowers) {
            countReject("follower_gate");
            evaluated.push({ cand, prof, admitted: false, rejectReason: "follower_gate" });
            continue;
        }
        if (BRAND_OR_STORE_HANDLE_RE.test(cand.platformHandle)) {
            countReject("brand_or_store");
            evaluated.push({ cand, prof, admitted: false, rejectReason: "brand_or_store" });
            continue;
        }

        // Strict NODD MEN brand-fit gate (rejects off-niche, bridal/store/meme/clinic/astrology accounts)
        const fitCheck = evaluateNoddMenFit(prof, cand);
        if (!fitCheck.isFit) {
            countReject(fitCheck.reason);
            evaluated.push({ cand, prof, admitted: false, rejectReason: fitCheck.reason });
            continue;
        }

        // Fast pre-check for obvious foreign accounts BEFORE crawling external links
        const preIndiaCheck = evaluateStrictIndianResidency(prof, cand, null);
        if (["foreign_script", "foreign_phone", "foreign_location"].includes(preIndiaCheck.reason)) {
            countReject(`non_indian_${preIndiaCheck.reason}`);
            evaluated.push({ cand, prof, admitted: false, rejectReason: `non_indian_${preIndiaCheck.reason}` });
            continue;
        }

        const contacts = await runThreeStageEmailWaterfall(prof);

        // Final Strict Indian Residency Gate (now with email TLD signal included)
        const indiaCheck = evaluateStrictIndianResidency(prof, cand, contacts.email);
        if (!indiaCheck.isIndian) {
            countReject(`non_indian_${indiaCheck.reason}`);
            evaluated.push({ cand, prof, admitted: false, rejectReason: `non_indian_${indiaCheck.reason}` });
            continue;
        }

        if (requireEmail && !contacts.email) {
            countReject("no_email_found");
            evaluated.push({ cand, prof, admitted: false, rejectReason: "no_email_found" });
            continue;
        }

        evaluated.push({
            cand,
            prof,
            admitted: true,
            email: contacts.email,
            emailSource: contacts.emailSource,
            phone: contacts.phone,
            agencyName: contacts.agencyName,
            indianConfidence: indiaCheck.confidence,
            category: fitCheck.category,
            subGenres: fitCheck.subGenres,
        });
    }

    const admittedRows = evaluated.filter((e) => e.admitted && e.prof);
    const rejectedRows = evaluated.filter((e) => !e.admitted);

    await withTenantTransaction(workspaceId, async (tx) => {
        await tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "actorRunId",
                "costUsd", "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt", "completedAt"
             ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, 'COMPLETED', NOW(), NOW())`,
            [
                batchId,
                workspaceId,
                params.channel,
                JSON.stringify(params.sourceList),
                params.actorId || null,
                params.actorRunId || null,
                params.costUsd || 0,
                params.candidates.length,
                admittedRows.length,
                params.incompleteHandles?.length || 0,
            ]
        );

        for (const item of admittedRows) {
            const prof = item.prof!;
            const atHandle = `@${item.cand.platformHandle}`;
            const creatorId = `crt_${crypto.randomBytes(8).toString("hex")}`;
            const intakeToken = `tok_${crypto.randomBytes(10).toString("hex")}`;
            const category = item.category || inferCategoryFromText(`${prof.biography} ${prof.fullName} ${prof.businessCategoryName || ""}`, "Men's Grooming");
            const subGenres = item.subGenres || ["Men's Grooming", "Lifestyle"];
            const loc = inferCityFromText(`${prof.biography} ${prof.fullName}`);
            const insightsJson = JSON.stringify({
                indianConfidence: item.indianConfidence ?? 80,
                source: "nodd_pipeline_v2",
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
                    $22, 'SCRAPED_BASELINE', 40,
                    $23, $24, $25, $26,
                    $27::jsonb, 'NODD MEN Phase 2-3 Pipeline', NOW(), NOW()
                 )
                 ON CONFLICT ("workspaceId", "handle") DO UPDATE SET
                    "fullName" = COALESCE(NULLIF(EXCLUDED."fullName", ''), "Creator"."fullName"),
                    "avatarUrl" = COALESCE(NULLIF(EXCLUDED."avatarUrl", ''), "Creator"."avatarUrl"),
                    "primaryEmail" = COALESCE("Creator"."primaryEmail", EXCLUDED."primaryEmail"),
                    "emailSource" = COALESCE("Creator"."emailSource", EXCLUDED."emailSource"),
                    "whatsappNumber" = COALESCE("Creator"."whatsappNumber", EXCLUDED."whatsappNumber"),
                    "followersCount" = GREATEST(COALESCE("Creator"."followersCount", 0), EXCLUDED."followersCount"),
                    "publicBio" = COALESCE(NULLIF(EXCLUDED."publicBio", ''), "Creator"."publicBio"),
                    "category" = EXCLUDED."category",
                    "subGenres" = EXCLUDED."subGenres",
                    "brandAffinity" = COALESCE(EXCLUDED."brandAffinity", "Creator"."brandAffinity"),
                    "city" = COALESCE("Creator"."city", EXCLUDED."city"),
                    "discoveryChannel" = EXCLUDED."discoveryChannel",
                    "discoveryBatchId" = EXCLUDED."discoveryBatchId",
                    "instagramInsights" = EXCLUDED."instagramInsights",
                    "archivedAt" = NULL,
                    "updatedAt" = NOW()
                 RETURNING "id"`,
                [
                    creatorId,
                    workspaceId,
                    atHandle,
                    prof.fullName,
                    `https://www.instagram.com/${item.cand.platformHandle}/`,
                    prof.profilePictureUrl || null,
                    item.email || null,
                    item.phone || null,
                    prof.followersCount,
                    prof.followingCount,
                    prof.postsCount,
                    prof.biography,
                    category,
                    subGenres,
                    item.cand.sourceTag,
                    loc.city,
                    loc.state,
                    item.agencyName || null,
                    item.agencyName ? "agency" : "self",
                    prof.isVerified,
                    prof.sampleReelUrl || item.cand.sampleReelUrl || null,
                    intakeToken,
                    item.emailSource || null,
                    item.cand.discoveryChannel,
                    batchId,
                    item.cand.rawHandle,
                    insightsJson,
                ]
            );

            const resolvedCreatorId = upserted[0]?.id || creatorId;

            await tx(
                `INSERT INTO "CreatorIdentity" (
                    "id", "workspaceId", "creatorId", "canonicalKey", "platform",
                    "platformHandle", "rawHandle", "platformUserId", "confidence",
                    "discoveryChannel", "discoveryBatchId"
                 ) VALUES ($1, $2, $3, $4, 'instagram', $5, $6, $7, 1.000, $8, $9)
                 ON CONFLICT ("workspaceId", "platform", "platformHandle") DO NOTHING`,
                [
                    `cid_${crypto.randomBytes(7).toString("hex")}`,
                    workspaceId,
                    resolvedCreatorId,
                    item.cand.canonicalKey,
                    item.cand.platformHandle,
                    item.cand.rawHandle,
                    prof.platformUserId || null,
                    item.cand.discoveryChannel,
                    batchId,
                ]
            );

            await tx(
                `INSERT INTO "CreatorAdmissionEvent" (
                    "id", "workspaceId", "creatorId", "handle", "action", "reason", "actor", "metadata"
                 ) VALUES ($1, $2, $3, $4, 'ADMITTED', $5, 'nodd_pipeline', $6::jsonb)`,
                [
                    `cev_${crypto.randomBytes(7).toString("hex")}`,
                    workspaceId,
                    resolvedCreatorId,
                    atHandle,
                    item.email ? `admitted_with_${item.emailSource}` : "admitted_no_email",
                    JSON.stringify({
                        batchId,
                        channel: item.cand.discoveryChannel,
                        followers: prof.followersCount,
                        sourceTag: item.cand.sourceTag,
                    }),
                ]
            );
        }

        for (const rej of rejectedRows) {
            await tx(
                `INSERT INTO "CreatorAdmissionEvent" (
                    "id", "workspaceId", "creatorId", "handle", "action", "reason", "actor", "metadata"
                 ) VALUES ($1, $2, NULL, $3, 'REJECTED', $4, 'nodd_pipeline', $5::jsonb)`,
                [
                    `cev_${crypto.randomBytes(7).toString("hex")}`,
                    workspaceId,
                    `@${rej.cand.platformHandle}`,
                    rej.rejectReason || "rejected",
                    JSON.stringify({
                        batchId,
                        channel: rej.cand.discoveryChannel,
                        followers: rej.prof?.followersCount ?? 0,
                    }),
                ]
            );
        }
    });

    return {
        batchId,
        admitted: admittedRows.length,
        rejected: rejectedRows.length,
        rejectionReasons,
        withEmail: admittedRows.filter((r) => Boolean(r.email)).length,
    };
}
