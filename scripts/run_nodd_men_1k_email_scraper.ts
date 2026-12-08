/**
 * NODD MEN 1,000 Valid Non-Generic Email Creator Scraper Loop
 * -----------------------------------------------------------
 * Runs continuously until `org_nodd_men` reaches 1,000 active, unique,
 * verified Indian NODD MEN creators (men's grooming, skincare, menswear,
 * GRWM, hair/beard care, fragrance, fitness, lifestyle, UGC) with a
 * valid, non-generic direct creator email.
 *
 * Engine 1 ($0): YouTube Data API v3 (India regionCode=IN) -> Channel + Video
 *                descriptions -> Instagram handle + Direct Email + Bio-Link Crawl
 * Engine 2 (Remaining Apify credit): Instagram Brand-Tagged + Hashtag Discovery
 *                -> Cookie-Free Profile Hydration -> Strict Email-Only Admission
 */

import * as crypto from "node:crypto";
import { withTenantTransaction } from "../server/pg";
import { inferCityFromText } from "../server/creator_scout";
import {
    NODD_MEN_WORKSPACE_ID,
    buildCanonicalKey,
    discoverBrandTaggedCandidates,
    discoverHashtagReelCandidates,
    evaluateNoddMenFit,
    evaluateStrictIndianResidency,
    extractEmailAndPhoneFromText,
    hydrateProfilesCookieFree,
    ingestBatchIntoWorkspace,
    isValidNonGenericCreatorEmail,
    normalizePlatformHandle,
    sanitizeEmail,
} from "../server/nodd_discovery_pipeline";

const TARGET_COUNT = Number(process.argv.find((a) => a.startsWith("--target="))?.split("=")[1] || 1000);
const YT_KEY = String(process.env.YOUTUBE_API_KEY || "").trim();

const FOREIGN_YT_COUNTRIES = new Set([
    "US", "GB", "CA", "AU", "PK", "BD", "AE", "SA", "ID", "MY", "PH", "SG",
    "DE", "FR", "ES", "IT", "BR", "MX", "JP", "KR", "NG", "ZA", "TR", "EG",
    "LK", "NP", "NL", "SE", "NO", "PL", "RU", "UA", "TH", "VN", "NZ", "IE",
]);

const YT_NODD_MEN_QUERIES = [
    // Men's Grooming & Beard/Hair
    "mens grooming routine india",
    "best beard oil india review",
    "mens hair styling india",
    "mens grooming products india",
    "beard grooming tips hindi",
    "best trimmer for men india",
    "hair care routine men india",
    "hair fall solution men hindi",
    "mens glow up india",
    "college boys grooming india",
    "grooming tips for indian men",
    "hair wax review india",
    "beard growth tips hindi",
    "mens haircut style india",
    // Men's Skincare
    "mens skincare routine india",
    "best face wash for men india",
    "sunscreen for men india",
    "minimalist skincare review india",
    "derma co review hindi",
    "acne skincare routine men india",
    "oily skin care routine men hindi",
    "indian skincare routine for men",
    "de tan face pack men india",
    "vitamin c serum review india",
    "salicylic acid face wash india",
    "cetaphil vs minimalist india",
    "night skincare routine men india",
    "morning skincare routine men india",
    // Menswear, Fashion & GRWM
    "mens fashion india haul",
    "snitch haul india",
    "myntra mens fashion haul",
    "mens grwm india",
    "indian menswear styling tips",
    "mens outfit ideas india",
    "zudio mens haul india",
    "h&m mens haul india",
    "ajio mens haul india",
    "streetwear fashion india men",
    "old money outfit men india",
    "mens festive wear india",
    "wedding outfit ideas men india",
    "budget mens fashion india",
    "college outfit ideas men india",
    "summer outfit ideas men india",
    "winter fashion men india",
    "mens sneakers review india",
    "mens watches under 5000 india",
    // Fragrance / Perfume
    "best perfumes for men india",
    "bella vita perfume review india",
    "budget perfumes for men india",
    "attar and perfume review india",
    "wild stone vs beardo perfume",
    // Men's Fitness, Self-Care & Lifestyle
    "mens fitness routine india",
    "whey protein review india",
    "muscleblaze review hindi",
    "natural bodybuilding india vlog",
    "mens lifestyle vlog india",
    "day in the life indian creator",
    "mens self improvement hindi",
    "amazon finds for men india",
    "mens essentials india",
    "ugccreator india skincare",
    "skincare ugc portfolio india",
    "pr unboxing skincare india",
    "nykaa man haul india",
    "man matters review india",
    "beardo products review hindi",
    "ustraa products review india",
    "the man company review india",
    "bombay shaving company review",
    "plum skincare review india",
    "foxtale skincare review india",
    "dot and key review india",
    "hyphen skincare review india",
];

const IG_URL_RE = /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9_.]{3,30})(?:[/?#]|$)/i;
const BIO_LINK_RE =
    /(?:https?:\/\/)?(?:linktr\.ee|beacons\.ai|bio\.link|linkin\.bio|taplink\.cc|campsite\.bio|wishlink\.com|cosmofeed\.com)\/[A-Za-z0-9_.\-/]+/i;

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

async function crawlLinkForEmail(url: string): Promise<string | null> {
    const full = url.startsWith("http") ? url : `https://${url}`;
    try {
        const res = await fetch(full, {
            headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36" },
            signal: AbortSignal.timeout(6000),
            redirect: "follow",
        });
        if (!res.ok) return null;
        const html = (await res.text()).slice(0, 180_000).replace(/\\u0040/g, "@").replace(/\\\//g, "/");
        return extractEmailAndPhoneFromText(html).email;
    } catch {
        return null;
    }
}

async function runYoutubeEngine(targetCount: number): Promise<{ admitted: number; quotaExhausted: boolean }> {
    if (!YT_KEY) {
        console.log("[YT-Engine] Missing YOUTUBE_API_KEY, skipping.");
        return { admitted: 0, quotaExhausted: true };
    }

    const existing = await getExistingSets();
    const seenChannelIds = new Set<string>();
    let totalAdmitted = 0;
    let quotaExhausted = false;
    const batchId = `dbatch_yt1k_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `INSERT INTO "DiscoveryBatch" (
                "id", "workspaceId", "channel", "sourceList", "actorId", "costUsd",
                "recordsIn", "recordsOut", "incompleteCount", "status", "createdAt"
             ) VALUES ($1, $2, 'youtube_crosslink', $3::jsonb, 'youtube-data-api-v3', 0, 0, 0, 0, 'RUNNING', NOW())`,
            [batchId, NODD_MEN_WORKSPACE_ID, JSON.stringify(YT_NODD_MEN_QUERIES.slice(0, 20))]
        )
    );

    let totalScannedChannels = 0;

    for (let qi = 0; qi < YT_NODD_MEN_QUERIES.length; qi++) {
        const currentCount = await getCurrentValidCount();
        if (currentCount >= targetCount) {
            console.log(`[YT-Engine] Target reached! org_nodd_men now has ${currentCount}/${targetCount} valid-email creators.`);
            break;
        }

        const q = YT_NODD_MEN_QUERIES[qi];
        const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&regionCode=IN&relevanceLanguage=en&maxResults=50&q=${encodeURIComponent(q)}&key=${encodeURIComponent(YT_KEY)}`;
        const sRes = await fetch(searchUrl, { signal: AbortSignal.timeout(15000) }).catch(() => null);
        if (!sRes || sRes.status === 403 || sRes.status === 429) {
            const errTxt = sRes ? await sRes.text().catch(() => "") : "network";
            console.log(`[YT-Engine] Stopping on query #${qi + 1} (${q}): HTTP ${sRes?.status} ${errTxt.slice(0, 120)}`);
            quotaExhausted = true;
            break;
        }
        if (!sRes.ok) continue;

        const sData: any = await sRes.json();
        const items: any[] = Array.isArray(sData?.items) ? sData.items : [];
        const newVideoIds: string[] = [];
        const newChannelIds: string[] = [];
        const channelToVideoIds = new Map<string, string[]>();

        for (const it of items) {
            const chId = it?.snippet?.channelId;
            const vidId = it?.id?.videoId;
            if (!chId || seenChannelIds.has(chId)) continue;
            seenChannelIds.add(chId);
            newChannelIds.push(chId);
            if (vidId) {
                newVideoIds.push(vidId);
                channelToVideoIds.set(chId, [vidId]);
            }
        }
        if (newChannelIds.length === 0) continue;

        // Fetch full channel snippets + statistics (1 unit for up to 50 channels!)
        const chUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(newChannelIds.slice(0, 50).join(","))}&key=${encodeURIComponent(YT_KEY)}`;
        const chRes = await fetch(chUrl, { signal: AbortSignal.timeout(15000) }).catch(() => null);
        if (!chRes || !chRes.ok) continue;
        const chData: any = await chRes.json();
        const channels: any[] = Array.isArray(chData?.items) ? chData.items : [];

        // Fetch full video descriptions (1 unit for up to 50 videos — rich source of emails + IG links!)
        const vidDescByChannel = new Map<string, string>();
        if (newVideoIds.length > 0) {
            const vUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(newVideoIds.slice(0, 50).join(","))}&key=${encodeURIComponent(YT_KEY)}`;
            const vRes = await fetch(vUrl, { signal: AbortSignal.timeout(15000) }).catch(() => null);
            if (vRes && vRes.ok) {
                const vData: any = await vRes.json();
                for (const v of vData?.items || []) {
                    const cid = v?.snippet?.channelId;
                    const desc = String(v?.snippet?.description || "");
                    if (cid && desc) {
                        vidDescByChannel.set(cid, (vidDescByChannel.get(cid) || "") + "\n" + desc);
                    }
                }
            }
        }

        const toInsert: any[] = [];
        totalScannedChannels += channels.length;

        for (const ch of channels) {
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

            // Extract email from channel desc -> video desc -> bio link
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

            // Extract Instagram handle if linked, else YouTube customUrl
            const igMatch = combinedBlob.match(IG_URL_RE);
            const rawIg = igMatch?.[1] && !["p", "reel", "reels", "explore", "stories", "tv"].includes(igMatch[1].toLowerCase())
                ? normalizePlatformHandle(igMatch[1])
                : null;
            const ytHandle = normalizePlatformHandle(String(snippet.customUrl || title.replace(/\s+/g, "")));
            const handleSlug = rawIg || ytHandle;
            if (!handleSlug || handleSlug.length < 3) continue;

            const canon = buildCanonicalKey(handleSlug);
            if (existing.handles.has(canon)) continue;

            const profStub = {
                platformHandle: handleSlug,
                fullName: title,
                biography: `${chDesc.slice(0, 400)} ${vidDesc.slice(0, 400)}`,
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
                sourceTag: q,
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
                sourceTag: q,
                ytChannelId: ch.id,
                ytHandle: snippet.customUrl || null,
            });
        }

        if (toInsert.length > 0) {
            await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
                for (const item of toInsert) {
                    const creatorId = `crt_${crypto.randomBytes(8).toString("hex")}`;
                    const intakeToken = `tok_${crypto.randomBytes(10).toString("hex")}`;
                    const atHandle = `@${item.handleSlug}`;
                    const insightsJson = JSON.stringify({
                        indianConfidence: item.indianConfidence,
                        source: "nodd_yt_v3_pipeline",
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
                            $23::jsonb, 'NODD MEN YouTube+IG Pipeline', NOW(), NOW()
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

        const nowTotal = await getCurrentValidCount();
        console.log(
            `[YT-Engine] Q${qi + 1}/${YT_NODD_MEN_QUERIES.length} "${q}" -> +${toInsert.length} admitted | org_nodd_men total=${nowTotal}/${targetCount}`
        );
    }

    await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx(
            `UPDATE "DiscoveryBatch"
             SET "recordsIn" = $1, "recordsOut" = $2, "status" = 'COMPLETED', "completedAt" = NOW()
             WHERE "id" = $3`,
            [totalScannedChannels, totalAdmitted, batchId]
        )
    );

    return { admitted: totalAdmitted, quotaExhausted };
}

async function runApifyBonusWave(targetCount: number): Promise<number> {
    const cur = await getCurrentValidCount();
    if (cur >= targetCount) return 0;

    // Check remaining Apify credit first
    const token = String(process.env.APIFY_API_TOKEN || "").trim();
    if (!token) return 0;
    const limRes = await fetch(`https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(token)}`).catch(() => null);
    if (!limRes || !limRes.ok) return 0;
    const lim: any = await limRes.json();
    const remaining = (lim?.data?.limits?.maxMonthlyUsageUsd ?? 0) - (lim?.data?.current?.monthlyUsageUsd ?? 0);
    if (remaining < 0.45) {
        console.log(`[Apify-Wave] Skipping: remaining credit is $${remaining.toFixed(2)}.`);
        return 0;
    }

    console.log(`\n[Apify-Wave] Remaining credit $${remaining.toFixed(2)} — running fresh Indian Men's brands + hashtags (email-only)...`);
    const freshBrands = ["minimalist__", "letshyphen", "bewakoofofficial", "thesouledstore", "muscleblaze", "bellavita.official"];
    const freshTags = ["mensskincare", "indianmensfashion", "mensstyleindia", "beardcareindia", "menshairstyleindia"];

    const bDisc = await discoverBrandTaggedCandidates(freshBrands, 40).catch(() => ({ candidates: [], runId: null, costUsd: 0 }));
    const hDisc = await discoverHashtagReelCandidates(freshTags, 40).catch(() => ({ candidates: [], runId: null, costUsd: 0 }));

    const existing = await getExistingSets();
    const freshMap = new Map<string, any>();
    for (const c of [...bDisc.candidates, ...hDisc.candidates]) {
        if (!existing.handles.has(c.canonicalKey) && !freshMap.has(c.canonicalKey)) {
            freshMap.set(c.canonicalKey, c);
        }
    }
    const maxHydrate = Math.min(200, Math.floor((remaining - 0.35) / 0.0045));
    const batch = Array.from(freshMap.values()).slice(0, Math.max(40, maxHydrate));
    if (batch.length === 0) return 0;

    const { hydrated, incompleteHandles, totalCostUsd } = await hydrateProfilesCookieFree(
        batch.map((c) => c.platformHandle),
        80
    );
    const res = await ingestBatchIntoWorkspace({
        workspaceId: NODD_MEN_WORKSPACE_ID,
        channel: "brand_tagged",
        sourceList: [...freshBrands, ...freshTags.map((t) => `#${t}`)],
        actorId: "apify~instagram-tagged+hashtag+profile",
        actorRunId: bDisc.runId || hDisc.runId,
        costUsd: bDisc.costUsd + hDisc.costUsd + totalCostUsd,
        candidates: batch,
        hydratedMap: hydrated,
        incompleteHandles,
        minFollowers: 3000,
        requireEmail: true,
    });
    console.log(`[Apify-Wave] Admitted +${res.admitted} valid-email creators (rejected=${res.rejected})`);
    return res.admitted;
}

async function main() {
    const startCount = await getCurrentValidCount();
    console.log(`=== NODD MEN 1K Valid Non-Generic Email Scraper ===`);
    console.log(`Starting org_nodd_men valid-email count: ${startCount} / ${TARGET_COUNT}`);

    const ytRes = await runYoutubeEngine(TARGET_COUNT);
    const afterYt = await getCurrentValidCount();
    console.log(`\nAfter Engine 1 (YouTube $0): ${afterYt} / ${TARGET_COUNT} (+${ytRes.admitted}, quotaExhausted=${ytRes.quotaExhausted})`);

    let apifyAdded = 0;
    if (afterYt < TARGET_COUNT) {
        apifyAdded = await runApifyBonusWave(TARGET_COUNT);
    }

    const finalCount = await getCurrentValidCount();
    console.log(`\n=== FINAL NODD MEN 1K SCRAPER SUMMARY ===`);
    console.log(
        JSON.stringify(
            {
                startCount,
                addedFromYoutubeFree: ytRes.admitted,
                addedFromApifyBonus: apifyAdded,
                finalValidNonGenericEmailCount: finalCount,
                targetCount: TARGET_COUNT,
                remainingToTarget: Math.max(0, TARGET_COUNT - finalCount),
                youtubeQuotaExhausted: ytRes.quotaExhausted,
            },
            null,
            2
        )
    );
    process.exit(0);
}

main().catch((e) => {
    console.error("SCRAPER FAILED:", e);
    process.exit(1);
});
