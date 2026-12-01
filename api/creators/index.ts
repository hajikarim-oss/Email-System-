import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveToken } from "../../server/auth";
import { pgQuery } from "../../server/pg";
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
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end(JSON.stringify(data));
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
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

        // 0c. BFS Tree Harvest Queue Endpoints (/api/creators/harvest/status | /tree | /seed | /expand-next | /tick | /reset)
        if (pathname === "/api/creators/harvest/status" || pathname === "/api/v1/creators/harvest/status") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            const status = await getHarvestQueueStatus(workspaceId);
            return sendJson(res, 200, status);
        }

        if (pathname === "/api/creators/harvest/tree" || pathname === "/api/v1/creators/harvest/tree") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            const seedHandle = url.searchParams.get("seedHandle") || undefined;
            const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 500, 1), 2000);
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;
            const tree = await getHarvestTreeView({ workspaceId, seedHandle, limit, appOrigin });
            return sendJson(res, 200, tree);
        }

        if ((pathname === "/api/creators/harvest/seed" || pathname === "/api/v1/creators/harvest/seed") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const seedInput = String(body.seed || body.handle || body.url || "").trim();
            if (!seedInput) {
                return sendJson(res, 400, { error: "seed_required", message: "Provide an Instagram @handle or Profile URL to seed the tree." });
            }
            const resSeed = await enqueueSeedAndLookalikes(seedInput, {
                workspaceId,
                targetCategory: body.category && body.category !== "all" ? body.category : undefined,
                depth: typeof body.depth === "number" ? body.depth : 1,
                limit: Number(body.limit) || 55,
            });
            const status = await getHarvestQueueStatus(workspaceId);
            return sendJson(res, 200, { status: "ok", ...resSeed, queue: status });
        }

        if ((pathname === "/api/creators/harvest/expand-next" || pathname === "/api/v1/creators/harvest/expand-next") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const expRes = await autoExpandNextSeedInTree({
                workspaceId,
                category: body.category && body.category !== "all" ? body.category : undefined,
            });
            const status = await getHarvestQueueStatus(workspaceId);
            return sendJson(res, 200, { status: "ok", ...expRes, queue: status });
        }

        if ((pathname === "/api/creators/harvest/tick" || pathname === "/api/v1/creators/harvest/tick") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const proto = (req.headers["x-forwarded-proto"] as string) || (req.headers.host?.includes("localhost") ? "http" : "https");
            const appOrigin = `${proto}://${req.headers.host || "tbmoutreach.tech"}`;
            const tickRes = await processHarvestQueueBatch({
                workspaceId,
                batchSize: Math.min(Math.max(Number(body.batchSize) || 4, 1), 6),
                seedHandle: body.seedHandle ? String(body.seedHandle) : undefined,
                appOrigin,
            });
            const status = await getHarvestQueueStatus(workspaceId);
            return sendJson(res, 200, { status: "ok", ...tickRes, queue: status });
        }

        if ((pathname === "/api/creators/harvest/reset" || pathname === "/api/v1/creators/harvest/reset") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const status = await resetHarvestQueue(workspaceId);
            return sendJson(res, 200, { status: "ok", queue: status });
        }

        if ((pathname === "/api/creators/harvest/delete-branch" || pathname === "/api/v1/creators/harvest/delete-branch") && method === "POST") {
            const body = await parseBody(req);
            const workspaceId = body.workspaceId || url.searchParams.get("workspaceId") || "org_troops_outreach";
            const seedHandle = String(body.seedHandle || body.seed || "").trim();
            const status = await deleteHarvestBranch(seedHandle, workspaceId);
            return sendJson(res, 200, { status: "ok", queue: status });
        }

        // 1. Facets Endpoint
        if (pathname === "/api/creators/facets" || pathname === "/api/v1/creators/facets") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            const facets = await getCreatorFacets(undefined, workspaceId);
            return sendJson(res, 200, facets);
        }

        // 2. Templates Endpoints
        if (pathname === "/api/creators/templates" || pathname === "/api/v1/creators/templates") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            if (method === "GET") {
                const templates = await getCreatorTemplates(undefined, workspaceId);
                return sendJson(res, 200, templates);
            }
            if (method === "POST") {
                const body = await parseBody(req);
                const saved = await saveCreatorTemplate(undefined, { ...body, workspaceId });
                return sendJson(res, 200, saved);
            }
        }

        if ((pathname.startsWith("/api/creators/templates/") || pathname.startsWith("/api/v1/creators/templates/")) && method === "DELETE") {
            const id = pathname.split("/").pop();
            if (id) {
                await deleteCreatorTemplate(undefined, id);
                return sendJson(res, 200, { success: true });
            }
        }

        // 2b. Native Creator Campaigns Endpoints (/api/creators/campaigns)
        if (pathname === "/api/creators/campaigns" || pathname === "/api/v1/creators/campaigns") {
            const workspaceId = url.searchParams.get("workspaceId") || "org_troops_outreach";
            if (method === "GET") {
                const campaigns = await listCreatorCampaigns(undefined, workspaceId);
                return sendJson(res, 200, campaigns);
            }
            if (method === "POST") {
                const body = await parseBody(req);
                const campaign = await createCreatorCampaign(undefined, { ...body, workspaceId });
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
                } catch {}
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
                    pgQuery(`UPDATE "Creator" SET "avatarUrl" = $1 WHERE "id" = $2`, [dataUri, creator.id]).catch(() => {});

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
            if (id && id !== "facets" && id !== "templates" && id !== "scout") {
                const creator = await getCreatorById(undefined, id);
                if (!creator) return sendJson(res, 404, { error: "Creator not found" });
                return sendJson(res, 200, creator);
            }
        }

        // 5. Search / List Creators
        if (pathname === "/api/creators" || pathname === "/api/v1/creators") {
            const params = {
                workspaceId: url.searchParams.get("workspaceId") || "org_troops_outreach",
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
            };

            const result = await searchCreators(undefined, params);
            return sendJson(res, 200, result);
        }

        return sendJson(res, 404, { error: "Not found", path: pathname });
    } catch (err: any) {
        console.error("[Creators API Error]:", err);
        return sendJson(res, 500, { error: "internal_server_error", message: err?.message });
    }
}

