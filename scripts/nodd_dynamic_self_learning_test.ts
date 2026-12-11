/**
 * NODD MEN — Truly Dynamic Self-Learning Creator Engine (100-Credit Controlled Test)
 *
 * Combines 3 self-expanding mechanisms using data we ALREADY have in org_nodd_men:
 *   1. Free @mention Creator Snowball (0 Serper credits): extracts peer @mentions
 *      from our admitted Email-Ready creators' bios & recent Reel captions.
 *   2. Real Bio-Phrase Mining: extracts the actual top 2-word phrases written by
 *      our 3,800+ admitted Email-Ready Indian creators (no hand-typed guesses!).
 *   3. Adaptive Yield Guard (Bandit): tracks live yield per mined phrase during
 *      the 100-credit Serper run and auto-retires any phrase averaging < 0.6
 *      new handles/credit so zero credits are ever wasted on dead patterns.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/nodd_dynamic_self_learning_test.ts --queries=100
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import {
    NODD_MEN_WORKSPACE_ID,
    normalizePlatformHandle,
} from "../server/nodd_discovery_pipeline";
import {
    SerperKeyRotator,
    parseSerperOrganicResults,
} from "../server/nodd_dynamic_serper_engine";

const QUERY_BUDGET = Number(process.argv.find((a) => a.startsWith("--queries="))?.split("=")[1] || "100");
const MAX_SNOWBALL_ENQUEUE = Number(process.argv.find((a) => a.startsWith("--snowball="))?.split("=")[1] || "0");

const TARGET_NICHE_ANCHOR_WORDS = new Set([
    "skincare", "skin", "beauty", "haircare", "hair", "grooming", "mens", "menswear", "fashion",
    "style", "styling", "grwm", "ootd", "ugc", "selfcare", "perfume", "fragrance", "wellness",
    "fitness", "glow", "glowing", "acne", "makeup", "aesthetic", "outfit", "outfits", "beard",
    "dermat", "dermatologist", "curly", "routine", "skinfluencer", "cosmetics", "luxe",
]);
const OFF_NICHE_HANDLE_RE = /(food|foodie|kitchen|recipe|taste|cook|chef|biryani|cafe|restaurant|travel|wander|trip|socialmedia|marketing|agency|digital_|clinic|salon|parlour|makeover|bridal|news|times|tv$)/i;

const BRAND_MENTION_BLOCK =
    /^(instagram|youtube|facebook|twitter|snapchat|linkedin|threads|nykaa|myntra|amazon|flipkart|meesho|ajio|sephora|minimalist|dotandkey|thedermaco|foxtale|plumgoodness|mamaearth|beardo|ustraa|cetaphil|loreal|maybelline|lakme|mac|dior|zara|hm|uniqlo|nike|adidas|puma|snitch|bewakoof|souledstore|sugarcosmetics|kaybeauty|mcaffeine|pilgrim|wishcare|aqualogica|drsheths|hyphen|reequil|deconstruct|manmatters|bombayshavingcompany|themancompany|google|gmail|yahoo|outlook|spotify|netflix|zomato|swiggy|blinkit|zepto|paytm|cred|boat|apple|samsung)$/i;
const BRAND_SUBSTR_BLOCK = /(official|store|shop|clinic|salon|parlour|hospital|pharmacy|magazine|news|media|agency|studios|pvtltd|india_official|cosmetics|skincare_official|brands)/i;

const STOP_WORDS = new Set([
    "the", "and", "for", "with", "from", "your", "that", "this", "into", "over", "more", "most", "very", "just",
    "here", "there", "where", "when", "what", "about", "all", "are", "was", "were", "you", "our", "out", "not",
    "but", "can", "will", "has", "have", "had", "its", "my", "me", "we", "they", "she", "him", "her", "his",
    "dm", "mail", "email", "gmail", "com", "http", "https", "www", "link", "bio", "below", "tap", "click",
    "collab", "collabs", "collaboration", "collaborations", "pr", "paid", "barter", "work", "business",
    "enquiry", "enquiries", "inquiry", "inquiries", "contact", "managed", "management", "team", "reach",
    "mumbai", "delhi", "bangalore", "bengaluru", "hyderabad", "chennai", "kolkata", "pune", "jaipur",
    "ahmedabad", "chandigarh", "lucknow", "indore", "surat", "kochi", "guwahati", "patna", "goa", "noida",
    "gurgaon", "gurugram", "india", "indian", "based", "living", "born", "city", "new", "youtube", "channel",
    "subscribe", "follow", "page", "account", "official", "makeup", "artist", "fitness", "coach", "bridal",
    "booking", "bookings", "open", "available", "worldwide", "shipping", "order", "shop", "store", "use", "code",
    "food", "foodie", "travel", "travels", "traveller", "social", "media", "marketing", "digital", "west", "bengal",
    "recipe", "recipes", "kitchen", "cafe", "restaurant", "worked", "brands", "brand", "youtube", "shorts",
]);

const TEST_CITIES = [
    "mumbai", "delhi", "bangalore", "pune", "hyderabad", "chennai", "kolkata", "ahmedabad", "jaipur",
    "chandigarh", "indore", "lucknow", "kochi", "surat", "nagpur", "coimbatore", "vadodara", "nashik",
    "bhopal", "bhubaneswar", "guwahati", "dehradun", "udaipur", "amritsar", "noida", "gurugram", "goa",
    "mysuru", "visakhapatnam", "ranchi", "raipur", "patna", "ludhiana", "jodhpur", "kanpur", "varanasi",
];

async function main() {
    console.log(`=== NODD MEN Truly Dynamic Self-Learning Test (queries=${QUERY_BUDGET}, snowballMax=${MAX_SNOWBALL_ENQUEUE}) ===`);

    // 1. Load existing handles & admitted Email-Ready creators' bios/captions
    const { existingHandles, admittedCreators } = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
        const cHandles = await tx<{ handle: string }>(`SELECT handle FROM "Creator" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]);
        const qHandles = await tx<{ handle: string }>(`SELECT handle FROM "CreatorHarvestQueue" WHERE "workspaceId" = $1`, [NODD_MEN_WORKSPACE_ID]);
        const admitted = await tx<{ handle: string; publicBio: string | null; instagramInsights: any; category: string | null }>(
            `SELECT handle, "publicBio", "instagramInsights", category
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND "primaryEmail" IS NOT NULL AND "primaryEmail" <> ''
               AND COALESCE(platform, 'instagram') = 'instagram'`,
            [NODD_MEN_WORKSPACE_ID]
        );
        return {
            existingHandles: new Set([
                ...cHandles.map((r) => normalizePlatformHandle(r.handle)),
                ...qHandles.map((r) => normalizePlatformHandle(r.handle)),
            ]),
            admittedCreators: admitted,
        };
    });

    console.log(`Loaded ${admittedCreators.length} admitted Email-Ready IG creators & ${existingHandles.size} known handles.`);

    // -------------------------------------------------------------------------
    // PART A: FREE @mention CREATOR SNOWBALL (0 Serper credits!)
    // -------------------------------------------------------------------------
    const mentionCounts = new Map<string, { count: number; category: string }>();
    for (const cr of admittedCreators) {
        const texts: string[] = [];
        if (cr.publicBio) texts.push(cr.publicBio);
        const recent = cr.instagramInsights?.recentMedia;
        if (Array.isArray(recent)) {
            for (const m of recent) {
                if (typeof m?.caption === "string") texts.push(m.caption);
            }
        }
        const combined = texts.join("\n");
        const selfHandle = normalizePlatformHandle(cr.handle);
        // Extract @mentions (not emails!)
        const matches = combined.match(/(?<![A-Za-z0-9._%+-])@([A-Za-z0-9._]{3,28})\b/g) || [];
        for (const raw of matches) {
            const h = normalizePlatformHandle(raw);
            if (!h || h === selfHandle || existingHandles.has(h)) continue;
            if (BRAND_MENTION_BLOCK.test(h) || BRAND_SUBSTR_BLOCK.test(h)) continue;
            if (/^\d+$/.test(h)) continue;
            const prev = mentionCounts.get(h);
            mentionCounts.set(h, {
                count: (prev?.count || 0) + 1,
                category: prev?.category || cr.category || "Lifestyle",
            });
        }
    }

    // Prioritize peer handles mentioned multiple times first, then unique peer mentions
    const snowballCandidates = Array.from(mentionCounts.entries())
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, MAX_SNOWBALL_ENQUEUE);

    let snowballEnqueued = 0;
    if (snowballCandidates.length > 0) {
        await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
            for (const [handle, info] of snowballCandidates) {
                if (existingHandles.has(handle)) continue;
                existingHandles.add(handle);
                await tx(
                    `INSERT INTO "CreatorHarvestQueue" (
                        "id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory",
                        "status", "followersCount", "hasEmail", "errorMsg", "createdAt", "updatedAt"
                     ) VALUES ($1, $2, $3, $4, 2, $5, 'PENDING', 0, false, $6, NOW(), NOW())
                     ON CONFLICT DO NOTHING`,
                    [
                        `chq_${crypto.randomBytes(8).toString("hex")}`,
                        NODD_MEN_WORKSPACE_ID,
                        handle,
                        `mention_snowball:free`,
                        info.category,
                        JSON.stringify({ nicheHint: info.category, archetype: "mention_snowball", mentionCount: info.count }),
                    ]
                );
                snowballEnqueued++;
            }
        });
    }
    console.log(`\n[Part A — FREE @mention Snowball] Found ${mentionCounts.size} unique peer @mentions → Enqueued +${snowballEnqueued} handles for $0 (0 Serper credits)!`);

    // -------------------------------------------------------------------------
    // PART B: REAL BIO-PHRASE MINING FROM ADMITTED EMAIL-READY CREATORS
    // -------------------------------------------------------------------------
    const bigramCounts = new Map<string, number>();
    for (const cr of admittedCreators) {
        if (!cr.publicBio) continue;
        const cleaned = cr.publicBio
            .toLowerCase()
            .replace(/https?:\/\/\S+/g, " ")
            .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g, " ")
            .replace(/@[a-z0-9._]+/g, " ")
            .replace(/[^a-z\s]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        const words = cleaned.split(" ").filter((w) => w.length >= 3 && w.length <= 18 && !STOP_WORDS.has(w));
        const seenInBio = new Set<string>();
        for (let i = 0; i < words.length - 1; i++) {
            const bg = `${words[i]} ${words[i + 1]}`;
            if (words[i] === words[i + 1] || seenInBio.has(bg)) continue;
            seenInBio.add(bg);
            bigramCounts.set(bg, (bigramCounts.get(bg) || 0) + 1);
        }
    }

    const minedPhrases = Array.from(bigramCounts.entries())
        .filter(([phrase, cnt]) => {
            if (cnt < 4) return false;
            const [w1, w2] = phrase.split(" ");
            return TARGET_NICHE_ANCHOR_WORDS.has(w1) || TARGET_NICHE_ANCHOR_WORDS.has(w2);
        })
        .sort((a, b) => b[1] - a[1])
        .slice(0, 60)
        .map(([phrase, freq]) => ({
            phrase,
            freq,
            queries: 0,
            newHandles: 0,
            snippetEmails: 0,
            consecutiveZero: 0,
            retired: false,
            cityIdx: 0,
        }));

    console.log(`\n[Part B — Real Bio-Phrase Mining] Top 15 mined phrases from your ${admittedCreators.length} Email-Ready creators:`);
    console.table(minedPhrases.slice(0, 15).map((p) => ({ phrase: p.phrase, bio_occurrences: p.freq })));

    // -------------------------------------------------------------------------
    // PART C: 100-CREDIT ADAPTIVE BANDIT TEST WITH AUTO-YIELD GUARD
    // -------------------------------------------------------------------------
    const rotator = new SerperKeyRotator();
    if (rotator.activeCount() === 0) {
        console.error("No active Serper keys!");
        process.exit(1);
    }

    let queriesRun = 0;
    let totalEnqueued = 0;
    let totalSnippetEmails = 0;
    let cursorIdx = 0;

    for (let i = 0; i < QUERY_BUDGET; i++) {
        // Pick next active (non-retired) mined phrase, preferring proven winners after initial exploration
        const active = minedPhrases.filter((p) => !p.retired);
        if (active.length === 0) break;

        let chosen = active[cursorIdx % active.length];
        // After first 25 exploration queries, 60% exploit top EMAIL-YIELD phrases (snippetEmails/credit), 40% explore
        if (i >= 25 && i % 5 !== 0) {
            const winners = active
                .filter((p) => p.queries >= 1 && (p.snippetEmails / p.queries >= 0.4 || p.newHandles / p.queries >= 1.2))
                .sort((a, b) => (b.snippetEmails * 2 + b.newHandles) / b.queries - (a.snippetEmails * 2 + a.newHandles) / a.queries);
            if (winners.length > 0) {
                chosen = winners[i % Math.min(winners.length, 10)];
            }
        }
        cursorIdx++;

        const city = TEST_CITIES[chosen.cityIdx % TEST_CITIES.length];
        chosen.cityIdx++;
        const q = `Instagram photos and videos ${chosen.phrase} ${city} gmail`;

        const res = await rotator.search("search", { q, gl: "in", num: 20, page: 1 });
        if (res.allExhausted) break;
        if (!res.ok) continue;

        queriesRun++;
        chosen.queries++;

        const discovered = parseSerperOrganicResults(res.data, {
            nicheHint: "DynamicBioMined",
            cityHint: city,
            archetype: "email_footprint",
        });

        let newlyAdded = 0;
        let newlyEmails = 0;
        if (discovered.length > 0) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                for (const item of discovered) {
                    if (existingHandles.has(item.handle)) continue;
                    if (OFF_NICHE_HANDLE_RE.test(item.handle)) continue;
                    existingHandles.add(item.handle);
                    if (item.snippetEmail) newlyEmails++;
                    await tx(
                        `INSERT INTO "CreatorHarvestQueue" (
                            "id", "workspaceId", "handle", "seedHandle", "depth", "targetCategory",
                            "status", "followersCount", "hasEmail", "errorMsg", "createdAt", "updatedAt"
                         ) VALUES ($1, $2, $3, $4, 1, $5, 'PENDING', 0, $6, $7, NOW(), NOW())
                         ON CONFLICT DO NOTHING`,
                        [
                            `chq_${crypto.randomBytes(8).toString("hex")}`,
                            NODD_MEN_WORKSPACE_ID,
                            item.handle,
                            `dynamic_v2:${chosen.phrase}`.slice(0, 80),
                            "Lifestyle",
                            Boolean(item.snippetEmail),
                            JSON.stringify({
                                snippetEmail: item.snippetEmail,
                                snippetPhone: item.snippetPhone,
                                snippetBioLink: item.snippetBioLink,
                                cityHint: city,
                                nicheHint: chosen.phrase,
                                archetype: "dynamic_bio_mined",
                            }),
                        ]
                    );
                    newlyAdded++;
                }
            });
        }

        chosen.newHandles += newlyAdded;
        chosen.snippetEmails += newlyEmails;
        totalEnqueued += newlyAdded;
        totalSnippetEmails += newlyEmails;

        // Auto-Yield Guard: retire dead phrases automatically!
        if (newlyAdded === 0) {
            chosen.consecutiveZero++;
        } else {
            chosen.consecutiveZero = 0;
        }
        if (chosen.consecutiveZero >= 2 || (chosen.queries >= 3 && chosen.newHandles / chosen.queries < 0.6)) {
            chosen.retired = true;
        }

        if (queriesRun % 20 === 0 || i === QUERY_BUDGET - 1) {
            const retiredCount = minedPhrases.filter((p) => p.retired).length;
            console.log(
                `[DynamicTest] ${queriesRun}/${QUERY_BUDGET} queries | +${totalEnqueued} queued (${(totalEnqueued / queriesRun).toFixed(2)}/cr) | snippetEmails=${totalSnippetEmails} | autoRetired=${retiredCount}`
            );
        }
        await new Promise((r) => setTimeout(r, 250));
    }

    const topWinners = minedPhrases
        .filter((p) => p.queries > 0)
        .sort((a, b) => b.newHandles / b.queries - a.newHandles / a.queries)
        .slice(0, 10)
        .map((p) => ({
            phrase: p.phrase,
            queries: p.queries,
            newHandles: p.newHandles,
            perCredit: Number((p.newHandles / p.queries).toFixed(2)),
            emails: p.snippetEmails,
            retired: p.retired,
        }));

    console.log("\n=== TOP WINNING DATA-MINED BIO PHRASES ===");
    console.table(topWinners);
    console.log("\n=== 100-CREDIT DYNAMIC TEST FINAL SUMMARY ===", JSON.stringify({
        freeMentionSnowballFound: mentionCounts.size,
        freeMentionSnowballEnqueued: snowballEnqueued,
        serperQueriesRun: queriesRun,
        serperNewHandlesEnqueued: totalEnqueued,
        serperHandlesPerCredit: Number((totalEnqueued / Math.max(1, queriesRun)).toFixed(2)),
        serperSnippetEmails: totalSnippetEmails,
        serperEmailHitPct: Number(((100 * totalSnippetEmails) / Math.max(1, totalEnqueued)).toFixed(1)),
        phrasesAutoRetired: minedPhrases.filter((p) => p.retired).length,
        totalNewHandlesAddedToQueue: snowballEnqueued + totalEnqueued,
    }, null, 2));
}

main().catch((e) => {
    console.error("DYNAMIC TEST FAILED:", e);
    process.exit(1);
});
