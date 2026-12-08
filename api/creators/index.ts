import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveToken } from "../../server/auth";
import { pgQuery, withTenantTransaction } from "../../server/pg";
import {
    searchCreators,
    getCreatorFacets,
    getCreatorById,
    getCreatorByIntakeToken,
    saveCreatorIntake,
    getCreatorTemplates,
    saveCreatorTemplate,
    deleteCreatorTemplate,
} from "../../server/creators";
import {
    listCreatorCampaigns,
    getCreatorCampaignById,
    createCreatorCampaign,
    updateCreatorCampaign,
    deleteCreatorCampaign,
} from "../../server/creator_campaigns";
import {
    lookupAndSyncInstagramProfile,
    getInstagramOAuthConfig,
    completeInstagramOAuthCallback,
} from "../../server/instagram_graph";
import {
    scoutAndAutoStoreCreator,
    discoverCreatorsByBrandOrKeyword,
    discoverCandidateCreatorsFast,
    discoverSimilarLookalikeHandles,
    resolveCreatorYouTubeChannelFree,
    analyzeCreatorBioAndCaptionsWithLlm,
    searchDatabaseBrands,
} from "../../server/creator_scout";
import {
    getHarvestQueueStatus,
    getHarvestTreeView,
    enqueueSeedAndLookalikes,
    autoExpandNextSeedInTree,
    processHarvestQueueBatch,
    resetHarvestQueue,
    deleteHarvestBranch,
} from "../../server/harvest_queue";

const avatarCache = new Map<string, { buf: Buffer; type: string }>();

function sendJson(res: ServerResponse, status: number, data: any) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Workspace-Id, X-Organization-Id",
    });
    res.end(JSON.stringify(data));
}

function resolveRequestWorkspaceId(req: IncomingMessage, url: URL, body?: any): string {
    const raw = String(
        req.headers["x-workspace-id"] ||
        req.headers["x-organization-id"] ||
        body?.workspaceId ||
        url.searchParams.get("workspaceId") ||
        "org_troops_outreach"
    ).trim();
    if (!raw || raw === "org_tbm_main" || raw === "team_tbm_main" || raw === "team_troops_outreach") {
        return "org_troops_outreach";
    }
    return raw.startsWith("team_") ? raw.replace(/^team_/, "org_") : raw;
}

function escapeHtml(str: string): string {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function parseBody(req: IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch {
                resolve({});
            }
        });
    });
}

export default async function creatorsHandler(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Workspace-Id, X-Organization-Id",
        });
        res.end();
        return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method?.toUpperCase() || "GET";

    try {
        // Protect internal /api/creators endpoints so any authenticated team member can access them.
        // External creator intake form routes (/api/creator/intake/:token, /api/creator/intake/new/submit, etc.) remain public.
        const isPublicIntakeRoute =
            pathname.startsWith("/api/creator/intake") ||
            pathname.startsWith("/api/v1/creator/intake") ||
            pathname === "/api/creators/intake";
        if (!isPublicIntakeRoute) {
            const authHeader = req.headers.authorization || "";
            const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
                ? authHeader.slice(7).trim()
                : "";
            const caller = await resolveToken(bearerToken || undefined);
            if (!caller) {
                return sendJson(res, 401, {
                    error: "unauthorized",
                    message: "Please sign in to access Creator Scouting & Database.",
                });
            }
        }

        // 0a. Fast Phase-1 Candidate Discovery Endpoint (/api/creators/scout/discover)
        if ((pathname === "/api/creators/scout/discover" || pathname === "/api/v1/creators/scout/discover") && method === "POST") {
            const body = await parseBody(req);
            const fastRes = await discoverCandidateCreatorsFast({
                brand: body.brand,
                keyword: body.keyword,
                category: body.category,
                city: body.city,
                searchEngine: body.searchEngine || "both",
                limit: Number(body.limit) || 18,
            });
            return sendJson(res, 200, {
                status: "ok",
                ...fastRes,
            });
        }

        // 0a-2. Engine 1: Lookalike / Similar Creators Graph Expansion (/api/creators/scout/similar)
        if ((pathname === "/api/creators/scout/similar" || pathname === "/api/v1/creators/scout/similar") && method === "POST") {
            const body = await parseBody(req);
            const seedHandle = body.handle || body.seedHandle || "";
            const limit = Math.min(Math.max(Number(body.limit) || 15, 1), 51);
            const simRes = await discoverSimilarLookalikeHandles(seedHandle, limit);
            return sendJson(res, 200, {
                status: "ok",
                ...simRes,
            });
        }

        // 0. Live Creator Scout & Harvester Endpoint (/api/creators/scout)
        if (pathname === "/api/creators/scout" || pathname === "/api/v1/creators/scout") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;

            if (method === "POST") {
                const body = await parseBody(req);
                const singleInput = body.input || body.handle || body.url || "";
                const urls: string[] = Array.isArray(body.urls)
                    ? body.urls
                    : typeof body.urls === "string"
                        ? body.urls.split(/[\r\n,]+/).map((s: string) => s.trim()).filter(Boolean)
                        : [];

                if (singleInput && urls.length === 0 && !body.brand && !body.keyword) {
                    const result = await scoutAndAutoStoreCreator(String(singleInput), {
                        workspaceId,
                        category: body.category,
                        brand: body.brand,
                        forceRefresh: true,
                        appOrigin,
                    });
                    if (!result) {
                        return sendJson(res, 404, {
                            status: "error",
                            message: "Could not resolve an Instagram handle or profile from the provided input.",
                        });
                    }
                    return sendJson(res, 200, {
                        status: "ok",
                        creators: [result],
                        newlyScoutedCount: result.isNewInDb ? 1 : 0,
                        emailReadyCount: result.primaryEmail ? 1 : 0,
                    });
                }

                const discovered = await discoverCreatorsByBrandOrKeyword({
                    brand: body.brand,
                    keyword: body.keyword,
                    category: body.category,
                    searchEngine: body.searchEngine || "both",
                    urls: singleInput ? [singleInput, ...urls] : urls,
                    limit: Number(body.limit) || 15,
                    workspaceId,
                    appOrigin,
                });

                return sendJson(res, 200, {
                    status: "ok",
                    ...discovered,
                });
            }
        }

        // 0b. Live Contacts DB & Creator DB Brand Search Endpoint (/api/creators/brands?q=...)
        if (pathname === "/api/creators/brands" || pathname === "/api/v1/creators/brands") {
            const q = url.searchParams.get("q") || "";
            const limit = Number(url.searchParams.get("limit")) || 25;
            const brands = await searchDatabaseBrands(q, limit);
            return sendJson(res, 200, { brands });
        }

        // 0c. BFS Tree Harvest Queue Endpoints (/api/creators/harvest/status | /daily-progress | /tree | /seed | /expand-next | /tick | /reset)
        if (pathname === "/api/creators/harvest/status" || pathname === "/api/v1/creators/harvest/status") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            const status = await withTenantTransaction(workspaceId, (txQuery) =>
                getHarvestQueueStatus(workspaceId, txQuery)
            );
            return sendJson(res, 200, status);
        }

        if (pathname === "/api/creators/harvest/daily-progress" || pathname === "/api/v1/creators/harvest/daily-progress") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            const rangeDays = Math.min(Math.max(Number(url.searchParams.get("days")) || 7, 1), 90);
            const categoryFilter = (url.searchParams.get("category") || "").trim();
            const catParam = [categoryFilter];
            const isNoddMen = workspaceId === "org_nodd_men";
            const emailDomainSql = isNoddMen
                ? `LOWER(COALESCE("senderEmail", '')) LIKE '%nodd%'`
                : `(LOWER(COALESCE("senderEmail", '')) LIKE '%tbmtroop%' OR LOWER(COALESCE("senderEmail", '')) LIKE '%troop%')`;
            const eventDomainSql = isNoddMen
                ? `LOWER(COALESCE("fromEmail", '')) LIKE '%nodd%'`
                : `(LOWER(COALESCE("fromEmail", '')) LIKE '%tbmtroop%' OR LOWER(COALESCE("fromEmail", '')) LIKE '%troop%')`;

            const [
                status,
                todayStatsRes,
                hourlyRes,
                categoriesRes,
                recentRes,
                seedsRes,
                dbTotalsRes,
                tiersRes,
                citiesRes,
                langsRes,
                agenciesRes,
                emailMsgRes,
                emailEventRes,
                formFunnelRes,
            ] = await withTenantTransaction(workspaceId, async (txQuery) => Promise.all([
                getHarvestQueueStatus(workspaceId, txQuery),
                txQuery<any>(`
                    SELECT
                        COUNT(*) FILTER (WHERE NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata'))::int AS hydrated_24h,
                        COUNT(*) FILTER (WHERE "createdAt" AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata'))::int AS new_24h,
                        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - ($2 || ' days')::interval)::int AS new_range,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND "createdAt" AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata'))::int AS india_new_today,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND "createdAt" >= NOW() - ($2 || ' days')::interval)::int AS india_new_range,
                        COUNT(*) FILTER (WHERE NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz >= NOW() - INTERVAL '1 hour')::int AS hydrated_1h,
                        COUNT(*) FILTER (WHERE NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AND COALESCE("primaryEmail", '') <> '')::int AS emails_24h,
                        COUNT(*) FILTER (WHERE NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AND COALESCE("instagramInsights"->>'youtubeChannelUrl', '') <> '')::int AS yt_24h,
                        COUNT(*) FILTER (WHERE NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz AT TIME ZONE 'Asia/Kolkata' >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AND "indiaSignal" = true)::int AS india_24h
                    FROM "Creator"
                    WHERE ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                `, [categoryFilter, String(rangeDays)]),
                txQuery<any>(`
                    SELECT
                        to_char(date_trunc('hour', NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz), 'HH24:00') AS hour_label,
                        date_trunc('hour', NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz) AS hour_ts,
                        COUNT(*)::int AS count
                    FROM "Creator"
                    WHERE COALESCE("instagramInsights"->>'syncedAt', '') <> ''
                      AND NULLIF("instagramInsights"->>'syncedAt', '')::timestamptz >= NOW() - INTERVAL '18 hours'
                      AND ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                    GROUP BY 1, 2
                    ORDER BY 2 ASC
                `, catParam),
                txQuery<any>(`
                    SELECT
                        COALESCE(NULLIF(TRIM("category"), ''), 'Lifestyle') AS category,
                        COUNT(*)::int AS count,
                        COUNT(*) FILTER (WHERE COALESCE("primaryEmail", '') <> '')::int AS email_ready,
                        COUNT(*) FILTER (WHERE COALESCE("instagramInsights"->>'youtubeChannelUrl', '') <> '')::int AS yt_linked
                    FROM "Creator"
                    WHERE "indiaSignal" = true
                    GROUP BY 1
                    ORDER BY 2 DESC
                    LIMIT 16
                `),
                txQuery<any>(`
                    SELECT
                        "id", "handle", "fullName", "avatarUrl", "profileUrl",
                        "followersCount", "followersRaw", "category", "city",
                        "primaryEmail", "whatsappNumber", "indiaSignal",
                        "instagramInsights"->>'youtubeChannelUrl' AS "youtubeUrl",
                        "instagramInsights"->>'youtubeSubscribersRaw' AS "youtubeSubs",
                        "instagramInsights"->>'engagementRatePct' AS "erPct",
                        "updatedAt"
                    FROM "Creator"
                    WHERE ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                    ORDER BY "updatedAt" DESC NULLS LAST
                    LIMIT 14
                `, catParam),
                txQuery<any>(`
                    SELECT
                        "seedHandle",
                        COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE "status" = 'COMPLETED')::int AS completed,
                        COUNT(*) FILTER (WHERE "status" IN ('PENDING', 'PROCESSING'))::int AS pending,
                        COUNT(*) FILTER (WHERE "status" LIKE 'SKIPPED%' OR "status" = 'FAILED')::int AS skipped,
                        MAX("updatedAt") AS last_active
                    FROM "CreatorHarvestQueue"
                    WHERE COALESCE("seedHandle", '') <> ''
                    GROUP BY "seedHandle"
                    ORDER BY MAX("updatedAt") DESC
                    LIMIT 12
                `).catch(() => []),
                txQuery<any>(`
                    SELECT
                        COUNT(*)::int AS total_all,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true)::int AS verified_indian,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND COALESCE("primaryEmail", '') <> '')::int AS email_ready,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND (COALESCE("whatsappNumber", '') <> '' OR COALESCE("phone", '') <> ''))::int AS whatsapp_ready,
                        COUNT(*) FILTER (WHERE COALESCE("instagramInsights"->>'youtubeSource', '') = 'youtube_api_v3')::int AS yt_api_v3,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND COALESCE("city", '') <> '')::int AS with_city,
                        COUNT(*) FILTER (WHERE "indiaSignal" = true AND COALESCE("contentDescription", '') <> '')::int AS with_ai_summary,
                        COUNT(*) FILTER (WHERE "intakeStatus" = 'COMPLETED')::int AS enriched_100,
                        COALESCE(SUM("outreachSentCount"), 0)::int AS outreach_sent,
                        COALESCE(SUM("outreachOpenedCount"), 0)::int AS outreach_opened,
                        COALESCE(SUM("outreachRepliedCount"), 0)::int AS outreach_replied
                    FROM "Creator"
                    WHERE ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                `, catParam),
                txQuery<any>(`
                    SELECT
                        CASE
                            WHEN "followersCount" >= 1000000 THEN 'Mega (1M+)'
                            WHEN "followersCount" >= 200000 THEN 'Macro (200K–1M)'
                            WHEN "followersCount" >= 50000 THEN 'Mid (50K–200K)'
                            WHEN "followersCount" >= 10000 THEN 'Micro (10K–50K)'
                            ELSE 'Nano (<10K)'
                        END AS tier,
                        COUNT(*)::int AS count,
                        COUNT(*) FILTER (WHERE COALESCE("primaryEmail", '') <> '')::int AS email_ready
                    FROM "Creator"
                    WHERE "indiaSignal" = true
                      AND ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                    GROUP BY 1
                    ORDER BY MIN("followersCount") ASC
                `, catParam).catch(() => []),
                txQuery<any>(`
                    SELECT
                        TRIM("city") AS city,
                        COUNT(*)::int AS count,
                        COUNT(*) FILTER (WHERE COALESCE("primaryEmail", '') <> '')::int AS email_ready
                    FROM "Creator"
                    WHERE "indiaSignal" = true AND COALESCE(TRIM("city"), '') <> ''
                      AND ($1 = '' OR LOWER(COALESCE("category", '')) = LOWER($1))
                    GROUP BY 1
                    ORDER BY 2 DESC
                    LIMIT 10
                `, catParam).catch(() => []),
                txQuery<any>(`
                    SELECT
                        TRIM(lang) AS language,
                        COUNT(*)::int AS count
                    FROM "Creator", unnest(COALESCE("languages", ARRAY[]::text[])) AS lang
                    WHERE "indiaSignal" = true AND COALESCE(TRIM(lang), '') <> ''
                    GROUP BY 1
                    ORDER BY 2 DESC
                    LIMIT 10
                `).catch(() => []),
                txQuery<any>(`
                    SELECT
                        TRIM("agencyName") AS agency,
                        COUNT(*)::int AS count
                    FROM "Creator"
                    WHERE "indiaSignal" = true AND COALESCE(TRIM("agencyName"), '') <> ''
                    GROUP BY 1
                    ORDER BY 2 DESC
                    LIMIT 8
                `).catch(() => []),
                txQuery<any>(`
                    SELECT
                        COUNT(*) FILTER (WHERE LOWER(COALESCE("direction", 'outbound')) IN ('outbound', 'sent') AND "createdAt" >= NOW() - INTERVAL '24 hours')::int AS sent_24h,
                        COUNT(*) FILTER (WHERE LOWER(COALESCE("direction", 'outbound')) IN ('outbound', 'sent') AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS sent_range,
                        COUNT(*) FILTER (WHERE "bounced" = true AND "createdAt" >= NOW() - INTERVAL '24 hours')::int AS bounced_24h,
                        COUNT(*) FILTER (WHERE "bounced" = true AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS bounced_range,
                        COUNT(*) FILTER (WHERE "replied" = true AND "createdAt" >= NOW() - INTERVAL '24 hours')::int AS replied_24h,
                        COUNT(*) FILTER (WHERE "replied" = true AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS replied_range,
                        COUNT(*) FILTER (WHERE LOWER(COALESCE("direction", 'outbound')) IN ('outbound', 'sent'))::int AS sent_lifetime
                    FROM "EmailMessage"
                    WHERE ${emailDomainSql}
                `, [String(rangeDays)]).catch(() => []),
                txQuery<any>(`
                    SELECT
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) = 'sent' AND ("createdAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS ev_sent_24h,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) = 'sent' AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS ev_sent_range,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) = 'sent')::int AS ev_sent_lifetime,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%open%' AND ("createdAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS opened_24h,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%open%' AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS opened_range,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%bounce%' AND ("createdAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS ev_bounced_24h,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%bounce%' AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS ev_bounced_range,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%repl%' AND ("createdAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS ev_replied_24h,
                        COUNT(DISTINCT COALESCE("leadId", "id")) FILTER (WHERE LOWER(COALESCE("eventType", '')) LIKE '%repl%' AND "createdAt" >= NOW() - ($1 || ' days')::interval)::int AS ev_replied_range
                    FROM "EmailEvent"
                    WHERE ${eventDomainSql}
                `, [String(rangeDays)]).catch(() => []),
                txQuery<any>(`
                    SELECT
                        COUNT(*) FILTER (WHERE "status" = 'INVITATION_SENT')::int AS invites_sent,
                        COUNT(*) FILTER (WHERE "status" IN ('FORM_OPENED', 'PARTIALLY_FILLED', 'COMPLETED') OR "openedAt" IS NOT NULL)::int AS form_opened,
                        COUNT(*) FILTER (WHERE "status" = 'PARTIALLY_FILLED')::int AS form_partial,
                        COUNT(*) FILTER (WHERE "status" = 'COMPLETED' OR "completedAt" IS NOT NULL)::int AS form_filled,
                        COUNT(*) FILTER (WHERE ("openedAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS form_opened_24h,
                        COUNT(*) FILTER (WHERE "openedAt" >= NOW() - ($1 || ' days')::interval)::int AS form_opened_range,
                        COUNT(*) FILTER (WHERE ("firstFilledAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS form_partial_24h,
                        COUNT(*) FILTER (WHERE "firstFilledAt" >= NOW() - ($1 || ' days')::interval)::int AS form_partial_range,
                        COUNT(*) FILTER (WHERE ("completedAt" AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int AS form_filled_24h,
                        COUNT(*) FILTER (WHERE "completedAt" >= NOW() - ($1 || ' days')::interval)::int AS form_filled_range
                    FROM "CreatorCampaignEnrollment"
                    WHERE COALESCE("workspaceId", 'org_troops_outreach') = $2
                `, [String(rangeDays), workspaceId]).catch(() => []),
            ]));

            const t = (Array.isArray(todayStatsRes) ? todayStatsRes[0] : (todayStatsRes as any)?.rows?.[0]) || {};
            const dbt = (Array.isArray(dbTotalsRes) ? dbTotalsRes[0] : (dbTotalsRes as any)?.rows?.[0]) || {};
            const em = (Array.isArray(emailMsgRes) ? emailMsgRes[0] : (emailMsgRes as any)?.rows?.[0]) || {};
            const ee = (Array.isArray(emailEventRes) ? emailEventRes[0] : (emailEventRes as any)?.rows?.[0]) || {};
            const ff = (Array.isArray(formFunnelRes) ? formFunnelRes[0] : (formFunnelRes as any)?.rows?.[0]) || {};
            const asArr = (v: any) => (Array.isArray(v) ? v : Array.isArray(v?.rows) ? v.rows : []);

            const sent24h = Math.max(Number(em.sent_24h || 0), Number(ee.ev_sent_24h || 0));
            const sentRange = Math.max(Number(em.sent_range || 0), Number(ee.ev_sent_range || 0));
            const opened24h = Number(ee.opened_24h || 0);
            const openedRange = Number(ee.opened_range || 0);
            const bounced24h = Math.max(Number(em.bounced_24h || 0), Number(ee.ev_bounced_24h || 0));
            const bouncedRange = Math.max(Number(em.bounced_range || 0), Number(ee.ev_bounced_range || 0));
            const replied24h = Math.max(Number(em.replied_24h || 0), Number(ee.ev_replied_24h || 0));
            const repliedRange = Math.max(Number(em.replied_range || 0), Number(ee.ev_replied_range || 0));
            const formOpenedTotal = Number(ff.form_opened || 0);
            const formPartialTotal = Number(ff.form_partial || 0);
            const formFilledTotal = Number(ff.form_filled || 0);
            const formDenom = Math.max(formOpenedTotal, formFilledTotal);

            return sendJson(res, 200, {
                workspace: "Troops Outreach (tbmtroop.com)",
                rangeDays,
                dailyQuota: status.dailyFreeCapacity || 8640,
                hydrated24h: Number(t.hydrated_24h || 0),
                new24h: Number(t.new_24h || 0),
                newRange: Number(t.new_range || 0),
                indiaNewToday: Number(t.india_new_today || 0),
                indiaNewRange: Number(t.india_new_range || 0),
                hydrated1h: Number(t.hydrated_1h || 0),
                emails24h: Number(t.emails_24h || 0),
                yt24h: Number(t.yt_24h || 0),
                india24h: Number(t.india_24h || 0),
                outreachAndForm: {
                    sentToday: sent24h,
                    sentRange,
                    sentLifetime: Math.max(Number(em.sent_lifetime || 0), Number(ee.ev_sent_lifetime || 0)),
                    openedToday: opened24h,
                    openedRange,
                    openRatePct: sentRange > 0 ? Math.min(100, Number(((openedRange / sentRange) * 100).toFixed(1))) : 0,
                    bouncedToday: bounced24h,
                    bouncedRange,
                    bounceRatePct: sentRange > 0 ? Math.min(100, Number(((bouncedRange / sentRange) * 100).toFixed(1))) : 0,
                    repliedToday: replied24h,
                    repliedRange,
                    replyRatePct: sentRange > 0 ? Math.min(100, Number(((repliedRange / sentRange) * 100).toFixed(1))) : 0,
                    invitesSent: Number(ff.invites_sent || 0),
                    formOpenedTotal,
                    formPartialTotal,
                    formFilledTotal,
                    formOpenedToday: Number(ff.form_opened_24h || 0),
                    formOpenedRange: Number(ff.form_opened_range || 0),
                    formPartialToday: Number(ff.form_partial_24h || 0),
                    formPartialRange: Number(ff.form_partial_range || 0),
                    formFilledToday: Number(ff.form_filled_24h || 0),
                    formFilledRange: Number(ff.form_filled_range || 0),
                    formConversionPct: formDenom > 0 ? Number(((formFilledTotal / formDenom) * 100).toFixed(1)) : 0,
                },
                queue: {
                    pending: status.pending,
                    processing: status.processing,
                    completed: status.completed,
                    skipped: status.skipped,
                    failed: status.failed,
                    lookalikeProvider: status.lookalikeProvider,
                },
                metaTokens: status.metaTokens || [],
                hourlySeries: asArr(hourlyRes),
                categories: asArr(categoriesRes),
                recentCreators: asArr(recentRes),
                activeSeeds: asArr(seedsRes),
                tiers: asArr(tiersRes),
                cities: asArr(citiesRes),
                languages: asArr(langsRes),
                agencies: asArr(agenciesRes),
                dbTotals: {
                    totalAll: Number(dbt.total_all || 0),
                    verifiedIndian: Number(dbt.verified_indian || 0),
                    emailReady: Number(dbt.email_ready || 0),
                    whatsappReady: Number(dbt.whatsapp_ready || 0),
                    ytApiV3: Number(dbt.yt_api_v3 || 0),
                    withCity: Number(dbt.with_city || 0),
                    withAiSummary: Number(dbt.with_ai_summary || 0),
                    enriched100: Number(dbt.enriched_100 || 0),
                    outreachSent: Number(dbt.outreach_sent || 0),
                    outreachOpened: Number(dbt.outreach_opened || 0),
                    outreachReplied: Number(dbt.outreach_replied || 0),
                },
                generatedAt: new Date().toISOString(),
            });
        }

        if (pathname === "/api/creators/harvest/tree" || pathname === "/api/v1/creators/harvest/tree") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            const seedHandle = url.searchParams.get("seedHandle") || undefined;
            const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 500, 1), 2000);
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;
            const tree = await withTenantTransaction(workspaceId, (txQuery) =>
                getHarvestTreeView({ workspaceId, seedHandle, limit, appOrigin, query: txQuery })
            );
            return sendJson(res, 200, tree);
        }

        if ((pathname === "/api/creators/harvest/seed" || pathname === "/api/v1/creators/harvest/seed") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = resolveRequestWorkspaceId(req, url, body);
            const seedInput = String(body.seed || body.handle || body.url || "").trim();
            if (!seedInput) {
                return sendJson(res, 400, { error: "seed_required", message: "Provide an Instagram @handle or Profile URL to seed the tree." });
            }
            const { resSeed, status } = await withTenantTransaction(workspaceId, async (txQuery) => {
                const resSeed = await enqueueSeedAndLookalikes(seedInput, {
                    workspaceId,
                    targetCategory: body.category && body.category !== "all" ? body.category : undefined,
                    depth: typeof body.depth === "number" ? body.depth : 1,
                    limit: Number(body.limit) || 55,
                    query: txQuery,
                });
                const status = await getHarvestQueueStatus(workspaceId, txQuery);
                return { resSeed, status };
            });
            return sendJson(res, 200, { status: "ok", ...resSeed, queue: status });
        }

        if ((pathname === "/api/creators/harvest/expand-next" || pathname === "/api/v1/creators/harvest/expand-next") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = resolveRequestWorkspaceId(req, url, body);
            const { expRes, status } = await withTenantTransaction(workspaceId, async (txQuery) => {
                const expRes = await autoExpandNextSeedInTree({
                    workspaceId,
                    category: body.category && body.category !== "all" ? body.category : undefined,
                    query: txQuery,
                });
                const status = await getHarvestQueueStatus(workspaceId, txQuery);
                return { expRes, status };
            });
            return sendJson(res, 200, { status: "ok", ...expRes, queue: status });
        }

        if ((pathname === "/api/creators/harvest/tick" || pathname === "/api/v1/creators/harvest/tick") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = resolveRequestWorkspaceId(req, url, body);
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;
            const { tickRes, status } = await withTenantTransaction(workspaceId, async (txQuery) => {
                const tickRes = await processHarvestQueueBatch({
                    workspaceId,
                    batchSize: Math.min(Math.max(Number(body.batchSize) || 4, 1), 6),
                    seedHandle: body.seedHandle ? String(body.seedHandle) : undefined,
                    appOrigin,
                    query: txQuery,
                });
                const status = await getHarvestQueueStatus(workspaceId, txQuery);
                return { tickRes, status };
            });
            return sendJson(res, 200, { status: "ok", ...tickRes, queue: status });
        }

        if ((pathname === "/api/creators/harvest/reset" || pathname === "/api/v1/creators/harvest/reset") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = resolveRequestWorkspaceId(req, url, body);
            const status = await withTenantTransaction(workspaceId, (txQuery) => resetHarvestQueue(workspaceId, txQuery));
            return sendJson(res, 200, { status: "ok", queue: status });
        }

        if ((pathname === "/api/creators/harvest/delete-branch" || pathname === "/api/v1/creators/harvest/delete-branch") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const seedHandle = String(body.seedHandle || body.seed || "").trim();
            const status = await deleteHarvestBranch(seedHandle, workspaceId);
            return sendJson(res, 200, { status: "ok", queue: status });
        }

        // 1. Facets Endpoint (RLS-scoped transaction)
        if (pathname === "/api/creators/facets" || pathname === "/api/v1/creators/facets") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            const facets = await withTenantTransaction(workspaceId, (txQuery) =>
                getCreatorFacets(txQuery, workspaceId)
            );
            return sendJson(res, 200, facets);
        }

        // 2. Templates Endpoints (RLS-scoped transaction)
        if (pathname === "/api/creators/templates" || pathname === "/api/v1/creators/templates") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            if (method === "GET") {
                const templates = await withTenantTransaction(workspaceId, (txQuery) =>
                    getCreatorTemplates(txQuery, workspaceId)
                );
                return sendJson(res, 200, templates);
            }
            if (method === "POST") {
                const body = await parseBody(req);
                const ws = resolveRequestWorkspaceId(req, url, body);
                const saved = await withTenantTransaction(ws, (txQuery) =>
                    saveCreatorTemplate(txQuery, { ...body, workspaceId: ws })
                );
                return sendJson(res, 200, saved);
            }
        }

        if ((pathname.startsWith("/api/creators/templates/") || pathname.startsWith("/api/v1/creators/templates/")) && method === "DELETE") {
            const id = pathname.split("/").pop();
            const workspaceId = resolveRequestWorkspaceId(req, url);
            if (id) {
                await withTenantTransaction(workspaceId, (txQuery) => deleteCreatorTemplate(txQuery, id));
                return sendJson(res, 200, { success: true });
            }
        }

        // 2b. Native Creator Campaigns Endpoints (/api/creators/campaigns, RLS-scoped)
        if (pathname === "/api/creators/campaigns" || pathname === "/api/v1/creators/campaigns") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            if (method === "GET") {
                const campaigns = await withTenantTransaction(workspaceId, (txQuery) =>
                    listCreatorCampaigns(txQuery, workspaceId)
                );
                return sendJson(res, 200, campaigns);
            }
            if (method === "POST") {
                const body = await parseBody(req);
                const ws = resolveRequestWorkspaceId(req, url, body);
                const campaign = await withTenantTransaction(ws, (txQuery) =>
                    createCreatorCampaign(txQuery, { ...body, workspaceId: ws })
                );
                return sendJson(res, 201, campaign);
            }
        }

        if ((pathname.startsWith("/api/creators/campaigns/") || pathname.startsWith("/api/v1/creators/campaigns/")) && pathname.split("/").length === 5) {
            const campId = pathname.split("/").pop();
            if (campId) {
                if (method === "GET") {
                    const campaign = await getCreatorCampaignById(undefined, campId);
                    if (!campaign) return sendJson(res, 404, { error: "Campaign not found" });
                    return sendJson(res, 200, campaign);
                }
                if (method === "PATCH") {
                    const body = await parseBody(req);
                    const updated = await updateCreatorCampaign(undefined, campId, body);
                    if (!updated) return sendJson(res, 404, { error: "Campaign not found" });
                    return sendJson(res, 200, updated);
                }
                if (method === "DELETE") {
                    await deleteCreatorCampaign(undefined, campId);
                    return sendJson(res, 200, { success: true });
                }
            }
        }

        // 3. Public Intake Form Endpoints (/api/creator/intake/:token, /api/creator/intake/new/submit, etc.)
        if (pathname.startsWith("/api/creator/intake") || pathname.startsWith("/api/v1/creator/intake") || pathname === "/api/creators/intake") {
            const parts = pathname.split("/").filter(Boolean);
            const lastPart = parts[parts.length - 1];

            // 3a. Instagram Graph OAuth Callback (/api/creator/intake/ig-callback)
            if (lastPart === "ig-callback") {
                const code = url.searchParams.get("code") || "";
                const state = url.searchParams.get("state") || "";
                const error = url.searchParams.get("error") || "";
                const errorDescription = url.searchParams.get("error_description") || "";
                const errorReason = url.searchParams.get("error_reason") || "";
                const proto = (req.headers["x-forwarded-proto"] as string) || "https";
                const host = req.headers.host || "tbmoutreach.tech";
                const defaultOrigin = host.includes("localhost") ? `http://${host}` : `${proto}://${host}`;
                const result = await completeInstagramOAuthCallback(undefined, {
                    code,
                    state,
                    defaultOrigin,
                    error,
                    error_description: errorDescription,
                    error_reason: errorReason,
                });

                const targetOrigin = result.origin || defaultOrigin;

                if (!result.success) {
                    const errorMsg = result.error || "Authorization was cancelled or could not be completed.";
                    const errorPayload = JSON.stringify({
                        type: "TBM_IG_OAUTH_ERROR",
                        error: errorMsg,
                        handle: result.handle,
                        token: result.token,
                    });
                    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                    res.end(`<!DOCTYPE html><html><head><title>Instagram Connection · TheBoredMonkey</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="font-family:sans-serif;background:#faf9f6;color:#171717;display:grid;place-items:center;min-height:90vh;padding:20px;text-align:center;box-sizing:border-box;"><div style="max-width:440px;background:#ffffff;padding:28px 24px;border-radius:14px;box-shadow:0 4px 20px rgba(0,0,0,0.06);border:1px solid #fee2e2;"><div style="font-size:36px;margin-bottom:12px;">⚠️</div><h2 style="margin:0 0 8px;font-size:18px;color:#991b1b;">Could Not Link Instagram</h2><p style="color:#525252;font-size:14px;line-height:1.5;margin:0 0 16px;">${escapeHtml(errorMsg)}</p><p style="color:#737373;font-size:12px;line-height:1.4;margin:0 0 20px;">Please ensure your Instagram profile is a <strong>Creator or Business account</strong>, and that permissions were granted.</p><button onclick="window.close()" style="background:#171717;color:#fff;border:none;padding:10px 20px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;">Close Window</button></div><script>
                        try {
                            if (window.opener && !window.opener.closed) {
                                window.opener.postMessage(${errorPayload}, ${JSON.stringify(targetOrigin)});
                            }
                        } catch (e) {}
                    </script></body></html>`);
                    return;
                }

                const payloadJson = JSON.stringify({
                    type: "TBM_IG_OAUTH_COMPLETE",
                    handle: result.handle,
                    token: result.token,
                    insights: result.insights,
                });
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(`<!DOCTYPE html><html><head><title>Instagram Connected · TheBoredMonkey</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="font-family:sans-serif;background:#faf9f6;color:#171717;display:grid;place-items:center;min-height:90vh;text-align:center;"><div><h2 style="margin-bottom:8px;">✓ Instagram Profile &amp; Insights Linked</h2><p style="color:#72716c;font-size:14px;">Returning to your creator form...</p></div><script>
                    try {
                        if (window.opener && !window.opener.closed) {
                            window.opener.postMessage(${payloadJson}, ${JSON.stringify(targetOrigin)});
                            setTimeout(function() { window.close(); }, 350);
                        } else {
                            window.location.replace(${JSON.stringify(result.redirectUrl)});
                        }
                    } catch (e) {
                        window.location.replace(${JSON.stringify(result.redirectUrl)});
                    }
                </script></body></html>`);
                return;
            }

            const isSubmit = lastPart === "submit";
            const isAvatar = lastPart === "avatar";
            const isIgLookup = lastPart === "ig-lookup";
            const isIgOAuthUrl = lastPart === "ig-oauth-url";
            const isDbInfo = lastPart === "db-info";

            if (isDbInfo) {
                const dbUrl = process.env.DATABASE_URL || "";
                let host = "none";
                try {
                    const u = new URL(dbUrl.replace("postgresql://", "http://").replace("postgres://", "http://"));
                    host = u.host;
                } catch { }
                return sendJson(res, 200, { host, hasToken: !!process.env.DATABASE_URL });
            }
            let token = isSubmit || isAvatar || isIgLookup || isIgOAuthUrl ? parts[parts.length - 2] : lastPart;
            if (!token || token === "intake") {
                token = "new";
            }

            // 3b. Instagram Graph Profile & Insights Lookup (/api/creator/intake/:token/ig-lookup)
            if (isIgLookup) {
                const body = method === "POST" ? await parseBody(req) : {};
                const handleParam = url.searchParams.get("handle") || body.handle || "";
                const markConnected = url.searchParams.get("connect") === "1" || body.connect === true;
                const insights = await lookupAndSyncInstagramProfile(undefined, {
                    token,
                    handle: handleParam,
                    markConnected,
                });
                if (!insights) {
                    return sendJson(res, 404, { error: "instagram_profile_not_found" });
                }
                return sendJson(res, 200, insights);
            }

            // 3c. Instagram OAuth URL Generator (/api/creator/intake/:token/ig-oauth-url)
            if (isIgOAuthUrl) {
                const handleParam = url.searchParams.get("handle") || "";
                const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
                const origin = (url.searchParams.get("origin") || `${proto}://${req.headers.host || "tbmoutreach.tech"}`).trim();
                const cfg = getInstagramOAuthConfig({
                    token,
                    handle: handleParam,
                    origin,
                });
                return sendJson(res, 200, cfg);
            }

            if ((method === "GET" || method === "HEAD") && isAvatar) {
                const creator = await getCreatorByIntakeToken(undefined, token);
                if (!creator || !creator.handle) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                const cleanHandle = String(creator.handle).replace(/^@/, "").trim().toLowerCase();

                // 1. Serve from PostgreSQL avatarUrl if stored as data:image/...;base64,...
                if (typeof creator.avatarUrl === "string" && creator.avatarUrl.startsWith("data:image/")) {
                    const commaIdx = creator.avatarUrl.indexOf(",");
                    if (commaIdx > 0) {
                        const header = creator.avatarUrl.slice(5, commaIdx);
                        const mimeType = header.split(";")[0] || "image/jpeg";
                        const b64 = creator.avatarUrl.slice(commaIdx + 1);
                        const buf = Buffer.from(b64, "base64");
                        avatarCache.set(cleanHandle, { buf, type: mimeType });
                        res.writeHead(200, {
                            "Content-Type": mimeType,
                            "Cache-Control": "public, max-age=86400",
                            "Access-Control-Allow-Origin": "*",
                        });
                        res.end(method === "HEAD" ? undefined : buf);
                        return;
                    }
                }

                // 2. Serve from in-memory cache
                const cached = avatarCache.get(cleanHandle);
                if (cached) {
                    res.writeHead(200, {
                        "Content-Type": cached.type,
                        "Cache-Control": "public, max-age=86400",
                        "Access-Control-Allow-Origin": "*",
                    });
                    res.end(method === "HEAD" ? undefined : cached.buf);
                    return;
                }
                try {
                    const igRes = await fetch(`https://www.instagram.com/${encodeURIComponent(cleanHandle)}/`, {
                        headers: {
                            "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                            "Accept": "text/html",
                        },
                    });
                    const html = await igRes.text();
                    const match =
                        html.match(/property="og:image"\s+content="([^"]+)"/i) ||
                        html.match(/content="([^"]+)"\s+property="og:image"/i);
                    const imgUrl = match?.[1]?.replace(/&amp;/g, "&");
                    if (!imgUrl) {
                        res.writeHead(404);
                        res.end();
                        return;
                    }
                    const imgResp = await fetch(imgUrl, {
                        headers: {
                            "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                        },
                    });
                    if (!imgResp.ok) {
                        res.writeHead(404);
                        res.end();
                        return;
                    }
                    const arrayBuf = await imgResp.arrayBuffer();
                    const buf = Buffer.from(arrayBuf);
                    const contentType = imgResp.headers.get("content-type") || "image/jpeg";
                    avatarCache.set(cleanHandle, { buf, type: contentType });

                    // Persist to PostgreSQL so cloud/Vercel deployments serve it without calling Instagram
                    const dataUri = `data:${contentType};base64,${buf.toString("base64")}`;
                    pgQuery(`UPDATE "Creator" SET "avatarUrl" = $1 WHERE "id" = $2`, [dataUri, creator.id]).catch(() => { });

                    res.writeHead(200, {
                        "Content-Type": contentType,
                        "Cache-Control": "public, max-age=86400",
                        "Access-Control-Allow-Origin": "*",
                    });
                    res.end(method === "HEAD" ? undefined : buf);
                    return;
                } catch {
                    res.writeHead(404);
                    res.end();
                    return;
                }
            }

            if (method === "GET") {
                const creator = await getCreatorByIntakeToken(undefined, token);
                if (!creator) return sendJson(res, 404, { error: "Creator not found for token" });
                return sendJson(res, 200, creator);
            }

            if (method === "PATCH" || method === "POST") {
                const body = await parseBody(req);
                const updated = await saveCreatorIntake(undefined, token, { ...body, isFinal: isSubmit });
                if (!updated) return sendJson(res, 404, { error: "Creator not found or update failed" });
                return sendJson(res, 200, updated);
            }
        }

        // 4a. Fast On-Demand YouTube Channel Intelligence Sync (0 Meta Graph calls, 1–3 YouTube API v3 units)
        if ((pathname.startsWith("/api/creators/") || pathname.startsWith("/api/v1/creators/")) && pathname.split("/").length === 5 && pathname.endsWith("/sync-youtube") && method === "POST") {
            const parts = pathname.split("/").filter(Boolean);
            const id = parts[parts.length - 2];
            const existing = await getCreatorById(undefined, id);
            if (!existing) return sendJson(res, 404, { error: "Creator not found" });

            const prevIg = (existing.instagramInsights && typeof existing.instagramInsights === "object") ? existing.instagramInsights : {};
            const yt = await resolveCreatorYouTubeChannelFree({
                handle: existing.handle || "",
                fullName: existing.fullName || undefined,
                bio: prevIg.biography || undefined,
                externalUrl: prevIg.youtubeChannelUrl || existing.mediaKitUrl || prevIg.website || undefined,
            });
            if (!yt) {
                return sendJson(res, 200, { found: false, creator: existing, insights: prevIg });
            }

            // Reconfirm Content Type, Micro-Niches, Languages & Style Summary using 10 Long + 10 Short titles & captions + IG captions
            const ytLongCtx = yt.recentLongVideos?.length
                ? `Long-Form Videos (${yt.recentLongVideos.length}): ${yt.recentLongVideos.map((v) => `${v.title}${v.captionSnippet ? ` (${v.captionSnippet.slice(0, 90)})` : ""}`).join(" | ")}`
                : "";
            const ytShortCtx = yt.recentShortVideos?.length
                ? `YouTube Shorts (${yt.recentShortVideos.length}): ${yt.recentShortVideos.map((v) => `${v.title}${v.captionSnippet ? ` (${v.captionSnippet.slice(0, 70)})` : ""}`).join(" | ")}`
                : "";
            const igCaptions = Array.isArray(prevIg.recentMedia)
                ? prevIg.recentMedia.map((m: any) => String(m?.caption || "")).filter(Boolean).slice(0, 10)
                : [];
            const llmReconfirm = await analyzeCreatorBioAndCaptionsWithLlm({
                handle: String(existing.handle || "").replace(/^@+/, ""),
                fullName: existing.fullName || "",
                bio: prevIg.biography || "",
                city: existing.city || null,
                externalUrl: yt.channelUrl,
                externalContext: `YouTube Channel: ${yt.channelTitle} (${yt.subscribersRaw || ""}). About: ${yt.description}. ${[ytLongCtx, ytShortCtx].filter(Boolean).join(" || ")}`.slice(0, 2600),
                recentCaptions: igCaptions,
            }).catch(() => null);

            const mergedInsights = {
                ...prevIg,
                youtubeChannelId: yt.channelId || prevIg.youtubeChannelId,
                youtubeChannelUrl: yt.channelUrl,
                youtubeChannelTitle: yt.channelTitle,
                youtubeSubscribersRaw: yt.subscribersRaw || prevIg.youtubeSubscribersRaw,
                youtubeSubscribersCount: yt.subscribersCount ?? prevIg.youtubeSubscribersCount,
                youtubeTotalViews: yt.totalViewsCount ?? prevIg.youtubeTotalViews,
                youtubeVideoCount: yt.videoCount ?? prevIg.youtubeVideoCount,
                youtubeAvgViews: yt.avgVideoViews ?? prevIg.youtubeAvgViews,
                youtubeAvgLikes: yt.avgVideoLikes ?? prevIg.youtubeAvgLikes,
                youtubeAvgComments: yt.avgVideoComments ?? prevIg.youtubeAvgComments,
                youtubeEngagementRatePct: yt.engagementRatePct ?? prevIg.youtubeEngagementRatePct,
                youtubeLongStats: yt.longStats ?? prevIg.youtubeLongStats,
                youtubeShortsStats: yt.shortsStats ?? prevIg.youtubeShortsStats,
                youtubeCountry: yt.country || prevIg.youtubeCountry,
                youtubeDescription: yt.description || prevIg.youtubeDescription,
                youtubeRecentVideos: yt.recentVideoTitles?.length ? yt.recentVideoTitles : prevIg.youtubeRecentVideos,
                youtubeRecentVideoItems: yt.recentVideos?.length ? yt.recentVideos : prevIg.youtubeRecentVideoItems,
                youtubeRecentLongVideos: yt.recentLongVideos?.length ? yt.recentLongVideos : prevIg.youtubeRecentLongVideos,
                youtubeRecentShortVideos: yt.recentShortVideos?.length ? yt.recentShortVideos : prevIg.youtubeRecentShortVideos,
                youtubeSource: yt.source || prevIg.youtubeSource || "youtube_public",
                youtubeSyncedAt: yt.syncedAt || new Date().toISOString(),
                ...(llmReconfirm?.agencyPitchSummary ? { agencyPitchSummary: llmReconfirm.agencyPitchSummary } : {}),
            };

            const nextEmail = existing.primaryEmail || yt.discoveredEmails?.[0] || null;
            const nextCategory = llmReconfirm?.primaryCategory || existing.category;
            const nextSubGenres = llmReconfirm?.subNiches?.length ? llmReconfirm.subNiches : existing.subGenres;
            const nextLanguages = llmReconfirm?.contentLanguages?.length ? llmReconfirm.contentLanguages : existing.languages;
            const nextContentDesc =
                existing.intakeStatus === "COMPLETED" && existing.contentDescription
                    ? existing.contentDescription
                    : llmReconfirm?.agencyPitchSummary || existing.contentDescription || null;

            await pgQuery(
                `UPDATE "Creator"
                 SET "instagramInsights" = $1::jsonb,
                     "primaryEmail" = COALESCE("primaryEmail", $2),
                     "category" = COALESCE($3, "category"),
                     "subGenres" = COALESCE($4, "subGenres"),
                     "languages" = COALESCE($5, "languages"),
                     "contentDescription" = COALESCE($6, "contentDescription"),
                     "updatedAt" = NOW()
                 WHERE "id" = $7`,
                [
                    JSON.stringify(mergedInsights),
                    nextEmail,
                    nextCategory,
                    nextSubGenres,
                    nextLanguages,
                    nextContentDesc,
                    id,
                ]
            );
            const updatedCreator = await getCreatorById(undefined, id);
            return sendJson(res, 200, {
                found: true,
                creator: updatedCreator || existing,
                insights: mergedInsights,
            });
        }

        // 4. Single Creator by ID or On-Demand Sync Instagram + Deep Contact Mining
        if ((pathname.startsWith("/api/creators/") || pathname.startsWith("/api/v1/creators/")) && pathname.split("/").length === 5 && pathname.endsWith("/sync-instagram") && method === "POST") {
            const parts = pathname.split("/").filter(Boolean);
            const id = parts[parts.length - 2];
            const body = await parseBody(req);
            const existing = await getCreatorById(undefined, id);
            const handleToSync = body.handle || existing?.handle || "";
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;

            const [insights, scouted] = await Promise.all([
                lookupAndSyncInstagramProfile(undefined, {
                    token: id,
                    handle: handleToSync,
                    markConnected: Boolean(body.connect),
                }),
                handleToSync
                    ? scoutAndAutoStoreCreator(handleToSync, {
                        workspaceId: existing?.workspaceId || "org_troops_outreach",
                        category: existing?.category,
                        brand: existing?.brandAffinity,
                        forceRefresh: true,
                        appOrigin,
                    }).catch(() => null)
                    : Promise.resolve(null),
            ]);
            const updatedCreator = await getCreatorById(undefined, id);
            return sendJson(res, 200, {
                creator: updatedCreator || scouted,
                insights: scouted?.instagramInsights || insights,
            });
        }

        if ((pathname.startsWith("/api/creators/") || pathname.startsWith("/api/v1/creators/")) && pathname.split("/").length === 4) {
            const id = pathname.split("/").pop();
            const workspaceId = resolveRequestWorkspaceId(req, url);
            if (id && id !== "facets" && id !== "templates" && id !== "scout") {
                const creator = await withTenantTransaction(workspaceId, (txQuery) =>
                    getCreatorById(txQuery, id)
                );
                if (!creator) return sendJson(res, 404, { error: "Creator not found" });
                return sendJson(res, 200, creator);
            }
        }

        // 5. Search / List Creators (RLS-scoped transaction)
        if (pathname === "/api/creators" || pathname === "/api/v1/creators") {
            const workspaceId = resolveRequestWorkspaceId(req, url);
            const params = {
                workspaceId,
                search: url.searchParams.get("search") || url.searchParams.get("query") || "",
                category: url.searchParams.get("category") || "",
                subGenre: url.searchParams.get("subGenre") || "",
                city: url.searchParams.get("city") || "",
                agency: url.searchParams.get("agency") || "",
                brand: url.searchParams.get("brand") || "",
                language: url.searchParams.get("language") || "",
                tier: (url.searchParams.get("tier") as any) || "all",
                intakeStatus: (url.searchParams.get("intakeStatus") as any) || "all",
                channel: (url.searchParams.get("channel") as any) || "all",
                source: (url.searchParams.get("source") as any) || "all",
                sortBy: (url.searchParams.get("sortBy") as any) || "followersCount",
                reverse: url.searchParams.get("reverse") === "true",
                limit: parseInt(url.searchParams.get("limit") || "50", 10),
                offset: parseInt(url.searchParams.get("offset") || "0", 10),
                autoScoutIfEmpty: url.searchParams.get("autoScout") !== "false",
                verifiedIndianOnly: url.searchParams.get("verifiedIndianOnly") === "true",
                discoveryChannel: url.searchParams.get("discoveryChannel") || "",
                emailSource: url.searchParams.get("emailSource") || "",
            };

            const result = await withTenantTransaction(workspaceId, (txQuery) =>
                searchCreators(txQuery, params)
            );
            return sendJson(res, 200, result);
        }

        return sendJson(res, 404, { error: "Not found", path: pathname });
    } catch (err: any) {
        console.error("[Creators API Error]:", err);
        return sendJson(res, 500, { error: "internal_server_error", message: err?.message });
    }
}

