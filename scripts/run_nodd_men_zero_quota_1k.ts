/**
 * NODD MEN Zero-Quota 1,000 Valid Non-Generic Email Creator Engine
 * ----------------------------------------------------------------
 * Uses zero-quota YouTube India public search (`gl=IN&hl=en`) to discover
 * videoIds & channelIds across 220+ Indian Men's Grooming, Skincare,
 * Menswear, GRWM, Beard/Hair, Fragrance, Fitness, Lifestyle & UGC queries,
 * then batches 50 at a time into `videos.list` (1 unit) + `channels.list` (1 unit)
 * to extract verified Indian creators (>=3K subs) with real, direct,
 * non-generic creator emails + Instagram handles.
 *
 * Runs until `org_nodd_men` reaches `TARGET_COUNT` (default 1,000).
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    buildCanonicalKey,
    evaluateNoddMenFit,
    evaluateStrictIndianResidency,
    extractEmailAndPhoneFromText,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";

const TARGET_COUNT = Number(process.argv.find((a) => a.startsWith("--target="))?.split("=")[1] || 1000);
const QUERY_OFFSET = Number(process.argv.find((a) => a.startsWith("--offset="))?.split("=")[1] || 0);
const YT_KEY = String(process.env.YOUTUBE_API_KEY || "").trim();

const FOREIGN_YT_COUNTRIES = new Set([
    "US", "GB", "CA", "AU", "PK", "BD", "AE", "SA", "ID", "MY", "PH", "SG",
    "DE", "FR", "ES", "IT", "BR", "MX", "JP", "KR", "NG", "ZA", "TR", "EG",
    "LK", "NP", "NL", "SE", "NO", "PL", "RU", "UA", "TH", "VN", "NZ", "IE",
]);

const IG_URL_RE = /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9_.]{3,30})(?:[/?#]|$)/i;
const BIO_LINK_RE =
    /(?:https?:\/\/)?(?:linktr\.ee|beacons\.ai|bio\.link|linkin\.bio|taplink\.cc|campsite\.bio|wishlink\.com|cosmofeed\.com)\/[A-Za-z0-9_.\-/]+/i;

function buildQueryMatrix(): string[] {
    const base = [
        // Men's Grooming & Hair/Beard
        "mens grooming routine india", "best beard oil india", "mens hair styling india", "beard grooming tips hindi",
        "best trimmer for men india", "hair care routine men india", "hair fall solution men hindi", "mens glow up india",
        "college boys grooming india", "grooming tips indian men", "hair wax review india", "beard growth oil india",
        "mens haircut style india", "best hair serum men india", "anti dandruff shampoo india review", "minoxidil india review",
        "beard shaping tips hindi", "shaving routine men india", "best body wash men india", "deodorant for men india",
        "underarm roll on india review", "lip balm for men india", "grooming mistakes men hindi", "handsome look tips hindi",
        "how to look attractive men hindi", "personality development men hindi", "mens hygiene routine india", "body grooming men india",
        "best hair dryer men india", "sea salt spray india review", "hair clay vs hair wax india", "curly hair routine men india",
        "wavy hair routine men india", "straight hair styling men india", "thin hair styling men india", "receding hairline tips hindi",
        // Men's Skincare
        "mens skincare routine india", "best face wash men india", "sunscreen for men india", "minimalist skincare review india",
        "derma co review hindi", "acne skincare routine men india", "oily skin routine men hindi", "dry skin routine men hindi",
        "de tan face pack men india", "vitamin c serum india review", "salicylic acid face wash india", "niacinamide serum india review",
        "retinol beginner india review", "cetaphil cleanser review india", "cerave india review", "dot and key sunscreen review",
        "foxtale skincare review india", "plum niacinamide review india", "deconstruct skincare review india", "hyphen skincare review india",
        "pilgrim skincare review india", "mcaffeine face wash review", "mamaearth face wash review", "garnier men face wash review",
        "nivea men skincare india", "dark circles solution hindi", "pigmentation removal hindi", "open pores treatment hindi",
        "blackheads removal men hindi", "glass skin routine hindi", "summer skincare men india", "winter skincare men india",
        "hostel skincare routine india", "budget skincare under 500 india", "affordable skincare india men", "dermatologist skincare india",
        "acne scars treatment hindi", "tan removal men hindi", "best moisturizer oily skin india", "best gel sunscreen india",
        // Menswear & Fashion
        "mens fashion india haul", "snitch haul india", "myntra mens haul", "mens grwm india", "indian menswear styling",
        "mens outfit ideas india", "zudio mens haul", "h&m mens haul india", "ajio mens haul", "streetwear india men",
        "old money outfit men india", "mens festive wear india", "wedding outfit men india", "budget mens fashion india",
        "college outfit ideas men india", "summer outfits men india", "winter outfits men india", "mens sneakers india",
        "mens watches under 5000 india", "mens watches under 2000 india", "zara mens haul india", "westside mens haul",
        "max fashion mens haul", "bewakoof haul india", "the souled store haul", "rare rabbit review india",
        "mens cargo pants india", "mens linen shirt india", "mens oversized t shirt india", "mens polo t shirt india",
        "mens formal outfit india", "office outfit ideas men india", "date outfit ideas men india", "gym outfit ideas men india",
        "mens denim jacket india", "mens chelsea boots india", "mens loafers india", "white sneakers under 2000 india",
        "mens sunglasses india", "mens accessories india", "silver rings men india", "mens backpack india",
        "mens wallet india", "capsule wardrobe men india", "tall men fashion india", "short men fashion tips hindi",
        "skinny guys fashion tips hindi", "chubby men fashion tips hindi", "dark skin men fashion india", "kurta styling men india",
        "ethnic wear men india", "diwali outfit men india", "holi outfit men india", "airport look men india",
        "thrift shopping india men", "sarojini nagar mens haul", "fashion street mumbai haul", "meesho mens haul",
        "amazon mens fashion haul", "flipkart mens fashion haul", "mens jeans review india", "chinos styling men india",
        // Fragrances & Perfumes
        "best perfumes for men india", "bella vita perfume review", "budget perfumes men india", "perfumes under 1000 india",
        "perfumes under 500 india", "wild stone perfume review", "beardo perfume review", "the man company perfume review",
        "skinn by titan review", "ajmal perfume review india", "lattafa perfume review india", "armaf perfume review india",
        "indian attar review", "summer perfumes men india", "winter perfumes men india", "office perfumes men india",
        "date night perfumes men india", "long lasting perfume men india", "clone perfumes india review", "fragrance collection india",
        // Fitness, Self-Care & Lifestyle
        "mens fitness routine india", "whey protein review india", "muscleblaze review hindi", "natural bodybuilding india",
        "mens lifestyle vlog india", "mens self improvement hindi", "amazon finds men india", "mens essentials india",
        "home workout men hindi", "fat loss transformation india", "muscle gain diet india", "indian gym vlog",
        "creatine review india", "pre workout review india", "calisthenics india vlog", "running vlog india",
        "morning routine indian guy", "night routine indian guy", "productivity routine india", "hostel essentials boys india",
        "travel essentials men india", "edc everyday carry india", "mens room makeover india", "desk setup india",
        // Indian Brands & UGC
        "nykaa man haul india", "man matters review india", "beardo review hindi", "ustraa review india",
        "the man company review", "bombay shaving company review", "urban gabru review", "spruce shave club review",
        "ugc creator india", "indian ugc portfolio", "skincare ugc india", "pr unboxing india skincare",
        "nykaa haul india", "tira beauty haul india", "purplle haul india", "indian skincare blogger",
        "grwm mumbai creator", "grwm delhi creator", "grwm bangalore creator", "grwm hyderabad creator",
        "mens lifestyle mumbai", "mens lifestyle delhi", "mens lifestyle bangalore", "mens lifestyle pune",
        "mens lifestyle kolkata", "mens lifestyle jaipur", "mens lifestyle chandigarh", "mens lifestyle ahmedabad",
        "mens fashion mumbai", "mens fashion delhi", "mens fashion bangalore", "mens fashion hyderabad",
        "mens grooming mumbai", "mens grooming delhi", "mens grooming bangalore", "mens grooming chennai",
        "skincare review hindi", "dermatologist recommended india", "indian mens haircare", "indian mens beard",
        "grooming hacks boys hindi", "style tips indian boys", "fashion hacks men hindi", "skincare hacks hindi",
        "best sunscreen oily skin india", "best face serum india", "best moisturizer men india", "best face scrub men india",
        "charcoal face wash india", "coffee face wash india", "tea tree face wash india", "glycolic acid india review",
        // Wave 2 — High-yield Indian grooming, skincare, menswear, fragrance & regional queries to cross 1,000
        "nivea men deodorant review india", "garnier men acno fight review", "pond's men face wash review", "loreal men expert india",
        "philips trimmer review india", "mi trimmer review india", "zlade ballistic trimmer review", "gillette guard vs mach 3 india",
        "shaving foam vs gel india", "aftershave lotion men india", "aloe vera gel men face hindi", "rose water for men face hindi",
        "multani mitti face pack men hindi", "ubtan face wash review india", "mamaearth ubtan review", "wow skin science face wash review",
        "biotique face wash review india", "himalaya neem face wash review", "clean and clear face wash review", "simple face wash review india",
        "neutrogena face wash review india", "bioderma cleanser review india", "cosrx snail mucin review india", "ordinary niacinamide india review",
        "aqualogica sunscreen review india", "dr sheths sunscreen review india", "reequil sunscreen review india", "uv doux sunscreen review india",
        "fixderma shadow sunscreen review", "wishcare sunscreen review india", "chemist at play body wash review", "plum body lovin review india",
        "be bodywise review india", "traya hair review india", "man matters minoxidil review", "bare anatomy shampoo review",
        "pilgrim hair growth serum review", "mamaearth onion oil review", "indulekha hair oil review", "scalpe pro shampoo review india",
        "ketoconazole shampoo india review", "rosemary oil hair growth india", "hair spa at home men hindi", "keratin treatment men india",
        "hair patch review india", "hair transplant vlog india", "beard transplant vlog india", "derma roller beard hindi",
        "mens skincare tamil", "mens grooming tamil", "mens fashion tamil", "mens skincare telugu",
        "mens grooming telugu", "mens fashion telugu", "mens skincare kannada", "mens grooming kannada",
        "mens skincare malayalam", "mens grooming malayalam", "mens skincare marathi", "mens grooming marathi",
        "mens skincare bengali", "mens fashion bengali", "mens skincare punjabi", "mens grooming gujarati",
        "myntra end of reason sale haul", "ajio sale mens haul", "amazon great indian festival mens haul", "flipkart big billion days mens haul",
        "nike sneakers review india", "puma sneakers review india", "adidas sneakers review india", "red tape sneakers review india",
        "campus shoes review india", "asian shoes review india", "comet sneakers review india", "gully labs sneakers review",
        "casio watch review india", "titan watch review india", "timex watch review india", "fastrack watch review india",
        "fossil watch review india", "seiko watch review india", "lenskart sunglasses review", "rayban sunglasses review india",
        "allen solly shirt review", "peter england shirt review", "louis philippe review india", "van heusen mens review",
        "jack and jones haul india", "us polo assn review india", "levis jeans review india", "wrangler jeans review india",
        "pepe jeans review india", "mufti shirt review india", "wrogn review india", "hrx gym wear review india",
        "decathlon gym haul india", "cult fit vlog india", "optimum nutrition whey review india", "as it is whey protein review",
        "avvatar whey protein review", "nakpro whey protein review", "mb biozyme review india", "fish oil review india",
        "multivitamin men india review", "ashwagandha review hindi", "shilajit review india", "biotin gummies review india",
        "fogg perfume review india", "denver perfume review india", "engage perfume review india", "park avenue perfume review",
        "set wet hair gel review", "gatsby hair wax review india", "ustraa hair wax review", "beardo hair wax review",
        "mens grooming kit under 500 india", "mens grooming kit under 1000 india", "diwali gift for men india", "self care routine indian men",
    ];
    return Array.from(new Set(base));
}

async function getCurrentValidCount(): Promise<number> {
    const rows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM "Creator"
             WHERE "workspaceId" = $1 AND "archivedAt" IS NULL AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    return rows[0]?.cnt || 0;
}

async function getExistingSets(): Promise<{ handles: Set<string>; emails: Set<string> }> {
    const rows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ handle: string; primaryEmail: string | null }>(
            `SELECT "handle", "primaryEmail" FROM "Creator" WHERE "workspaceId" = $1`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    const handles = new Set<string>();
    const emails = new Set<string>();
    for (const r of rows) {
        if (r.handle) handles.add(buildCanonicalKey(r.handle));
        if (r.primaryEmail) emails.add(sanitizeEmail(r.primaryEmail));
    }
    return { handles, emails };
}

async function fetchYoutubeSearchHtml(query: string): Promise<{ videoIds: string[]; channelIds: string[] }> {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&gl=IN&hl=en`;
    try {
        const res = await fetch(url, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Accept-Language": "en-IN,en;q=0.9",
            },
            signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) return { videoIds: [], channelIds: [] };
        const html = await res.text();
        const videoIds = Array.from(new Set([...html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)].map((m) => m[1])));
        const channelIds = Array.from(new Set([...html.matchAll(/"browseId":"(UC[A-Za-z0-9_-]{22})"/g)].map((m) => m[1])));
        return { videoIds, channelIds };
    } catch {
        return { videoIds: [], channelIds: [] };
    }
}

async function crawlLinkForEmail(url: string): Promise<string | null> {
    const full = url.startsWith("http") ? url : `https://${url}`;
    try {
        const res = await fetch(full, {
            headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36" },
            signal: AbortSignal.timeout(5000),
            redirect: "follow",
        });
        if (!res.ok) return null;
        const html = (await res.text()).slice(0, 160_000).replace(/\\u0040/g, "@").replace(/\\\//g, "/");
        return extractEmailAndPhoneFromText(html).email;
    } catch {
        return null;
    }
}

async function main() {
    if (!YT_KEY) throw new Error("YOUTUBE_API_KEY missing in .env");
    const queries = buildQueryMatrix().slice(QUERY_OFFSET);
    const startCount = await getCurrentValidCount();
    const existing = await getExistingSets();
    const seenChannelIds = new Set<string>();
    const seenVideoIds = new Set<string>();

    console.log(`=== NODD MEN Zero-Quota 1K Valid-Email Engine ===`);
    console.log(`Starting: ${startCount} / ${TARGET_COUNT} | Queries queued: ${queries.length}`);

    const batchId = `dbatch_yt0q_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt"
             ) VALUES ($1, $2, 'youtube_crosslink', $3::jsonb, 'youtube-zero-quota-html+api', 0, 0, 0, 0, 'RUNNING', NOW())`,
            [batchId, NODD_MEN_WORKSPACE_ID, JSON.stringify(queries.slice(0, 25))]
        )
    );

    let totalAdmitted = 0;
    let totalChannelsInspected = 0;
    let currentCount = startCount;

    // Process queries in waves of 4 (batches ~100-140 unique videos -> 2-3 API units total!)
    for (let i = 0; i < queries.length && currentCount < TARGET_COUNT; i += 4) {
        const waveQueries = queries.slice(i, i + 4);
        const waveVideoIds: string[] = [];
        const waveChannelIds: string[] = [];
        const vidSourceTag = new Map<string, string>();

        const htmlResults = await Promise.all(waveQueries.map((q) => fetchYoutubeSearchHtml(q).then((r) => ({ q, ...r }))));
        for (const hr of htmlResults) {
            for (const vid of hr.videoIds) {
                if (!seenVideoIds.has(vid)) {
                    seenVideoIds.add(vid);
                    waveVideoIds.push(vid);
                    vidSourceTag.set(vid, hr.q);
                }
            }
            for (const cid of hr.channelIds) {
                if (!seenChannelIds.has(cid)) {
                    waveChannelIds.push(cid);
                }
            }
        }

        // Fetch full video descriptions (1 quota unit per 50 videos) -> extracts BOTH channelIds AND emails/IG links!
        const vidDescByChannel = new Map<string, string>();
        const chSourceTag = new Map<string, string>();
        for (let vi = 0; vi < waveVideoIds.length; vi += 50) {
            const chunk = waveVideoIds.slice(vi, vi + 50);
            const vUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(chunk.join(","))}&key=${encodeURIComponent(YT_KEY)}`;
            const vRes = await fetch(vUrl, { signal: AbortSignal.timeout(15000) }).catch(() => null);
            if (!vRes || vRes.status === 403 || vRes.status === 429) {
                console.log(`[YT-0Q] videos.list quota/error HTTP ${vRes?.status}`);
                break;
            }
            if (!vRes.ok) continue;
            const vData: any = await vRes.json();
            for (const v of vData?.items || []) {
                const cid = v?.snippet?.channelId;
                const desc = String(v?.snippet?.description || "");
                if (!cid) continue;
                if (!seenChannelIds.has(cid)) waveChannelIds.push(cid);
                if (desc) vidDescByChannel.set(cid, ((vidDescByChannel.get(cid) || "") + "\n" + desc).slice(0, 3500));
                if (!chSourceTag.has(cid)) chSourceTag.set(cid, vidSourceTag.get(v.id) || waveQueries[0]);
            }
        }

        const uniqueNewChannels = Array.from(new Set(waveChannelIds)).filter((c) => !seenChannelIds.has(c));
        for (const c of uniqueNewChannels) seenChannelIds.add(c);
        if (uniqueNewChannels.length === 0) continue;

        const toInsert: any[] = [];
        for (let ci = 0; ci < uniqueNewChannels.length; ci += 50) {
            const chunk = uniqueNewChannels.slice(ci, ci + 50);
            const cUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(chunk.join(","))}&key=${encodeURIComponent(YT_KEY)}`;
            const cRes = await fetch(cUrl, { signal: AbortSignal.timeout(15000) }).catch(() => null);
            if (!cRes || cRes.status === 403 || cRes.status === 429) {
                console.log(`[YT-0Q] channels.list quota/error HTTP ${cRes?.status}`);
                break;
            }
            if (!cRes.ok) continue;
            const cData: any = await cRes.json();
            const channels: any[] = Array.isArray(cData?.items) ? cData.items : [];
            totalChannelsInspected += channels.length;

            for (const ch of channels) {
                if (currentCount + toInsert.length >= TARGET_COUNT) break;
                const snippet = ch?.snippet || {};
                const stats = ch?.statistics || {};
                const subs = Number(stats.subscriberCount || 0);
                if (subs < 3000) continue;

                const country = String(snippet.country || "").toUpperCase();
                if (country && FOREIGN_YT_COUNTRIES.has(country)) continue;

                const title = String(snippet.title || "").trim();
                const chDesc = String(snippet.description || "");
                const vidDesc = vidDescByChannel.get(ch.id) || "";
                const combinedBlob = `${title}\n${chDesc}\n${vidDesc}`;
                const sourceTag = chSourceTag.get(ch.id) || waveQueries[0];

                let hit = extractEmailAndPhoneFromText(chDesc);
                let email = hit.email;
                let phone = hit.phone;
                let emailSource: "youtube_about" | "external_link_crawl" = "youtube_about";

                if (!email) {
                    const vHit = extractEmailAndPhoneFromText(vidDesc);
                    email = vHit.email;
                    if (!phone) phone = vHit.phone;
                }
                if (!email) {
                    const linkMatch = combinedBlob.match(BIO_LINK_RE);
                    if (linkMatch) {
                        const crawled = await crawlLinkForEmail(linkMatch[0]);
                        if (crawled) {
                            email = crawled;
                            emailSource = "external_link_crawl";
                        }
                    }
                }

                if (!email || !isValidNonGenericCreatorEmail(email)) continue;
                const cleanEmail = sanitizeEmail(email);
                if (existing.emails.has(cleanEmail)) continue;

                const igMatch = combinedBlob.match(IG_URL_RE);
                const rawIg =
                    igMatch?.[1] && !["p", "reel", "reels", "explore", "stories", "tv"].includes(igMatch[1].toLowerCase())
                        ? normalizePlatformHandle(igMatch[1])
                        : null;
                // Strictly require a real linked Instagram handle (no YouTube-only creators)
                if (!rawIg || rawIg.length < 3) continue;
                const handleSlug = rawIg;

                const canon = buildCanonicalKey(handleSlug);
                if (existing.handles.has(canon)) continue;

                const profStub = {
                    platformHandle: handleSlug,
                    fullName: title,
                    biography: `${chDesc.slice(0, 450)} ${vidDesc.slice(0, 450)}`,
                    followersCount: subs,
                    followingCount: 0,
                    postsCount: Number(stats.videoCount || 0),
                    isPrivate: false,
                    isVerified: subs >= 100000,
                    recentCaptions: [vidDesc.slice(0, 500)],
                };
                const candStub = {
                    rawHandle: `@${handleSlug}`,
                    platformHandle: handleSlug,
                    canonicalKey: canon,
                    discoveryChannel: "youtube_crosslink" as const,
                    sourceTag,
                };

                const fit = evaluateNoddMenFit(profStub, candStub);
                if (!fit.isFit) continue;

                const ind = evaluateStrictIndianResidency(profStub, candStub, cleanEmail);
                const isExplicitIN = country === "IN";
                const isHardForeign = ["foreign_script", "foreign_email_tld", "foreign_phone", "foreign_location"].includes(ind.reason);
                if (isHardForeign) continue;
                if (!ind.isIndian && !isExplicitIN) continue;

                const loc = inferCityFromText(`${title} ${chDesc} ${vidDesc}`);
                existing.handles.add(canon);
                existing.emails.add(cleanEmail);

                toInsert.push({
                    handleSlug,
                    canon,
                    platform: rawIg ? "instagram" : "youtube",
                    profileUrl: rawIg ? `https://www.instagram.com/${rawIg}/` : `https://www.youtube.com/channel/${ch.id}`,
                    avatarUrl: snippet?.thumbnails?.high?.url || snippet?.thumbnails?.default?.url || null,
                    fullName: title,
                    email: cleanEmail,
                    emailSource,
                    phone,
                    subs,
                    postsCount: Number(stats.videoCount || 0),
                    bio: chDesc.slice(0, 450) || vidDesc.slice(0, 350),
                    category: fit.category,
                    subGenres: fit.subGenres,
                    city: loc.city,
                    state: loc.state,
                    indianConfidence: isExplicitIN ? Math.max(85, ind.confidence) : ind.confidence,
                    sourceTag,
                });
            }
        }

        if (toInsert.length > 0) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                for (const item of toInsert) {
                    const creatorId = `crt_${crypto.randomBytes(8).toString("hex")}`;
                    const intakeToken = `tok_${crypto.randomBytes(10).toString("hex")}`;
                    const atHandle = `@${item.handleSlug}`;
                    const insightsJson = JSON.stringify({
                        indianConfidence: item.indianConfidence,
                        source: "nodd_yt_0q_pipeline",
                        sourceTag: item.sourceTag,
                        youtubeSubscribers: item.subs,
                    });

                    const upserted = await tx<{ id: string }>(
                        `INSERT INTO "Creator" (
                            "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "avatarUrl",
                            "primaryEmail", "phone", "whatsappNumber",
                            "followersCount", "postsCount", "publicBio",
                            "category", "subGenres", "brandAffinity", "city", "state",
                            "isVerified", "indiaSignal",
                            "intakeToken", "intakeStatus", "intakeCompletionPct",
                            "emailSource", "discoveryChannel", "discoveryBatchId", "rawHandle",
                            "instagramInsights", "discoveryEngine", "createdAt", "updatedAt"
                         ) VALUES (
                            $1, $2, $3, $4, $5, $6, $7,
                            $8, $9, $9,
                            $10, $11, $12,
                            $13, $14::text[], $15, $16, $17,
                            $18, true,
                            $19, 'SCRAPED_BASELINE', 45,
                            $20, 'youtube_crosslink', $21, $22,
                            $23::jsonb, 'NODD MEN Zero-Quota Pipeline', NOW(), NOW()
                         )
                         ON CONFLICT ("workspaceId", "handle") DO NOTHING
                         RETURNING "id"`,
                        [
                            creatorId,
                            NODD_MEN_WORKSPACE_ID,
                            atHandle,
                            item.platform,
                            item.fullName,
                            item.profileUrl,
                            item.avatarUrl,
                            item.email,
                            item.phone,
                            item.subs,
                            item.postsCount,
                            item.bio,
                            item.category,
                            item.subGenres,
                            item.sourceTag,
                            item.city,
                            item.state,
                            item.subs >= 100000,
                            intakeToken,
                            item.emailSource,
                            batchId,
                            atHandle,
                            insightsJson,
                        ]
                    );

                    if (upserted[0]?.id) {
                        totalAdmitted++;
                        await tx(
                            `INSERT INTO "CreatorIdentity" (
                                "id", "workspaceId", "creatorId", "canonicalKey", "platform",
                                "platformHandle", "rawHandle", "confidence", "discoveryChannel", "discoveryBatchId"
                             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0.950, 'youtube_crosslink', $8)
                             ON CONFLICT ("workspaceId", "platform", "platformHandle") DO NOTHING`,
                            [
                                `cid_${crypto.randomBytes(7).toString("hex")}`,
                                NODD_MEN_WORKSPACE_ID,
                                upserted[0].id,
                                item.canon,
                                item.platform,
                                item.handleSlug,
                                atHandle,
                                batchId,
                            ]
                        );
                    }
                }
            });
        }

        currentCount = await getCurrentValidCount();
        console.log(
            `[YT-0Q] Wave ${Math.floor(i / 4) + 1}/${Math.ceil(queries.length / 4)} (${waveQueries[0]}...) -> +${toInsert.length} | org_nodd_men=${currentCount}/${TARGET_COUNT}`
        );
    }

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `UPDATE "DiscoveryBatch"
             SET "recordsIn" = $1, "recordsOut" = $2, "status" = 'COMPLETED', "completedAt" = NOW()
             WHERE "id" = $3`,
            [totalChannelsInspected, totalAdmitted, batchId]
        )
    );

    console.log("\n=== ZERO-QUOTA 1K ENGINE FINAL SUMMARY ===");
    console.log(
        JSON.stringify(
            {
                batchId,
                startCount,
                channelsInspected: totalChannelsInspected,
                newlyAdmitted: totalAdmitted,
                finalValidNonGenericEmailCount: currentCount,
                targetCount: TARGET_COUNT,
                remainingToTarget: Math.max(0, TARGET_COUNT - currentCount),
                costUsd: 0,
            },
            null,
            2
        )
    );
    process.exit(0);
}

main().catch((e) => {
    console.error("ZERO-QUOTA ENGINE FAILED:", e);
    process.exit(1);
});
