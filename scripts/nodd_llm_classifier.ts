/**
 * NODD MEN — Stage 3 Batched Micro-LLM Creator Classifier & Auditor
 * (scripts/nodd_llm_classifier.ts)
 *
 * Classifies active `org_nodd_men` creators in batches of 50 via `gpt-4o-mini` (~$0.06–$0.08 / 1K):
 *   - Writes directly into existing `"Creator"` columns (zero schema migrations):
 *       category, subGenres, brandAffinity (NODD_A_CORE_MEN / NODD_B_SKINCARE_UGC / NODD_C_FEMALE_GIFTING / OFF_NICHE),
 *       languages, city, state, indiaSignal, managementType, agencyName, whatsappNumber, contentDescription
 *   - Persists full structured audit JSON into `instagramInsights.llmAudit` for future AI/SQL filtering
 *   - Soft-archives (`archivedAt = NOW()`) non-creators (`BRAND_STORE`, `THEME_PAGE`, `CLINIC_SALON_AGENCY`,
 *     `PERSONAL_CONSUMER`) and confirmed `is_indian = NO` accounts (100% reversible).
 *   - Fully resumable: only selects rows where `instagramInsights->'llmAudit' IS NULL`.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_llm_classifier.ts --limit=1000 --concurrency=8
 *   npx tsx --env-file=.env scripts/nodd_llm_classifier.ts --limit=15000 --concurrency=8
 *   npx tsx --env-file=.env scripts/nodd_llm_classifier.ts --limit=1000 --dry-run
 */

import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID } from "../server/nodd_discovery_pipeline";

const OPENAI_KEY = (process.env.OPENAI_API_KEY || "").trim();
const MODEL = (process.argv.find((a) => a.startsWith("--model="))?.split("=")[1] || "gpt-4o-mini").trim();
const LIMIT = Math.max(1, Number(process.argv.find((a) => a.startsWith("--limit="))?.split("=")[1] || 1000));
const BATCH_SIZE = Math.min(30, Math.max(10, Number(process.argv.find((a) => a.startsWith("--batch-size="))?.split("=")[1] || 25)));
const CONCURRENCY = Math.min(12, Math.max(1, Number(process.argv.find((a) => a.startsWith("--concurrency="))?.split("=")[1] || 8)));
const DRY_RUN = process.argv.includes("--dry-run");
const EMAIL_ONLY = process.argv.includes("--email-only");
const NO_EMAIL_ONLY = process.argv.includes("--no-email-only");
const RECLASSIFY_OFF_NICHE = process.argv.includes("--reclassify-off-niche");
const RANDOM_SAMPLE = process.argv.includes("--random");

const AUDIT_VERSION = "v2";

const VALID_TIERS = [
    "NODD_A_CORE_MEN",
    "NODD_B_SKINCARE_UGC",
    "NODD_D_DAILY_VLOG_LIFESTYLE",
    "NODD_E_FITNESS_OUTDOOR",
    "NODD_F_PRODUCT_REVIEWERS",
    "NODD_C_FEMALE_GIFTING",
    "OFF_NICHE",
] as const;

type NoddFitTier = (typeof VALID_TIERS)[number];

const SYSTEM_PROMPT = `You are a senior Indian influencer marketing auditor for NODD MEN (an Indian men's grooming, skincare, haircare, fragrance & lifestyle D2C brand).
Classify every Instagram profile in the input JSON array strictly into:
{
  "results": [
    {
      "handle": string,
      "entity_type": "HUMAN_CREATOR" | "THEME_PAGE" | "BRAND_STORE" | "CLINIC_SALON_AGENCY" | "PERSONAL_CONSUMER",
      "is_indian": "YES" | "NO" | "UNCERTAIN",
      "gender": "MALE" | "FEMALE" | "COUPLE" | "UNKNOWN",
      "category": "Men's Grooming" | "Skincare" | "Haircare" | "Men's Fashion" | "Beauty" | "UGC" | "Daily Vlogger" | "Product Reviewer" | "Lifestyle" | "Fitness & Outdoor" | "Couple & GRWM" | "Food & Travel" | "Comedy" | "Other",
      "nodd_fit_tier": "NODD_A_CORE_MEN" | "NODD_B_SKINCARE_UGC" | "NODD_D_DAILY_VLOG_LIFESTYLE" | "NODD_E_FITNESS_OUTDOOR" | "NODD_F_PRODUCT_REVIEWERS" | "NODD_C_FEMALE_GIFTING" | "OFF_NICHE",
      "nodd_fit_score": number,
      "sub_tags": string[],
      "languages": string[],
      "city": string,
      "state": string,
      "management_type": "DIRECT" | "AGENCY",
      "agency_handle": string,
      "whatsapp": string,
      "contact_hint": "HAS_EMAIL" | "AGENCY_TAGGED" | "LINK_IN_BIO" | "WHATSAPP_PHONE" | "DM_ONLY" | "NONE",
      "youtube_hint": boolean,
      "summary": string,
      "reason": string
    }
  ]
}

STRICT RULES:
1. entity_type:
   - HUMAN_CREATOR: real individual or couple content creator/influencer/vlogger/reviewer/UGC creator.
   - THEME_PAGE: faceless tips/remedies/memes/quotes/city-news/faceless-amazon-deals/repost/sports-team pages.
   - BRAND_STORE: D2C brands, clothing shops, e-commerce stores, jewelry stores, product companies.
   - CLINIC_SALON_AGENCY: bridal MUA studios, parlours, barber shops, salons, multi-doctor clinics, hospitals, academies, talent agencies. NOTE: Individual Indian dermatologist/doctor content creators (e.g. "Dr. X | Dermatologist & Skincare Creator" educating followers) ARE HUMAN_CREATOR (NODD_B_SKINCARE_UGC), NOT CLINIC_SALON_AGENCY!
   - PERSONAL_CONSUMER: ordinary private/personal user not creating content.
   - is_indian: YES if based in India OR primarily creating for an Indian audience (including Indian-market actors/creators).
2. nodd_fit_tier & nodd_fit_score (0-100) — pick the BEST single launch tier for HUMAN_CREATOR (Indian):
   - NODD_A_CORE_MEN (80-100): MALE Indian creator primarily in Men's Grooming, Skincare, Haircare, Beard, Fragrance, or Men's Fashion/Styling.
   - NODD_B_SKINCARE_UGC (70-85): Indian creator (any gender) explicitly focused on Skincare, Haircare, Dermatologist/skin-hair education, or UGC product demos. CRITICAL: Do NOT assume "dr" or "doctor" in a handle means skincare — NEET/MBBS study educators, OB/GYNs, dentists, or travel vloggers (e.g. Dr Bro) are NOT skincare! Only actual dermatologists or skin/hair educators belong here.
   - NODD_D_DAILY_VLOG_LIFESTYLE (60-75): Strictly MALE or COUPLE Indian creator making Daily Vlogs, "Day in My Life", GRWM, Men's Lifestyle, College/Hostel vlogs, or Corporate/9-to-5 routines. NEVER put solo female cooking/study/travel vloggers or pure singers/rappers/musicians here!
   - NODD_E_FITNESS_OUTDOOR (55-70): Strictly MALE Indian creator in Fitness, Gym, Running, Sports/Cricket, Biking/Motovlogging, or Outdoor/Adventure Travel (great for sweat-proof sunscreen, de-tan facewash, hair-fall & post-workout care). NEVER put female fitness creators here.
   - NODD_F_PRODUCT_REVIEWERS (55-75): Indian HUMAN creator (any gender) whose bio/content EXPLICITLY features product reviews, unboxings, Amazon/Myntra/Nykaa/Meesho hauls & finds, or Tech/EDC/Desk-Setup/Gadget reviews. Faceless deals pages are THEME_PAGE. NEVER put pure comedy, music, or generic actors here.
   - NODD_C_FEMALE_GIFTING (40-55): Female Indian creator in Beauty, Fashion, or Lifestyle (good for gifting bundles & "fixing my boyfriend's/brother's skincare" reels).
   - OFF_NICHE (0-39): Truly unrelated creators (pure food/cooking/recipes, study/exam prep, devotional/astrology, stock market/crypto, kids/parenting, pure memes, pure dance/singing/music/rappers, pure actors with no lifestyle/review angle, pure comedy skits) OR any non-creator / non-Indian account.
3. Extract city & Indian state if clearly present in bio/name (use standard Indian state names like "Maharashtra", "Delhi NCR", "Karnataka", "Gujarat", "Tamil Nadu", "Uttar Pradesh", "Telangana", "West Bengal", "Rajasthan", "Punjab", "Kerala", "Haryana", "Chandigarh", "Madhya Pradesh", "Bihar", "Odisha", "Goa", "Assam"; else "").
4. Extract agency_handle (e.g. "@theplugmedia.in") if bio says managed/represented/talent by an agency; else "".
5. Extract whatsapp (digits only with 91 prefix if Indian 10-digit mobile found in bio/wa.me link); else "".
6. languages: array of 1-3 likely Indian/English languages from bio, native script, handle, or regional cues — e.g. ["Tamil", "English"], ["Telugu"], ["Kannada"], ["Malayalam"], ["Marathi", "Hindi"], ["Gujarati"], ["Punjabi"], ["Bengali"], ["Odia"], ["Assamese"], ["Haryanvi"], ["Bhojpuri"], ["Rajasthani"], ["Hindi", "English"]. Always include the regional language if clearly indicated!
7. sub_tags: 1-3 short lowercase snake_case tags (e.g. ["daily_vlogger","morning_routine","product_reviewer"]).
8. summary: <= 10 words describing what the creator makes. reason: <= 8 words explaining entity_type.`;

interface CreatorInputRow {
    id: string;
    handle: string;
    fullName: string;
    publicBio: string;
    website: string;
    followersCount: number;
    postsCount: number;
    primaryEmail: string;
    city: string;
    state: string;
    whatsappNumber: string;
}

interface LlmClassification {
    handle: string;
    entity_type: "HUMAN_CREATOR" | "THEME_PAGE" | "BRAND_STORE" | "CLINIC_SALON_AGENCY" | "PERSONAL_CONSUMER";
    is_indian: "YES" | "NO" | "UNCERTAIN";
    gender: "MALE" | "FEMALE" | "COUPLE" | "UNKNOWN";
    category: string;
    nodd_fit_tier: NoddFitTier;
    nodd_fit_score: number;
    sub_tags?: string[];
    languages?: string[];
    city?: string;
    state?: string;
    management_type?: "DIRECT" | "AGENCY";
    agency_handle?: string;
    whatsapp?: string;
    contact_hint?: string;
    youtube_hint?: boolean;
    summary?: string;
    reason?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function classifyBatchWithRetry(batch: CreatorInputRow[], attempt = 1): Promise<{
    results: LlmClassification[];
    promptTokens: number;
    completionTokens: number;
}> {
    const compact = batch.map((r) => ({
        handle: r.handle.replace(/^@/, ""),
        name: r.fullName.slice(0, 65),
        bio: r.publicBio.replace(/\s+/g, " ").slice(0, 220),
        website: r.website.slice(0, 80),
        followers: r.followersCount,
        posts: r.postsCount,
        has_email: Boolean(r.primaryEmail),
    }));

    try {
        const res = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${OPENAI_KEY}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: MODEL,
                temperature: 0,
                response_format: { type: "json_object" },
                messages: [
                    { role: "system", content: SYSTEM_PROMPT },
                    { role: "user", content: JSON.stringify(compact) },
                ],
            }),
            signal: AbortSignal.timeout(90_000),
        });

        if (res.status === 429 || res.status >= 500) {
            if (attempt <= 4) {
                const waitMs = Math.min(15_000, 1500 * Math.pow(2, attempt - 1));
                await sleep(waitMs);
                return classifyBatchWithRetry(batch, attempt + 1);
            }
            throw new Error(`OpenAI HTTP ${res.status}`);
        }

        const json = (await res.json()) as any;
        if (json?.error) throw new Error(json.error.message || "OpenAI error");

        const content = String(json?.choices?.[0]?.message?.content || '{"results":[]}');
        const parsed = JSON.parse(content);
        const results: LlmClassification[] = Array.isArray(parsed?.results) ? parsed.results : [];
        return {
            results,
            promptTokens: Number(json?.usage?.prompt_tokens || 0),
            completionTokens: Number(json?.usage?.completion_tokens || 0),
        };
    } catch (err) {
        if (attempt <= 3) {
            await sleep(2000 * attempt);
            return classifyBatchWithRetry(batch, attempt + 1);
        }
        throw err;
    }
}

function normalizeWhatsapp(raw: string): string {
    const digits = String(raw || "").replace(/\D/g, "");
    if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
    if (digits.length === 12 && digits.startsWith("91")) return digits;
    return "";
}

async function main() {
    if (!OPENAI_KEY) {
        console.error("Missing OPENAI_API_KEY in environment.");
        process.exit(1);
    }

    const emailFilterSql = EMAIL_ONLY
        ? `AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''`
        : NO_EMAIL_ONLY
            ? `AND ("primaryEmail" IS NULL OR "primaryEmail" = '')`
            : "";

    const selectionSql = RECLASSIFY_OFF_NICHE
        ? `AND "brandAffinity" = 'OFF_NICHE' AND COALESCE("instagramInsights"->'llmAudit'->>'version', 'v1') <> '${AUDIT_VERSION}'`
        : `AND ("instagramInsights"->'llmAudit') IS NULL`;

    const orderSql = RANDOM_SAMPLE
        ? `ORDER BY random()`
        : `ORDER BY
               (CASE WHEN "primaryEmail" IS NOT NULL AND "primaryEmail" <> '' THEN 0 ELSE 1 END) ASC,
               COALESCE("followersCount", 0) DESC`;

    console.log(`=== NODD MEN Stage 3 LLM Classifier (version=${AUDIT_VERSION}, model=${MODEL}, limit=${LIMIT}, batch=${BATCH_SIZE}, concurrency=${CONCURRENCY}, dryRun=${DRY_RUN}, reclassifyOffNiche=${RECLASSIFY_OFF_NICHE}, random=${RANDOM_SAMPLE}) ===`);

    const rows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        return tx<CreatorInputRow>(
            `SELECT
                id,
                handle,
                COALESCE("fullName", '') AS "fullName",
                COALESCE("publicBio", '') AS "publicBio",
                COALESCE("instagramInsights"->>'website', '') AS website,
                COALESCE("followersCount", 0)::int AS "followersCount",
                COALESCE("postsCount", COALESCE(("instagramInsights"->>'mediaCount')::int, 0))::int AS "postsCount",
                COALESCE("primaryEmail", '') AS "primaryEmail",
                COALESCE(city, '') AS city,
                COALESCE(state, '') AS state,
                COALESCE("whatsappNumber", '') AS "whatsappNumber"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               ${selectionSql}
               ${emailFilterSql}
             ${orderSql}
             LIMIT $2`,
            [NODD_MEN_WORKSPACE_ID, LIMIT]
        );
    });

    console.log(`Loaded ${rows.length} unclassified active creators (${rows.filter((r) => r.primaryEmail).length} with email, ${rows.filter((r) => !r.primaryEmail).length} no-email).`);
    if (rows.length === 0) return;

    const batches: CreatorInputRow[][] = [];
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        batches.push(rows.slice(i, i + BATCH_SIZE));
    }

    let promptTokens = 0;
    let completionTokens = 0;
    let processed = 0;
    let archivedCount = 0;
    let keptHumanCount = 0;
    let cityStateFilled = 0;
    let agencyFound = 0;
    let whatsappFound = 0;
    let youtubeHints = 0;

    const entityCounts: Record<string, number> = {};
    const tierCounts: Record<string, number> = {};
    const genderCounts: Record<string, number> = {};
    const categoryCounts: Record<string, number> = {};
    const contactCounts: Record<string, number> = {};
    const indianCounts: Record<string, number> = {};
    const sampleByBucket: Record<string, Array<string>> = {
        NODD_A_CORE_MEN: [],
        NODD_B_SKINCARE_UGC: [],
        NODD_D_DAILY_VLOG_LIFESTYLE: [],
        NODD_E_FITNESS_OUTDOOR: [],
        NODD_F_PRODUCT_REVIEWERS: [],
        NODD_C_FEMALE_GIFTING: [],
        STILL_OFF_NICHE: [],
        ARCHIVED_BRAND: [],
        ARCHIVED_CLINIC_SALON: [],
        ARCHIVED_THEME: [],
        ARCHIVED_FOREIGN: [],
        AGENCY_RECOVERABLE: [],
    };

    const startedAt = Date.now();
    let batchCursor = 0;

    async function worker() {
        while (true) {
            const idx = batchCursor++;
            if (idx >= batches.length) break;
            const batch = batches[idx];
            const rowMap = new Map(batch.map((r) => [r.handle.replace(/^@/, "").toLowerCase(), r]));

            const { results, promptTokens: pt, completionTokens: ct } = await classifyBatchWithRetry(batch);
            promptTokens += pt;
            completionTokens += ct;

            const updates: Array<{ row: CreatorInputRow; cls: LlmClassification; shouldArchive: boolean }> = [];

            for (const cls of results) {
                const key = String(cls.handle || "").replace(/^@/, "").toLowerCase().trim();
                const row = rowMap.get(key);
                if (!row) continue;

                const entity = cls.entity_type || "HUMAN_CREATOR";
                const isInd = cls.is_indian || "YES";
                const gender = cls.gender || "UNKNOWN";
                const rawTier = String(cls.nodd_fit_tier || "OFF_NICHE").replace(/^NOD_/, "NODD_");
                let tier: NoddFitTier = (VALID_TIERS as readonly string[]).includes(rawTier)
                    ? (rawTier as NoddFitTier)
                    : "OFF_NICHE";

                // Deterministic code guardrails so LLM can never violate strict gender/category boundaries
                const bioAndSummary = `${row.publicBio} ${cls.summary || ""}`.toLowerCase();
                const catLower = String(cls.category || "").toLowerCase();
                if (tier === "NODD_A_CORE_MEN" && gender === "FEMALE") {
                    tier = /beauty|fashion|lifestyle|skincare|haircare/.test(catLower) ? "NODD_C_FEMALE_GIFTING" : "OFF_NICHE";
                } else if (tier === "NODD_D_DAILY_VLOG_LIFESTYLE") {
                    if (gender === "FEMALE") {
                        tier = /lifestyle|beauty|fashion/.test(catLower) && !/cook|recipe|study|neet|exam/.test(bioAndSummary)
                            ? "NODD_C_FEMALE_GIFTING"
                            : "OFF_NICHE";
                    } else if (/rapper|singer|musician|playback|cooking|recipe|study|neet|exam/.test(bioAndSummary) && !/vlog|routine|grwm|lifestyle/.test(bioAndSummary)) {
                        tier = "OFF_NICHE";
                    }
                } else if (tier === "NODD_E_FITNESS_OUTDOOR" && gender === "FEMALE") {
                    tier = /lifestyle|beauty|fashion/.test(catLower) ? "NODD_C_FEMALE_GIFTING" : "OFF_NICHE";
                } else if (tier === "NODD_F_PRODUCT_REVIEWERS") {
                    if (catLower === "comedy" || catLower === "food & travel") {
                        tier = "OFF_NICHE";
                    } else if (!/review|unbox|haul|find|tech|gadget|ugc|product|recommend|amazon|myntra|nykaa|meesho|wishlink|lehlah/.test(bioAndSummary)) {
                        tier = "OFF_NICHE";
                    }
                } else if (tier === "NODD_B_SKINCARE_UGC") {
                    if (/neet|mbbs|obgyn|gynec|pregnancy|dentist|orthodont|travel vlog/.test(bioAndSummary) && !/skin|dermat|hair|acne|groom|ugc|beauty|cosmet/.test(bioAndSummary)) {
                        tier = "OFF_NICHE";
                    }
                }
                cls.nodd_fit_tier = tier;
                const score = Math.max(0, Math.min(100, Number(cls.nodd_fit_score || 0)));
                const shouldArchive = entity !== "HUMAN_CREATOR" || isInd === "NO";

                entityCounts[entity] = (entityCounts[entity] || 0) + 1;
                indianCounts[isInd] = (indianCounts[isInd] || 0) + 1;

                if (shouldArchive) {
                    archivedCount++;
                    const line = `@${key} (${row.followersCount}f${row.primaryEmail ? ", hasEmail" : ""}) | ${entity} | IN:${isInd} | ${cls.reason || ""}`;
                    if (isInd === "NO" && sampleByBucket.ARCHIVED_FOREIGN.length < 5) sampleByBucket.ARCHIVED_FOREIGN.push(line);
                    else if (entity === "BRAND_STORE" && sampleByBucket.ARCHIVED_BRAND.length < 5) sampleByBucket.ARCHIVED_BRAND.push(line);
                    else if (entity === "CLINIC_SALON_AGENCY" && sampleByBucket.ARCHIVED_CLINIC_SALON.length < 5) sampleByBucket.ARCHIVED_CLINIC_SALON.push(line);
                    else if (entity === "THEME_PAGE" && sampleByBucket.ARCHIVED_THEME.length < 5) sampleByBucket.ARCHIVED_THEME.push(line);
                } else {
                    keptHumanCount++;
                    tierCounts[tier] = (tierCounts[tier] || 0) + 1;
                    genderCounts[gender] = (genderCounts[gender] || 0) + 1;
                    categoryCounts[cls.category || "Other"] = (categoryCounts[cls.category || "Other"] || 0) + 1;
                    contactCounts[cls.contact_hint || "NONE"] = (contactCounts[cls.contact_hint || "NONE"] || 0) + 1;

                    if (!row.state && cls.state) cityStateFilled++;
                    if (cls.agency_handle) {
                        agencyFound++;
                        if (!row.primaryEmail && sampleByBucket.AGENCY_RECOVERABLE.length < 6) {
                            sampleByBucket.AGENCY_RECOVERABLE.push(`@${key} (${row.followersCount}f) -> ${cls.agency_handle} | ${tier}`);
                        }
                    }
                    if (!row.whatsappNumber && normalizeWhatsapp(cls.whatsapp || "")) whatsappFound++;
                    if (cls.youtube_hint && !row.primaryEmail) youtubeHints++;

                    const line = `@${key} (${row.followersCount}f${row.primaryEmail ? ", " + row.primaryEmail : ", no-email"}) | ${gender} | ${cls.category} | score=${score} | ${cls.summary || ""}`;
                    if (tier === "NODD_A_CORE_MEN" && sampleByBucket.NODD_A_CORE_MEN.length < 6) sampleByBucket.NODD_A_CORE_MEN.push(line);
                    else if (tier === "NODD_B_SKINCARE_UGC" && sampleByBucket.NODD_B_SKINCARE_UGC.length < 6) sampleByBucket.NODD_B_SKINCARE_UGC.push(line);
                    else if (tier === "NODD_D_DAILY_VLOG_LIFESTYLE" && sampleByBucket.NODD_D_DAILY_VLOG_LIFESTYLE.length < 8) sampleByBucket.NODD_D_DAILY_VLOG_LIFESTYLE.push(line);
                    else if (tier === "NODD_E_FITNESS_OUTDOOR" && sampleByBucket.NODD_E_FITNESS_OUTDOOR.length < 8) sampleByBucket.NODD_E_FITNESS_OUTDOOR.push(line);
                    else if (tier === "NODD_F_PRODUCT_REVIEWERS" && sampleByBucket.NODD_F_PRODUCT_REVIEWERS.length < 8) sampleByBucket.NODD_F_PRODUCT_REVIEWERS.push(line);
                    else if (tier === "NODD_C_FEMALE_GIFTING" && sampleByBucket.NODD_C_FEMALE_GIFTING.length < 6) sampleByBucket.NODD_C_FEMALE_GIFTING.push(line);
                    else if (tier === "OFF_NICHE" && sampleByBucket.STILL_OFF_NICHE.length < 6) sampleByBucket.STILL_OFF_NICHE.push(line);
                }

                updates.push({ row, cls, shouldArchive });
                processed++;
            }

            if (!DRY_RUN && updates.length > 0) {
                await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                    for (const { row, cls, shouldArchive } of updates) {
                        const auditPayload = {
                            version: AUDIT_VERSION,
                            classifiedAt: new Date().toISOString(),
                            entityType: cls.entity_type,
                            isIndian: cls.is_indian,
                            gender: cls.gender,
                            category: cls.category,
                            noddFitTier: cls.nodd_fit_tier,
                            noddFitScore: Math.max(0, Math.min(100, Number(cls.nodd_fit_score || 0))),
                            contactHint: cls.contact_hint || "NONE",
                            agencyHandle: (cls.agency_handle || "").trim(),
                            youtubeHint: Boolean(cls.youtube_hint),
                            summary: (cls.summary || "").slice(0, 140),
                            reason: (cls.reason || "").slice(0, 100),
                        };

                        const prettyGender =
                            cls.gender === "MALE" ? "Male Creator"
                            : cls.gender === "FEMALE" ? "Female Creator"
                            : cls.gender === "COUPLE" ? "Couple Creator"
                            : "";
                        const prettyTier =
                            cls.nodd_fit_tier === "NODD_A_CORE_MEN" ? "NODD Core Men"
                            : cls.nodd_fit_tier === "NODD_B_SKINCARE_UGC" ? "NODD Skincare & UGC"
                            : cls.nodd_fit_tier === "NODD_D_DAILY_VLOG_LIFESTYLE" ? "NODD Daily Vlog & Lifestyle"
                            : cls.nodd_fit_tier === "NODD_E_FITNESS_OUTDOOR" ? "NODD Fitness & Outdoor"
                            : cls.nodd_fit_tier === "NODD_F_PRODUCT_REVIEWERS" ? "NODD Product Reviewers"
                            : cls.nodd_fit_tier === "NODD_C_FEMALE_GIFTING" ? "NODD Gifting"
                            : "";
                        const prettyTags = Array.isArray(cls.sub_tags)
                            ? cls.sub_tags
                                  .slice(0, 4)
                                  .map((t) =>
                                      String(t)
                                          .replace(/[_-]+/g, " ")
                                          .trim()
                                          .replace(/\b\w/g, (c) => c.toUpperCase())
                                  )
                                  .filter(Boolean)
                            : [];
                        const subGenres = Array.from(
                            new Set([prettyGender, prettyTier, ...prettyTags].filter(Boolean))
                        );
                        const languages = Array.isArray(cls.languages) && cls.languages.length > 0
                            ? cls.languages.slice(0, 3).map((l) => String(l).trim()).filter(Boolean)
                            : ["English"];
                        const cleanWa = normalizeWhatsapp(cls.whatsapp || "");
                        const cleanCity = (cls.city || "").trim().slice(0, 80);
                        const cleanState = (cls.state || "").trim().slice(0, 80);
                        const cleanAgency = (cls.agency_handle || "").trim().slice(0, 100);
                        const mgmt = cls.management_type === "AGENCY" || cleanAgency ? "AGENCY" : "DIRECT";

                        await tx(
                            `UPDATE "Creator"
                             SET
                               category = CASE WHEN $2 <> '' THEN $2 ELSE category END,
                               "subGenres" = $3::text[],
                               "brandAffinity" = $4,
                               languages = $5::text[],
                               city = CASE WHEN COALESCE(city, '') = '' AND $6 <> '' THEN $6 ELSE city END,
                               state = CASE WHEN COALESCE(state, '') = '' AND $7 <> '' THEN $7 ELSE state END,
                               "indiaSignal" = $8,
                               "managementType" = $9,
                               "agencyName" = CASE WHEN $10 <> '' THEN $10 ELSE "agencyName" END,
                               "whatsappNumber" = CASE WHEN COALESCE("whatsappNumber", '') = '' AND $11 <> '' THEN $11 ELSE "whatsappNumber" END,
                               "contentDescription" = CASE WHEN $12 <> '' THEN $12 ELSE "contentDescription" END,
                               "instagramInsights" = COALESCE("instagramInsights", '{}'::jsonb) || jsonb_build_object('llmAudit', $13::jsonb),
                               "archivedAt" = CASE WHEN $14 THEN NOW() ELSE "archivedAt" END,
                               "updatedAt" = NOW()
                             WHERE id = $1`,
                            [
                                row.id,
                                (cls.category || "").trim(),
                                subGenres,
                                cls.nodd_fit_tier || "OFF_NICHE",
                                languages,
                                cleanCity,
                                cleanState,
                                cls.is_indian !== "NO",
                                mgmt,
                                cleanAgency,
                                cleanWa,
                                (cls.summary || "").slice(0, 200),
                                JSON.stringify(auditPayload),
                                shouldArchive,
                            ]
                        );
                    }
                });
            }

            if ((idx + 1) % 4 === 0 || idx + 1 === batches.length) {
                const sec = Math.round((Date.now() - startedAt) / 1000);
                console.log(`  [Progress ${processed}/${rows.length} | ${sec}s] keptHuman=${keptHumanCount}, archived=${archivedCount}`);
            }
        }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const estCostUsd = Number(((promptTokens * 0.15 + completionTokens * 0.6) / 1_000_000).toFixed(4));

    console.log("\n=== STAGE 3 LLM CLASSIFICATION REPORT ===", JSON.stringify({
        dryRun: DRY_RUN,
        elapsedSec,
        totalProcessed: processed,
        keptIndianHumanCreators: keptHumanCount,
        softArchivedNonCreatorsOrForeign: archivedCount,
        promptTokens,
        completionTokens,
        estimatedCostUsd: estCostUsd,
        entityCounts,
        indianCounts,
        noddFitTiers: tierCounts,
        genderCounts,
        categoryCounts,
        contactHints: contactCounts,
        enrichmentSignals: {
            missingStatesFilled: cityStateFilled,
            agencyHandlesExtracted: agencyFound,
            whatsappNumbersExtracted: whatsappFound,
            noEmailYoutubeHints: youtubeHints,
        },
    }, null, 2));

    for (const [bucket, items] of Object.entries(sampleByBucket)) {
        if (items.length === 0) continue;
        console.log(`\n--- SAMPLES: ${bucket} ---`);
        for (const it of items) console.log(" ", it);
    }
}

main().catch((e) => {
    console.error("LLM CLASSIFIER FAILED:", e);
    process.exit(1);
});
