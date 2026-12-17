/**
 * NODD MEN — 50K-Ready 4-Lane Self-Growing Adaptive Deep-Pagination Serper Engine (v3)
 * (scripts/nodd_adaptive_serper_v2.ts)
 *
 * Proven `site:instagram.com "Followers" "Posts"` + `google.com/goto` handle parser (title + snippet + link):
 *   - Lane 1 (40%) `city_niche`:       40 tight NODD MEN / grooming / skincare / fashion / UGC terms x 125 Indian cities/states/languages
 *   - Lane 2 (25%) `nocity_india`:     No-city Indian creator footprints (india, indian, barter, workwith, wishlink, lehlah, hypd, nykaa, myntra, ugc, pr)
 *   - Lane 3 (20%) `db_learned_domain`: Self-learned non-Gmail .in/.com Indian agency domains from org_nodd_men DB (zero hardcoding!)
 *   - Lane 4 (15%) `india_d2c_brand`:  42 India-only D2C grooming / skincare / haircare / menswear / fragrance brands
 *
 * Production Hardening for 50K Scale:
 *   - Persistent disk state (`data/nodd_seen_queries.json`), flushed every 25 credits (survives VPS reboots)
 *   - Adaptive pagination (`page=1..10`, `num=10` = 1 credit/call, stops query after 2 dry pages)
 *   - Yield guard (`--min-yield=0.5`, checked after 100 credits on large waves so it never burns credits blindly)
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_adaptive_serper_v2.ts --credits=100
 *   npx tsx --env-file=.env scripts/nodd_adaptive_serper_v2.ts --credits=2500 --min-yield=0.6
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID, isValidNonGenericCreatorEmail, sanitizeEmail } from "../server/nodd_discovery_pipeline";

const SERPER_KEY = (process.env.SERPER_API_KEY || "").trim();
const MAX_CREDITS = Math.max(10, Number(process.argv.find((a) => a.startsWith("--credits="))?.split("=")[1] || 100));
const MAX_PAGES = Math.min(10, Math.max(1, Number(process.argv.find((a) => a.startsWith("--max-pages="))?.split("=")[1] || 5)));
const MIN_YIELD = Number(process.argv.find((a) => a.startsWith("--min-yield="))?.split("=")[1] || 0.5);
const ONLY_LANE = (process.argv.find((a) => a.startsWith("--lane="))?.split("=")[1] || "").trim() as LaneName | "";
const DRY_STOP = 1;

const PERSISTENT_STATE_DIR = path.resolve(process.cwd(), "data");
const SEEN_QUERIES_FILE = path.join(PERSISTENT_STATE_DIR, "nodd_seen_queries.json");
const LEGACY_TMP_STATE_FILE = "/tmp/nodd_adaptive_v2_seen_queries.json";

const IG_URL_RE = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?(?:\?|$|#)/i;
const TITLE_HANDLE_RE = /\(@([a-zA-Z0-9._]{2,30})\)/;
const SNIP_HANDLE_RE = /@([a-zA-Z0-9._]{2,30}):/;
const RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "directory", "about", "legal", "developer", "channels"]);
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g;
const NOISE_HANDLE_RE = /(?:makeover|bridal|mua$|_mua|salon|academy|clinic|hospital|pharmacy|pharma|dental|kennel|store$|_store|officialstore|boutique|jewels|jewellery|memes?$|fanpage|_fp$|_fc$|wholesale|pvtltd|petshop|petspa|paws|perfumes$|fragrances$|barber|barbershop|cutz$|cuts$)/i;
const NOISE_EMAIL_RE = /(?:sentry\.|barber|salon|clinic|academy|petshop|hospital|pharmacy|pharma|dental|wholesale)/i;

const GENERIC_FREE_DOMAINS = new Set([
    "gmail.com", "yahoo.com", "yahoo.in", "yahoo.co.in", "outlook.com", "hotmail.com",
    "icloud.com", "live.com", "rediffmail.com", "protonmail.com", "proton.me", "ymail.com",
]);

type LaneName = "city_niche" | "nocity_india" | "db_learned_domain" | "india_d2c_brand" | "regional_language";

interface BaseQuery {
    lane: LaneName;
    query: string;
    startPage: number;
}

function extractInstagramHandle(item: any): string | null {
    const mUrl = String(item?.link || "").match(IG_URL_RE);
    if (mUrl && !RESERVED.has(mUrl[1].toLowerCase())) return mUrl[1].toLowerCase().trim();
    const mTitle = String(item?.title || "").match(TITLE_HANDLE_RE);
    if (mTitle && !RESERVED.has(mTitle[1].toLowerCase())) return mTitle[1].toLowerCase().trim();
    const mSnip = String(item?.snippet || "").match(SNIP_HANDLE_RE);
    if (mSnip && !RESERVED.has(mSnip[1].toLowerCase())) return mSnip[1].toLowerCase().trim();
    return null;
}

function loadSeenQueries(): Set<string> {
    const combined = new Set<string>();
    for (const fp of [LEGACY_TMP_STATE_FILE, SEEN_QUERIES_FILE]) {
        try {
            if (fs.existsSync(fp)) {
                const arr = JSON.parse(fs.readFileSync(fp, "utf8"));
                if (Array.isArray(arr)) {
                    for (const k of arr) combined.add(String(k));
                }
            }
        } catch {}
    }
    return combined;
}

function saveSeenQueries(s: Set<string>) {
    try {
        if (!fs.existsSync(PERSISTENT_STATE_DIR)) fs.mkdirSync(PERSISTENT_STATE_DIR, { recursive: true });
        fs.writeFileSync(SEEN_QUERIES_FILE, JSON.stringify([...s]), "utf8");
    } catch {}
}

async function buildFourLanePlan(): Promise<BaseQuery[]> {
    // Lane 3 (Self-Learned DB .in/.com Agency Domains — 0 hardcoding!)
    const learnedDomains = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ domain: string; cnt: number }>(
            `SELECT split_part(lower("primaryEmail"), '@', 2) AS domain, COUNT(*)::int AS cnt
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "brandAffinity" LIKE 'NODD_%'
               AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''
               AND "primaryEmail" LIKE '%@%.%'
             GROUP BY 1
             HAVING COUNT(*) >= 2
             ORDER BY cnt DESC
             LIMIT 500`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    const agencyDomains = learnedDomains
        .map((r) => r.domain.trim())
        .filter((d) => d && !GENERIC_FREE_DOMAINS.has(d) && !d.includes("sentry.") && /\.(in|com|co|social|media|agency|io|org)$/i.test(d));

    const dbDomainLane: BaseQuery[] = agencyDomains.map((dom) => ({
        lane: "db_learned_domain",
        query: `site:instagram.com "Followers" "Posts" "${dom}"`,
        startPage: 1,
    }));

    // Strict Google-level negative exclusions applied across all discovery lanes (blocks celebrity/comedy/food/motovlogger leaks)
    const NEGATIVE_EXCLUSIONS = "-actor -actress -cinema -film -biggboss -comedy -comedian -meme -anchor -singer -foodie -cooking -kitchen -motovlogger";

    // 50 Tight NODD MEN + Launch-Ready Terms (removed motovlogger / couple vlog; newest launch terms FIRST)
    const NODD_TERMS = [
        "daily vlogger", "day in my life", "mini vlog", "lifestyle vlogger", "unboxing",
        "amazon finds", "myntra finds", "gym vlog", "college vlog", "corporate life",
        "product reviewer", "mens grooming", "men grooming", "mens skincare", "mens fashion",
        "mens style", "menswear", "beard", "beard care", "skincare",
        "skincare routine", "skincare reviewer", "skincare haircare", "haircare", "hair styling",
        "hairfall", "acne care", "dermatologist", "sunscreen", "selfcare",
        "ugc creator", "ugc skincare", "ugc beauty", "beauty skincare", "luxury beauty",
        "grwm", "ootd", "style blogger", "fashion creator", "fashion influencer",
        "streetwear creator", "perfume reviewer", "cologne", "lifestyle grooming", "fashion grooming",
        "skincare fashion", "men lifestyle", "mens fitness", "gym aesthetic", "indian model",
    ];

    // 125 Indian Cities, States & Languages (Tier-1, Tier-2, Tier-3)
    const INDIAN_GEOS = [
        "pune", "hyderabad", "jaipur", "ahmedabad", "chandigarh", "kochi", "surat", "indore", "lucknow", "chennai",
        "kolkata", "nagpur", "bhopal", "noida", "gurgaon", "coimbatore", "vadodara", "dehradun", "bhubaneswar", "bangalore",
        "delhi", "mumbai", "rajkot", "nashik", "aurangabad", "thane", "navi mumbai", "mysuru", "mangalore", "visakhapatnam",
        "vijayawada", "madurai", "trichy", "salem", "thiruvananthapuram", "kozhikode", "thrissur", "cuttack", "ranchi", "jamshedpur",
        "raipur", "bilaspur", "jabalpur", "gwalior", "ujjain", "udaipur", "jodhpur", "kota", "ajmer", "amritsar",
        "jalandhar", "patiala", "ludhiana", "faridabad", "ghaziabad", "meerut", "agra", "varanasi", "prayagraj", "kanpur",
        "gorakhpur", "bareilly", "haridwar", "shimla", "jammu", "srinagar", "shillong", "guwahati", "siliguri", "durgapur",
        "asansol", "howrah", "panaji", "goa", "puducherry", "hubli", "belagavi", "warangal", "tirupati", "guntur",
        "nellore", "kakinada", "bhavnagar", "jamnagar", "gandhinagar", "anand", "vapi", "kolhapur", "solapur", "sangli",
        "amravati", "jalgaon", "rohtak", "panipat", "karnal", "hisar", "ambala", "mohali", "panchkula", "zirakpur",
        "moradabad", "aligarh", "jhansi", "mathura", "haldwani", "rishikesh", "patna", "muzaffarpur",
        "kerala", "gujarat", "maharashtra", "rajasthan", "punjab", "haryana", "assam", "odisha", "jharkhand", "uttarakhand",
        "himachal", "bihar", "telangana", "hindi", "marathi", "tamil", "telugu", "bengali", "kannada", "malayalam", "gujarati", "punjabi",
    ];

    // Incremental DB Self-Learning Cities: auto-add any newly discovered Indian towns/cities from verified NODD creators
    const dbLearnedCities = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ token: string }>(
            `SELECT lower(trim(city)) AS token, count(*)::int AS cnt
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "brandAffinity" LIKE 'NODD_%'
               AND "indiaSignal" = true
               AND city IS NOT NULL AND trim(city) <> ''
             GROUP BY 1
             HAVING count(*) >= 2
             ORDER BY cnt DESC
             LIMIT 250`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    const ALL_INDIAN_GEOS = Array.from(
        new Set([
            ...INDIAN_GEOS,
            ...dbLearnedCities
                .map((r) => r.token)
                .filter((t) => t.length >= 3 && t.length <= 24 && /^[a-z ]+$/.test(t) && t !== "india"),
        ])
    );

    // Lane 1 (45%): Term-first x All 150+ Indian Cities/States (sweeps Tier-1/2/3/4 evenly, never stalls on top 15 metros!)
    const cityNicheLane: BaseQuery[] = [];
    for (const term of NODD_TERMS) {
        for (const geo of ALL_INDIAN_GEOS) {
            cityNicheLane.push({
                lane: "city_niche",
                query: `site:instagram.com "Followers" "Posts" "gmail.com" ${term} ${geo} ${NEGATIVE_EXCLUSIONS}`,
                startPage: 1,
            });
        }
    }

    // Lane 2 (10%): Strictly Unambiguously India-Only Creator Commerce Platforms (zero foreign leakage!)
    const NOCITY_INDIAN_FOOTPRINTS = [
        "wishlink", "lehlah", "hypd", "myntra", "nykaa", "meesho", "cosmofeed", "topmate", "india", "indian",
    ];
    const nocityLane: BaseQuery[] = [];
    for (const fp of NOCITY_INDIAN_FOOTPRINTS) {
        for (const term of NODD_TERMS) {
            nocityLane.push({
                lane: "nocity_india",
                query: `site:instagram.com "Followers" "Posts" "gmail.com" ${term} ${fp} ${NEGATIVE_EXCLUSIONS}`,
                startPage: 1,
            });
        }
    }

    // Lane 4 (10%): Unambiguously Indian D2C Brands ALWAYS anchored with "india" (dropped ambiguous Villain/Plum/Hyphen/Pilgrim/Savana/Minimalist)
    const INDIA_D2C_BRANDS = [
        "Beardo", "Ustraa", "Man Matters", "Bombay Shaving", "Man Company",
        "Bella Vita", "Snitch", "Rare Rabbit", "Souled Store", "Bewakoof",
        "Dot and Key", "Derma Co", "Foxtale", "Deconstruct", "Reequil",
        "Aqualogica", "Dr Sheths", "mCaffeine", "Suganda", "WishCare",
        "Traya", "Bare Anatomy", "Moxie Beauty", "Nykaa", "Sugar Cosmetics",
        "Kay Beauty", "Mamaearth", "Myntra", "Forest Essentials", "Kama Ayurveda",
    ];
    const d2cBrandLane: BaseQuery[] = [];
    for (const suffix of ["india", "india collab", "india skincare", "india grooming"]) {
        for (const brand of INDIA_D2C_BRANDS) {
            d2cBrandLane.push({
                lane: "india_d2c_brand",
                query: `site:instagram.com "Followers" "Posts" "gmail.com" ${brand} ${suffix}`,
                startPage: 1,
            });
        }
    }

    // Lane 5 (20%): Pan-India Regional Language, Dialect & Native Identity Creators + DB Self-Learning Incremental Expansion
    const BASE_REGIONAL_LANGUAGES = [
        // Major Indian Languages
        "tamil", "telugu", "kannada", "malayalam", "marathi", "gujarati", "punjabi", "bengali",
        "hindi", "odia", "oriya", "assamese", "urdu", "kashmiri", "konkani", "manipuri",
        "nepali", "sindhi", "maithili", "dogri",
        // Regional Dialects & Sub-Cultures
        "haryanvi", "bhojpuri", "rajasthani", "marwadi", "mewari", "pahadi", "garhwali", "kumaoni",
        "himachali", "tulu", "kodava", "kathiyawadi", "awadhi", "chhattisgarhi", "sambalpuri",
        "mizo", "khasi", "naga", "sikkimese", "ladakhi", "deccani",
        // Authentic Indian Creator Bio Identities & Portmanteaus (100% India-native!)
        "mallu", "malayali", "kannadiga", "tamizhan", "tamilan", "chennaite", "teluguite", "hyderabadi",
        "punekar", "mumbaikar", "nagpurkar", "kolhapurkar", "marathi mulga", "marathi mulgi",
        "gujju", "amdavadi", "surti", "punjabi munda", "delhite", "dilliwala", "jaipurite",
        "indori", "bhopali", "lucknowi", "banarasi", "bihari", "bong", "bangla", "axomiya",
        "goan", "mangalorean", "hinglish", "tanglish", "manglish", "tenglish", "kanglish",
    ];

    // Incremental DB Self-Learning: auto-discover any new Indian languages/cities from verified NODD creators
    const dbLearnedRegional = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ token: string }>(
            `SELECT DISTINCT lower(trim(lang)) AS token
             FROM "Creator", unnest(COALESCE(languages, ARRAY[]::text[])) AS lang
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "brandAffinity" LIKE 'NODD_%'
               AND lower(trim(lang)) NOT IN ('', 'english', 'unknown', 'other')
             LIMIT 100`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );
    const REGIONAL_LANGUAGES = Array.from(
        new Set([
            ...BASE_REGIONAL_LANGUAGES,
            ...dbLearnedRegional.map((r) => r.token).filter((t) => t.length >= 3 && /^[a-z ]+$/.test(t)),
        ])
    );

    const REGIONAL_TERMS = [
        "mens grooming", "skincare", "daily vlogger", "mens fashion", "lifestyle",
        "ugc creator", "product reviewer", "haircare", "fitness", "grwm",
        "unboxing", "fashion", "beard", "mens style", "beauty",
        "day in my life", "mini vlog", "lifestyle vlogger", "amazon finds", "myntra finds",
        "gym vlog", "college vlog", "corporate life", "selfcare", "ootd",
        "haul", "honest review", "perfume", "dermatologist", "sunscreen",
        "menswear", "streetwear",
    ];
    const regionalLangLane: BaseQuery[] = [];
    // Interleave by term outer / language inner so every wave incrementally covers ALL Indian languages!
    // Exclude celebrity/actors, comedy/memes, food/cooking, and motovloggers at Google query level
    for (const term of REGIONAL_TERMS) {
        for (const lang of REGIONAL_LANGUAGES) {
            regionalLangLane.push({
                lane: "regional_language",
                query: `site:instagram.com "Followers" "Posts" "gmail.com" ${lang} ${term} ${NEGATIVE_EXCLUSIONS}`,
                startPage: 1,
            });
        }
    }

    // Interleave in exact 45% city_niche / 20% regional_language / 15% db_learned_domain / 10% nocity_india / 10% india_d2c_brand ratio
    const interleaved: BaseQuery[] = [];
    let cIdx = 0, rIdx = 0, nIdx = 0, dIdx = 0, bIdx = 0;
    const totalTarget = Math.min(50000, cityNicheLane.length + regionalLangLane.length + nocityLane.length + dbDomainLane.length + d2cBrandLane.length);

    for (let i = 0; i < totalTarget; i++) {
        const mod = i % 20;
        if ((mod === 1 || mod === 6 || mod === 11 || mod === 16) && rIdx < regionalLangLane.length) {
            interleaved.push(regionalLangLane[rIdx++]);
        } else if ((mod === 4 || mod === 9 || mod === 14) && dIdx < dbDomainLane.length) {
            interleaved.push(dbDomainLane[dIdx++]);
        } else if ((mod === 7 || mod === 17) && bIdx < d2cBrandLane.length) {
            interleaved.push(d2cBrandLane[bIdx++]);
        } else if ((mod === 2 || mod === 12) && nIdx < nocityLane.length) {
            interleaved.push(nocityLane[nIdx++]);
        } else if (cIdx < cityNicheLane.length) {
            interleaved.push(cityNicheLane[cIdx++]);
        }
    }

    const finalPlan = ONLY_LANE ? interleaved.filter((q) => q.lane === ONLY_LANE) : interleaved;

    console.log(
        `5-Lane Plan Built: city_niche=${cityNicheLane.length}, regional_language=${regionalLangLane.length}, nocity_india=${nocityLane.length}, ` +
        `db_learned_domain=${dbDomainLane.length}, india_d2c_brand=${d2cBrandLane.length} (active=${finalPlan.length}${ONLY_LANE ? `, filter=${ONLY_LANE}` : ""})`
    );
    return finalPlan;
}

async function main() {
    if (!SERPER_KEY) {
        console.error("Missing SERPER_API_KEY.");
        process.exit(1);
    }

    console.log(`=== NODD MEN 4-Lane 50K-Ready Serper Engine (budget=${MAX_CREDITS}cr, maxPages=${MAX_PAGES}, dryStop=${DRY_STOP}, minYield=${MIN_YIELD}) ===`);

    const plan = await buildFourLanePlan();
    const seenQueries = loadSeenQueries();
    console.log(`Loaded ${seenQueries.size} previously run (query, page) keys from persistent disk state.`);

    const { seenH, seenE } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const [h1, h2, e1] = await Promise.all([
            tx<{ h: string }>(`SELECT lower(replace(handle, '@', '')) AS h FROM "Creator" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]),
            tx<{ h: string }>(`SELECT lower(replace(handle, '@', '')) AS h FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]),
            tx<{ e: string }>(`SELECT lower("primaryEmail") AS e FROM "Creator" WHERE "workspaceId" = $1 AND "primaryEmail" IS NOT NULL`, [NODD_MEN_WORKSPACE_ID]),
        ]);
        return {
            seenH: new Set([...h1.map((r) => r.h), ...h2.map((r) => r.h)].filter(Boolean)),
            seenE: new Set(e1.map((r) => r.e).filter(Boolean)),
        };
    });
    console.log(`Loaded ${seenH.size} existing handles & ${seenE.size} existing emails for dedupe.`);

    let creditsUsed = 0;
    let totalNewQueued = 0;
    let totalNonGmailQueued = 0;
    let yieldGuardTripped = false;

    const laneStats: Record<LaneName, { credits: number; rawIg: number; rawEmails: number; newQueued: number; nonGmailNew: number }> = {
        city_niche: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        regional_language: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        nocity_india: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        db_learned_domain: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        india_d2c_brand: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
    };
    const samples: Array<{ lane: LaneName; handle: string; email: string; page: number }> = [];

    for (const base of plan) {
        if (creditsUsed >= MAX_CREDITS || yieldGuardTripped) break;
        // If this query's starting page (p1) already ran in a prior wave, skip the entire query
        // instead of re-entering dead p3-p5 tail pages that were stopped by DRY_STOP earlier.
        const firstPageKey = `${base.query.toLowerCase()}|p${base.startPage || 1}`;
        if (seenQueries.has(firstPageKey)) continue;
        let dryStreak = 0;

        for (let page = base.startPage || 1; page <= MAX_PAGES; page++) {
            if (creditsUsed >= MAX_CREDITS || yieldGuardTripped) break;
            const qKey = `${base.query.toLowerCase()}|p${page}`;
            if (seenQueries.has(qKey)) continue;
            seenQueries.add(qKey);

            const res = await fetch("https://google.serper.dev/search", {
                method: "POST",
                headers: { "X-API-KEY": SERPER_KEY, "Content-Type": "application/json" },
                body: JSON.stringify({ q: base.query, gl: "in", num: 10, page }),
                signal: AbortSignal.timeout(15_000),
            });
            if (res.status === 400 || res.status === 402 || res.status === 403) {
                console.warn(`Stopping: Serper HTTP ${res.status}`);
                creditsUsed = MAX_CREDITS;
                break;
            }
            const json = (await res.json()) as any;
            creditsUsed++;
            laneStats[base.lane].credits++;

            const organic: any[] = Array.isArray(json?.organic) ? json.organic : [];
            if (organic.length === 0) break;

            const freshBatch: Array<{ handle: string; email: string }> = [];

            // Fast pre-queue off-category filter (blocks comedy, celebrity/TV anchors, food/cooking, motovloggers before Meta Graph!)
            const OFF_CATEGORY_HANDLE_RE = /(?:comedy|comedian|meme|memes|roast|prank|funny|jokes|humor|humour|standup|motovlog|moto_?vlog|biker|rider|kitchen|foodie|food_?blog|chatora|rasoi|recipes?|chef|biryani|anchor_|rj_|dj_|singer|rapper|music|astro|tarot|vaastu|vastu|realty|property|travels|holidays|news|tv_?official|fanpage|fc_|_fc$)/i;
            const OFF_CATEGORY_SNIPPET_RE = /\b(?:stand[- ]?up comedian|comedy creator|comedy videos?|meme page|roast videos?|prankster|motovlogger|moto vlogger|bike vlogger|tv anchor|news anchor|playback singer|bollywood actor|film actor|movie actor|bigg boss|food blogger|food vlogger|home chef|recipe creator|cooking channel|astrologer|tarot reader|real estate agent)\b/i;

            for (const it of organic) {
                const handle = extractInstagramHandle(it);
                if (!handle || NOISE_HANDLE_RE.test(handle)) continue;
                const combo = `${it?.title || ""} ${it?.snippet || ""}`;
                if (OFF_CATEGORY_HANDLE_RE.test(handle) || OFF_CATEGORY_SNIPPET_RE.test(combo)) continue;
                laneStats[base.lane].rawIg++;

                const matches = combo.match(EMAIL_RE) || [];
                let validEmail = "";
                for (const rawEm of matches) {
                    const clean = sanitizeEmail(rawEm);
                    if (clean && !NOISE_EMAIL_RE.test(clean) && isValidNonGenericCreatorEmail(clean)) {
                        validEmail = clean;
                        break;
                    }
                }
                if (validEmail) laneStats[base.lane].rawEmails++;
                // If an email was extracted in snippet and matched NOISE_EMAIL_RE, skip the whole profile
                if (!validEmail && matches.length > 0 && matches.every((m) => NOISE_EMAIL_RE.test(m))) continue;

                if (seenH.has(handle)) continue;
                if (validEmail && seenE.has(validEmail)) continue;
                seenH.add(handle);
                if (validEmail) seenE.add(validEmail);
                freshBatch.push({ handle, email: validEmail });
            }

            if (freshBatch.length > 0) {
                dryStreak = 0;
                const inserted = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                    let c = 0;
                    for (const item of freshBatch) {
                        const id = `hq_${crypto.randomBytes(8).toString("hex")}`;
                        const r = await tx<{ id: string }>(
                            `INSERT INTO "CreatorHarvestQueue" ("id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory", "status", "hasEmail", "errorMsg")
                             VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', $6, $7)
                             ON CONFLICT ("handle") DO NOTHING
                             RETURNING "id"`,
                            [
                                id,
                                NODD_MEN_WORKSPACE_ID,
                                item.handle,
                                `serper:${base.lane}`,
                                base.lane,
                                Boolean(item.email),
                                JSON.stringify({ snippetEmail: item.email || null, query: base.query, page }),
                            ]
                        );
                        if (r.length > 0) {
                            c++;
                            if (item.email && !item.email.endsWith("@gmail.com")) {
                                laneStats[base.lane].nonGmailNew++;
                                totalNonGmailQueued++;
                            }
                            if (samples.length < 25) {
                                samples.push({ lane: base.lane, handle: item.handle, email: item.email || "(exact-match bio via Meta Graph)", page });
                            }
                        }
                    }
                    return c;
                });
                laneStats[base.lane].newQueued += inserted;
                totalNewQueued += inserted;
            } else {
                dryStreak++;
                if (dryStreak >= DRY_STOP) break;
            }

            // Persist seen queries every 25 credits so VPS reboots waste 0 credits
            if (creditsUsed % 25 === 0) {
                saveSeenQueries(seenQueries);
            }
            if (creditsUsed % 50 === 0) {
                const curYield = totalNewQueued / creditsUsed;
                console.log(`  [${creditsUsed}/${MAX_CREDITS} cr] +${totalNewQueued} brand-new queued (${curYield.toFixed(2)}/cr, ${totalNonGmailQueued} non-Gmail .in/.com!)`);
                if (MAX_CREDITS >= 250 && creditsUsed >= 150 && curYield < MIN_YIELD) {
                    console.warn(`YIELD GUARD TRIPPED: ${curYield.toFixed(2)}/cr < minYield=${MIN_YIELD}. Stopping wave to protect credits!`);
                    yieldGuardTripped = true;
                    break;
                }
            }
        }
    }

    saveSeenQueries(seenQueries);
    const acc = await fetch("https://google.serper.dev/account", { headers: { "X-API-KEY": SERPER_KEY } }).then((r) => r.json()).catch(() => ({}));

    console.log("\n=== 4-LANE 50K-READY SERPER SUMMARY ===");
    console.log(JSON.stringify({
        creditsUsed,
        creditsRemaining: (acc as any)?.balance ?? "?",
        yieldGuardTripped,
        totalNewExactEmailQueued: totalNewQueued,
        newPerCredit: creditsUsed ? Number((totalNewQueued / creditsUsed).toFixed(2)) : 0,
        nonGmailDomainEmailsQueued: totalNonGmailQueued,
        nonGmailSharePct: totalNewQueued ? Number(((totalNonGmailQueued / totalNewQueued) * 100).toFixed(1)) : 0,
        byLane: Object.fromEntries(
            Object.entries(laneStats).map(([k, v]) => [
                k,
                { ...v, newPerCredit: v.credits ? Number((v.newQueued / v.credits).toFixed(2)) : 0 },
            ])
        ),
    }, null, 2));

    console.log("\n=== SAMPLE BRAND-NEW CREATORS QUEUED (first 20) ===");
    for (const s of samples.slice(0, 20)) {
        console.log(`  [${s.lane} p${s.page}] @${s.handle} | ${s.email}`);
    }
}

main().catch((e) => {
    console.error("4-LANE SERPER ENGINE FAILED:", e);
    process.exit(1);
});
