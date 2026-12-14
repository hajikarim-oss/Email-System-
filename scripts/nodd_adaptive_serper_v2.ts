/**
 * NODD MEN — Self-Growing Adaptive Deep-Pagination Serper Engine (v2)
 * (scripts/nodd_adaptive_serper_v2.ts)
 *
 * Zero hardcoded agency lists & zero gmail-only extraction:
 *   - Extracts ANY valid email domain (.in, .com, .co, .social, .media, .agency, gmail.com, etc.)
 *   - 3 Adaptive Deep-Pagination Lanes (num=10 = 1 credit/call, page=1..10, auto-stops after 2 dry pages):
 *       1. 65% High-Volume NODD MEN Niches x Indian Cities ("gmail")
 *       2. 20% Universal Non-Gmail Discovery (".in", "managed by", "workwith", "enquiries")
 *       3. 15% Self-Learned Agency/Management Domains mined live from your own org_nodd_men PostgreSQL DB!
 *   - Enqueues ONLY brand-new `hasEmail = true` handles (~80% Meta Graph Email-Ready conversion).
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_adaptive_serper_v2.ts --credits=500
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID, isValidNonGenericCreatorEmail, sanitizeEmail } from "../server/nodd_discovery_pipeline";

const SERPER_KEY = (process.env.SERPER_API_KEY || "").trim();
const MAX_CREDITS = Math.max(10, Number(process.argv.find((a) => a.startsWith("--credits="))?.split("=")[1] || 500));
const MAX_PAGES = Math.min(10, Math.max(1, Number(process.argv.find((a) => a.startsWith("--max-pages="))?.split("=")[1] || 10)));
const DRY_STOP = 2; // stop paginating a query after 2 consecutive pages with 0 brand-new emails

const IG_URL_RE = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?(?:\?|$|#)/i;
const RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "directory", "about", "legal", "developer", "channels"]);
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g;
const NOISE_HANDLE_RE = /(?:makeover|bridal|mua$|_mua|salon|academy|clinic|hospital|pharmacy|store$|_store|officialstore|boutique|jewels|jewellery|memes?$|fanpage|_fp$|_fc$|wholesale|pvtltd|petshop|paws|perfumes$|fragrances$)/i;

const GENERIC_FREE_DOMAINS = new Set([
    "gmail.com", "yahoo.com", "yahoo.in", "yahoo.co.in", "outlook.com", "hotmail.com",
    "icloud.com", "live.com", "rediffmail.com", "protonmail.com", "proton.me", "ymail.com",
]);

interface BaseQuery {
    lane: "high_vol_gmail" | "universal_non_gmail" | "db_learned_domain";
    query: string;
    startPage?: number;
}

async function buildSelfGrowingQueryPlan(): Promise<BaseQuery[]> {
    // 1. Dynamically learn REAL non-Gmail management/agency domains straight from org_nodd_men DB (0 hardcoding!)
    const learnedDomains = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ domain: string; cnt: number }>(
            `SELECT split_part(lower("primaryEmail"), '@', 2) AS domain, COUNT(*)::int AS cnt
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''
               AND "primaryEmail" LIKE '%@%.%'
             GROUP BY 1
             HAVING COUNT(*) >= 2
             ORDER BY cnt DESC
             LIMIT 60`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    const agencyDomains = learnedDomains
        .map((r) => r.domain.trim())
        .filter((d) => d && !GENERIC_FREE_DOMAINS.has(d) && !d.includes("sentry.") && /\.(in|com|co|social|media|agency|io|org)$/i.test(d));

    const NICHES = [
        "haircare", "skincare", "mens grooming", "mens fashion", "menswear",
        "mens skincare", "beard", "skincare routine", "ugc creator", "beauty skincare",
        "hair styling", "selfcare", "acne", "dermatologist", "grwm", "ootd",
        "lifestyle grooming", "fashion grooming", "mens style", "skincare haircare",
    ];
    // Start with high-volume Indian cities (Bangalore, Hyderabad, Pune, Chennai, Kolkata, Jaipur, Ahmedabad, Chandigarh, Lucknow, Indore, Kochi, Surat, Mumbai, Delhi)
    const CITIES = [
        "bangalore", "hyderabad", "pune", "chennai", "kolkata",
        "jaipur", "ahmedabad", "chandigarh", "lucknow", "indore",
        "kochi", "surat", "nagpur", "bhopal", "noida", "gurgaon",
        "coimbatore", "vadodara", "dehradun", "bhubaneswar", "delhi", "mumbai",
    ];

    const gmailLane: BaseQuery[] = [];
    for (const city of CITIES) {
        for (const niche of NICHES) {
            gmailLane.push({
                lane: "high_vol_gmail",
                query: `Instagram photos and videos ${niche} ${city} gmail`,
                startPage: (city === "mumbai" || city === "delhi") ? 3 : 1,
            });
        }
    }

    const nonGmailSuffixes = ['".in"', "managed by", "workwith", "enquiries"];
    const universalNonGmailLane: BaseQuery[] = [];
    for (const suffix of nonGmailSuffixes) {
        for (const city of CITIES.slice(0, 14)) {
            for (const niche of NICHES.slice(0, 12)) {
                universalNonGmailLane.push({
                    lane: "universal_non_gmail",
                    query: `Instagram photos and videos ${niche} ${city} ${suffix}`,
                    startPage: 1,
                });
            }
        }
    }

    const dbDomainLane: BaseQuery[] = agencyDomains.map((dom) => ({
        lane: "db_learned_domain",
        query: `Instagram photos and videos "${dom}"`,
        startPage: 1,
    }));

    // Interleave: 65% high_vol_gmail, 20% universal_non_gmail, 15% db_learned_domain
    const interleaved: BaseQuery[] = [];
    let gi = 0, ui = 0, di = 0;
    for (let i = 0; i < 600; i++) {
        const mod = i % 20;
        if ((mod === 17 || mod === 18 || mod === 19) && di < dbDomainLane.length) {
            interleaved.push(dbDomainLane[di++]);
        } else if ((mod === 4 || mod === 9 || mod === 14 || mod === 16) && ui < universalNonGmailLane.length) {
            interleaved.push(universalNonGmailLane[ui++]);
        } else if (gi < gmailLane.length) {
            interleaved.push(gmailLane[gi++]);
        }
    }

    console.log(`Self-learned ${agencyDomains.length} live non-Gmail agency domains from DB (top 8: ${agencyDomains.slice(0, 8).join(", ")}).`);
    return interleaved;
}

async function main() {
    if (!SERPER_KEY) {
        console.error("Missing SERPER_API_KEY.");
        process.exit(1);
    }

    console.log(`=== NODD MEN Self-Growing Adaptive Deep-Pagination v2 (budget=${MAX_CREDITS}cr, maxPages=${MAX_PAGES}, dryStop=${DRY_STOP}, --email-only) ===`);

    const plan = await buildSelfGrowingQueryPlan();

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
    const laneStats: Record<string, { credits: number; rawIg: number; rawEmails: number; newQueued: number; nonGmailNew: number }> = {
        high_vol_gmail: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        universal_non_gmail: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
        db_learned_domain: { credits: 0, rawIg: 0, rawEmails: 0, newQueued: 0, nonGmailNew: 0 },
    };
    const samples: Array<{ lane: string; handle: string; email: string; page: number }> = [];

    for (const base of plan) {
        if (creditsUsed >= MAX_CREDITS) break;
        let dryStreak = 0;
        let queryNew = 0;

        for (let page = base.startPage || 1; page <= MAX_PAGES; page++) {
            if (creditsUsed >= MAX_CREDITS) break;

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

            for (const it of organic) {
                const m = String(it?.link || "").match(IG_URL_RE);
                if (!m) continue;
                const handle = m[1].toLowerCase().trim();
                if (RESERVED.has(handle) || NOISE_HANDLE_RE.test(handle)) continue;
                laneStats[base.lane].rawIg++;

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
                if (!validEmail) continue;
                laneStats[base.lane].rawEmails++;

                if (seenH.has(handle) || seenE.has(validEmail)) continue;
                seenH.add(handle);
                seenE.add(validEmail);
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
                             VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', true, $6)
                             ON CONFLICT ("handle") DO NOTHING
                             RETURNING "id"`,
                            [
                                id,
                                NODD_MEN_WORKSPACE_ID,
                                item.handle,
                                `serper:${base.lane}`,
                                base.lane,
                                JSON.stringify({ snippetEmail: item.email, query: base.query, page }),
                            ]
                        );
                        if (r.length > 0) {
                            c++;
                            if (!item.email.endsWith("@gmail.com")) {
                                laneStats[base.lane].nonGmailNew++;
                                totalNonGmailQueued++;
                            }
                            if (samples.length < 25) {
                                samples.push({ lane: base.lane, handle: item.handle, email: item.email, page });
                            }
                        }
                    }
                    return c;
                });
                laneStats[base.lane].newQueued += inserted;
                totalNewQueued += inserted;
                queryNew += inserted;
            } else {
                dryStreak++;
                if (dryStreak >= DRY_STOP) break;
            }

            if (creditsUsed % 50 === 0) {
                console.log(`  [${creditsUsed}/${MAX_CREDITS} cr] +${totalNewQueued} brand-new Email-Ready queued (${totalNonGmailQueued} non-Gmail .in/.com!)`);
            }
        }
    }

    const acc = await fetch("https://google.serper.dev/account", { headers: { "X-API-KEY": SERPER_KEY } }).then((r) => r.json()).catch(() => ({}));

    console.log("\n=== ADAPTIVE DEEP-PAGINATION v2 SUMMARY ===");
    console.log(JSON.stringify({
        creditsUsed,
        creditsRemaining: (acc as any)?.balance ?? "?",
        totalNewEmailHandlesQueued: totalNewQueued,
        newEmailsPerCredit: creditsUsed ? Number((totalNewQueued / creditsUsed).toFixed(2)) : 0,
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
    console.error("ADAPTIVE SERPER v2 FAILED:", e);
    process.exit(1);
});
