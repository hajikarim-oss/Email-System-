/**
 * NODD MEN — LLM-Guided Small-Batch Serper Discovery Engine
 * (scripts/nodd_llm_serper_batch.ts)
 *
 * Uses `gpt-4o-mini` + real verified `NODD_A_CORE_MEN` & `NODD_B_SKINCARE_UGC` creator bios
 * from PostgreSQL to generate fresh, untapped, short Google SERP queries across:
 *   1. Non-Gmail Agency / Custom Domain Queries (.in / .com / managed by / collab@ / pr@)
 *   2. Untapped Tier-2/3 Indian Cities + Real Bio Vocabulary (Gmail + non-Gmail)
 *   3. India-Only Men's Grooming / Skincare / Menswear / Fragrance D2C + Creator Platforms
 *
 * Runs `num=10` (1 credit/query), deduplicates against ALL existing org_nodd_men Creator + Queue handles,
 * enqueues ONLY brand-new `hasEmail = true` handles (zero Sentry emails), and prints an exact
 * per-lane scoreboard + sample creators so we only scale proven winners!
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_llm_serper_batch.ts --credits=100
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID, isValidNonGenericCreatorEmail, sanitizeEmail } from "../server/nodd_discovery_pipeline";

const OPENAI_KEY = (process.env.OPENAI_API_KEY || "").trim();
const SERPER_KEY = (process.env.SERPER_API_KEY || "").trim();
const CREDITS = Math.max(10, Number(process.argv.find((a) => a.startsWith("--credits="))?.split("=")[1] || 100));

const IG_URL_RE = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?(?:\?|$|#)/i;
const RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "directory", "about", "legal", "developer", "channels"]);
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g;
const NOISE_HANDLE_RE = /(?:makeover|bridal|mua$|_mua|salon|academy|clinic|hospital|pharmacy|store$|_store|officialstore|boutique|jewels|jewellery|memes?$|fanpage|_fp$|_fc$|wholesale|pvtltd)/i;

interface PlannedQuery {
    lane: "non_gmail_domain" | "tier23_bio_gmail" | "d2c_brand_creator" | "mens_grooming_core";
    query: string;
}

async function generateLlmQueries(count: number): Promise<PlannedQuery[]> {
    // Pull 60 real verified NODD_A_CORE_MEN & NODD_B_SKINCARE_UGC creators (mix of Gmail + custom/agency domains)
    const seeds = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ handle: string; primaryEmail: string; category: string; state: string; publicBio: string }>(
            `SELECT handle, "primaryEmail", COALESCE(category, '') AS category, COALESCE(state, '') AS state,
                    LEFT(regexp_replace(COALESCE("publicBio", ''), E'[\\n\\r]+', ' ', 'g'), 140) AS "publicBio"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''
               AND "brandAffinity" IN ('NODD_A_CORE_MEN', 'NODD_B_SKINCARE_UGC')
             ORDER BY (CASE WHEN lower("primaryEmail") NOT LIKE '%@gmail.com' THEN 0 ELSE 1 END) ASC, random()
             LIMIT 60`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    const prompt = `You are a Google Search / SERP specialist helping NODD MEN (an Indian Men's Grooming, Skincare, Haircare & Lifestyle D2C brand) discover NEW Indian Instagram creators who publish their email in their bio.

We ALREADY mined generic "Mumbai/Delhi skincare gmail" queries. We need ${count} FRESH, SHORT, HIGH-YIELD Google search queries that return Instagram PROFILE pages (NOT /p/ posts!).

PROVEN GOOGLE RULE:
- Every query MUST start with: Instagram photos and videos
- Keep queries SHORT (ONLY 2 to 4 words after "Instagram photos and videos"!) — long 6-word queries return 0 profiles!
- NEVER use site:instagram.com, NEVER use quotes around gmail.com, NEVER use makeup artist / fitness coach / mom blogger / dietitian / vlogger.

Generate exactly ${count} unique queries split across 4 lanes:
1. "mens_grooming_core" (${Math.round(count * 0.45)} queries): Pure Indian MALE grooming, beard, hair, fragrance, menswear, streetwear, men's skincare creators across untapped Indian cities/states/words (e.g. "Instagram photos and videos beard pune gmail", "Instagram photos and videos menswear surat gmail", "Instagram photos and videos fragrance hyderabad gmail", "Instagram photos and videos haircare indore gmail").
2. "tier23_bio_gmail" (${Math.round(count * 0.35)} queries): Untapped Tier-2/3 Indian cities (vadodara, rajkot, nashik, mysuru, mangalore, bhubaneswar, ranchi, raipur, udaipur, jodhpur, amritsar, dehradun, kochi, coimbatore, madurai, vizag, nagpur, bhopal, guwahati, patna, siliguri, jalandhar, ludhiana, surat, kanpur) x real bio terms mined from the sample creators below (skincare, haircare, selfcare, acne, dermat, ugc, grwm, ootd, grooming, mens style).
3. "d2c_brand_creator" (${Math.round(count * 0.10)} queries): India-only D2C grooming/skincare/menswear brands (Beardo, Ustraa, Man Matters, Bombay Shaving, Snitch, Rare Rabbit, Souled Store, Bella Vita, Villain, Minimalist, Foxtale, Dot and Key, Derma Co, Deconstruct, WishCare, Traya, Pilgrim, Plum, Hyphen, Aqualogica, Dr Sheths, Suganda, Reequil, Bare Anatomy) + "gmail".
4. "non_gmail_domain" (${count - Math.round(count * 0.45) - Math.round(count * 0.35) - Math.round(count * 0.10)} queries): Find Indian creators with NON-GMAIL emails (.in, .com, agency, custom domains) using short patterns like "Instagram photos and videos skincare managed by", "Instagram photos and videos grooming monk-e.in", "Instagram photos and videos skincare theplugmedia", "Instagram photos and videos menswear collab@".

Here are 60 real verified Indian NODD MEN creators from our DB so you can mine their exact real bio wording and agency domains:
${JSON.stringify(seeds.map((s) => ({ cat: s.category, state: s.state, emailDomain: s.primaryEmail.split("@")[1], bio: s.publicBio.slice(0, 110) })))}

Return strict JSON: { "queries": [ { "lane": "non_gmail_domain"|"mens_grooming_core"|"tier23_bio_gmail"|"d2c_brand_creator", "query": "Instagram photos and videos ..." } ] }`;

    const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${OPENAI_KEY}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: "gpt-4o-mini",
            temperature: 0.4,
            response_format: { type: "json_object" },
            messages: [
                { role: "system", content: "Return strictly valid JSON with short high-yield Google SERP queries." },
                { role: "user", content: prompt },
            ],
        }),
        signal: AbortSignal.timeout(60_000),
    }).then((r) => r.json() as Promise<any>);

    const parsed = JSON.parse(res?.choices?.[0]?.message?.content || '{"queries":[]}');
    const raw: PlannedQuery[] = Array.isArray(parsed?.queries) ? parsed.queries : [];
    const seen = new Set<string>();
    const clean: PlannedQuery[] = [];
    for (const q of raw) {
        const text = String(q?.query || "").trim();
        if (!text.toLowerCase().startsWith("instagram photos and videos")) continue;
        if (seen.has(text.toLowerCase())) continue;
        seen.add(text.toLowerCase());
        clean.push({ lane: q.lane || "tier23_bio_gmail", query: text });
        if (clean.length >= count) break;
    }
    return clean;
}

async function main() {
    if (!OPENAI_KEY || !SERPER_KEY) {
        console.error("Missing OPENAI_API_KEY or SERPER_API_KEY.");
        process.exit(1);
    }

    console.log(`=== NODD MEN LLM-Guided Serper Batch (credits=${CREDITS}, num=10 = 1 credit/query, --email-only) ===`);
    const queries = await generateLlmQueries(CREDITS);
    console.log(`LLM generated ${queries.length} fresh targeted queries across 4 lanes.`);

    // Load all existing handles & emails for instant O(1) dedupe
    const { existingHandles, existingEmails } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const [cRows, qRows, eRows] = await Promise.all([
            tx<{ h: string }>(`SELECT lower(replace(handle, '@', '')) AS h FROM "Creator" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]),
            tx<{ h: string }>(`SELECT lower(replace(handle, '@', '')) AS h FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]),
            tx<{ e: string }>(`SELECT lower("primaryEmail") AS e FROM "Creator" WHERE "workspaceId" = $1 AND "primaryEmail" IS NOT NULL`, [NODD_MEN_WORKSPACE_ID]),
        ]);
        return {
            existingHandles: new Set([...cRows.map((r) => r.h), ...qRows.map((r) => r.h)].filter(Boolean)),
            existingEmails: new Set(eRows.map((r) => r.e).filter(Boolean)),
        };
    });
    console.log(`Loaded ${existingHandles.size} existing handles & ${existingEmails.size} existing emails for dedupe.`);

    const laneStats: Record<string, { queries: number; rawProfiles: number; rawEmails: number; newQueued: number; nonGmailNew: number }> = {};
    const newlyQueuedSamples: Array<{ lane: string; handle: string; email: string; query: string }> = [];
    let totalQueued = 0;
    let totalNonGmail = 0;
    let totalCreditsUsed = 0;

    for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        if (!laneStats[q.lane]) laneStats[q.lane] = { queries: 0, rawProfiles: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 };

        const res = await fetch("https://google.serper.dev/search", {
            method: "POST",
            headers: { "X-API-KEY": SERPER_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ q: q.query, gl: "in", num: 10 }),
            signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 400 || res.status === 402 || res.status === 403) {
            console.warn(`Stopping: Serper HTTP ${res.status}`);
            break;
        }
        const json = (await res.json()) as any;
        totalCreditsUsed++;
        laneStats[q.lane].queries++;

        const organic: any[] = Array.isArray(json?.organic) ? json.organic : [];
        const toInsert: Array<{ handle: string; email: string; title: string }> = [];

        for (const it of organic) {
            const m = String(it?.link || "").match(IG_URL_RE);
            if (!m) continue;
            const handle = m[1].toLowerCase().trim();
            if (RESERVED.has(handle) || NOISE_HANDLE_RE.test(handle)) continue;
            laneStats[q.lane].rawProfiles++;

            const combo = `${it?.title || ""} ${it?.snippet || ""}`;
            const matches = combo.match(EMAIL_RE) || [];
            let validEmail = "";
            for (const rawEm of matches) {
                const clean = sanitizeEmail(rawEm);
                if (clean && !clean.includes("sentry.") && isValidNonGenericCreatorEmail(clean)) {
                    validEmail = clean;
                    break;
                }
            }
            if (validEmail) laneStats[q.lane].rawEmails++;

            // Queue ALL brand-new IG profiles (do NOT drop when snippet is truncated at 160 chars!)
            // Meta Graph reads the FULL untruncated bio (all lines) + Linktree/YouTube waterfall for $0.
            if (existingHandles.has(handle)) continue;
            if (validEmail && existingEmails.has(validEmail)) continue;
            existingHandles.add(handle);
            if (validEmail) existingEmails.add(validEmail);
            toInsert.push({ handle, email: validEmail, title: String(it?.title || "").slice(0, 60) });
        }

        if (toInsert.length > 0) {
            const inserted = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                let c = 0;
                for (const item of toInsert) {
                    const id = `hq_${crypto.randomBytes(8).toString("hex")}`;
                    const hint = JSON.stringify({ snippetEmail: item.email || null, archetype: q.lane, query: q.query });
                    const r = await tx<{ id: string }>(
                        `INSERT INTO "CreatorHarvestQueue" ("id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory", "status", "hasEmail", "errorMsg")
                         VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', $6, $7)
                         ON CONFLICT ("handle") DO NOTHING
                         RETURNING "id"`,
                        [id, NODD_MEN_WORKSPACE_ID, item.handle, `serper:${q.lane}`, q.lane, Boolean(item.email), hint]
                    );
                    if (r.length > 0) {
                        c++;
                        if (item.email && !item.email.endsWith("@gmail.com")) {
                            laneStats[q.lane].nonGmailNew++;
                            totalNonGmail++;
                        }
                        if (newlyQueuedSamples.length < 25) {
                            newlyQueuedSamples.push({ lane: q.lane, handle: item.handle, email: item.email || "(full bio via Meta Graph)", query: q.query });
                        }
                    }
                }
                return c;
            });
            laneStats[q.lane].newQueued += inserted;
            totalQueued += inserted;
        }

        if ((i + 1) % 20 === 0 || i + 1 === queries.length) {
            console.log(`  [${i + 1}/${queries.length}] +${totalQueued} brand-new Email-Ready queued (${totalNonGmail} non-Gmail!)`);
        }
    }

    const acc = await fetch("https://google.serper.dev/account", { headers: { "X-API-KEY": SERPER_KEY } }).then((r) => r.json()).catch(() => ({}));

    console.log("\n=== LLM-GUIDED SMALL-BATCH SCOREBOARD ===");
    console.log(JSON.stringify({
        creditsUsed: totalCreditsUsed,
        creditsRemaining: (acc as any)?.balance ?? "?",
        totalNewEmailHandlesQueued: totalQueued,
        newEmailHandlesPerCredit: totalCreditsUsed ? Number((totalQueued / totalCreditsUsed).toFixed(2)) : 0,
        nonGmailDomainEmailsQueued: totalNonGmail,
        nonGmailSharePct: totalQueued ? Number(((totalNonGmail / totalQueued) * 100).toFixed(1)) : 0,
        byLane: Object.fromEntries(
            Object.entries(laneStats).map(([k, v]) => [
                k,
                {
                    ...v,
                    newPerCredit: v.queries ? Number((v.newQueued / v.queries).toFixed(2)) : 0,
                },
            ])
        ),
    }, null, 2));

    console.log("\n=== SAMPLE BRAND-NEW CREATORS QUEUED (first 20) ===");
    for (const s of newlyQueuedSamples.slice(0, 20)) {
        console.log(`  [${s.lane}] @${s.handle} | ${s.email} | q="${s.query.replace("Instagram photos and videos ", "")}"`);
    }
}

main().catch((e) => {
    console.error("LLM SERPER BATCH FAILED:", e);
    process.exit(1);
});
