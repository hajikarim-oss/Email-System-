import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pgQuery, withTenantTransaction } from "../../server/pg";
import type { QueryFn } from "../../server/types";
import { searchCreators, getCreatorFacets, getCreatorById } from "../../server/creators";
import { scoutAndAutoStoreCreator } from "../../server/creator_scout";

const DEFAULT_WORKSPACE_ID = process.env.PARTNER_CREATOR_WORKSPACE_ID || "org_troops_outreach";

// Simple sliding-window rate limiter per API key (120 req/min general, 10 req/min export)
const rateWindow = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(bucketKey: string, maxPerMin: number): { allowed: boolean; remaining: number; resetInSec: number } {
    const now = Date.now();
    const entry = rateWindow.get(bucketKey);
    if (!entry || now >= entry.resetAt) {
        rateWindow.set(bucketKey, { count: 1, resetAt: now + 60_000 });
        return { allowed: true, remaining: maxPerMin - 1, resetInSec: 60 };
    }
    if (entry.count >= maxPerMin) {
        return { allowed: false, remaining: 0, resetInSec: Math.ceil((entry.resetAt - now) / 1000) };
    }
    entry.count += 1;
    return { allowed: true, remaining: maxPerMin - entry.count, resetInSec: Math.ceil((entry.resetAt - now) / 1000) };
}

function getConfiguredApiKeys(): string[] {
    const fromEnv = [
        process.env.CAMPAIGN_PANEL_API_KEY || "",
        ...(process.env.PARTNER_CREATOR_API_KEYS || "").split(","),
    ]
        .map((k) => k.trim())
        .filter(Boolean);
    if (fromEnv.length > 0) return fromEnv;

    // Local .env fallback if not pre-loaded into process.env
    try {
        const envText = fs.readFileSync(path.resolve(process.cwd(), ".env"), "utf8");
        const m1 = envText.match(/^\s*CAMPAIGN_PANEL_API_KEY\s*=\s*(.+)\s*$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
        const m2 = envText.match(/^\s*PARTNER_CREATOR_API_KEYS\s*=\s*(.+)\s*$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
        return [m1 || "", ...(m2 || "").split(",")].map((k) => k.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

function verifyApiKey(req: IncomingMessage): { ok: boolean; keyId?: string; reason?: string } {
    const configured = getConfiguredApiKeys();
    if (configured.length === 0) {
        return { ok: false, reason: "Partner API key not configured on server (set CAMPAIGN_PANEL_API_KEY)" };
    }
    const headerKey = String(req.headers["x-api-key"] || "").trim();
    const authHeader = String(req.headers["authorization"] || "").trim();
    const bearerKey = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    const provided = headerKey || bearerKey;
    if (!provided) {
        return { ok: false, reason: "Missing X-API-Key header" };
    }
    const providedBuf = Buffer.from(provided, "utf8");
    for (let i = 0; i < configured.length; i++) {
        const candBuf = Buffer.from(configured[i], "utf8");
        if (providedBuf.length === candBuf.length && crypto.timingSafeEqual(providedBuf, candBuf)) {
            return { ok: true, keyId: `partner_key_${i + 1}` };
        }
    }
    return { ok: false, reason: "Invalid API key" };
}

function getAllowedPartnerOrigin(req: IncomingMessage): string {
    const reqOrigin = String(req.headers.origin || "").trim();
    const configured = (process.env.CAMPAIGN_PANEL_ALLOWED_ORIGINS || process.env.ALLOWED_ORIGINS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (reqOrigin && configured.includes(reqOrigin)) return reqOrigin;
    if (configured.length > 0) return configured[0];
    return reqOrigin || "*";
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: any) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": getAllowedPartnerOrigin(req),
        "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-Actor-Email, X-Source-App",
    });
    res.end(JSON.stringify(payload));
}

function parseBody(req: IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
            if (body.length > 1_000_000) req.destroy();
        });
        req.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch {
                resolve({});
            }
        });
        req.on("error", () => resolve({}));
    });
}

export function normalizePartnerHandle(raw: string): string {
    const s = String(raw || "").trim();
    if (!s) return "";
    const urlMatch = s.match(/instagram\.com\/([A-Za-z0-9._]{2,30})\/?(?:\?|$)/i);
    const cleaned = (urlMatch ? urlMatch[1] : s).replace(/^@+/, "").trim().toLowerCase();
    if (!cleaned || !/^[a-z0-9._]{2,30}$/.test(cleaned)) return "";
    if (["p", "reel", "reels", "explore", "stories", "tv", "accounts"].includes(cleaned)) return "";
    return cleaned;
}

function csvCell(val: any): string {
    if (val === null || val === undefined) return "";
    const str = Array.isArray(val) ? val.join("; ") : typeof val === "object" ? JSON.stringify(val) : String(val);
    const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
}

async function findCreatorByIdOrHandle(query: QueryFn, idOrHandle: string, workspaceId: string): Promise<any | null> {
    const raw = decodeURIComponent(String(idOrHandle || "").trim());
    if (!raw) return null;
    if (raw.startsWith("cr_") || raw.length > 32) {
        const byId = await getCreatorById(query, raw);
        if (byId && byId.workspaceId === workspaceId) return byId;
    }
    const clean = normalizePartnerHandle(raw);
    if (!clean) return null;
    const rows = await query<any>(
        `SELECT * FROM "Creator"
         WHERE "workspaceId" = $1
           AND LOWER(REPLACE("handle", '@', '')) = $2
         LIMIT 1`,
        [workspaceId, clean]
    );
    return rows?.[0] || null;
}

// Strict allowlist of fields external apps may edit (never allows mutating workspaceId, followersCount, indiaSignal, igLastSyncedAt)
const EDITABLE_STRING_FIELDS = [
    "fullName",
    "primaryEmail",
    "whatsappNumber",
    "city",
    "state",
    "pincode",
    "shippingAddress",
    "category",
    "collabType",
    "managementType",
    "agencyName",
    "brandAffinity",
    "contentDescription",
    "upiId",
    "profileUrl",
] as const;

const EDITABLE_ARRAY_FIELDS = ["subGenres", "languages"] as const;

const METRIC_JSON_PCT_FIELDS = ["audienceGender", "audienceTopCountries", "audienceTopCities"] as const;

export function validateAndBuildMuseMetrics(raw: any): { ok: true; metrics: Record<string, any> } | { ok: false; error: string } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, error: "'metrics' must be a JSON object" };
    }
    const out: Record<string, any> = {};

    const numNonNeg = (key: string, integer = false, maxVal?: number): string | null => {
        if (raw[key] === undefined || raw[key] === null) return null;
        const n = Number(raw[key]);
        if (!Number.isFinite(n) || n < 0) return `'${key}' must be a non-negative finite number`;
        if (integer && !Number.isInteger(n)) return `'${key}' must be a whole number`;
        if (maxVal !== undefined && n > maxVal) return `'${key}' must be <= ${maxVal}`;
        out[key] = integer ? n : Math.round(n * 100) / 100;
        return null;
    };

    const strField = (key: string, maxLen = 80): string | null => {
        if (raw[key] === undefined || raw[key] === null) return null;
        const s = String(raw[key]).trim();
        if (!s) return `'${key}' cannot be blank`;
        if (s.length > maxLen) return `'${key}' must be <= ${maxLen} characters`;
        out[key] = s;
        return null;
    };

    const checks = [
        numNonNeg("followersCount", true),
        numNonNeg("avgReelViews", false),
        numNonNeg("engagementRatePct", false, 100),
        numNonNeg("avgLikes", false),
        numNonNeg("avgComments", false),
        numNonNeg("reelViewsSampleSize", true, 50),
        numNonNeg("reelViewsIncludedCount", true, 50),
        numNonNeg("reelViewsOutliersCount", true, 50),
        strField("reelViewsCalculationMethod", 80),
        strField("engagementPeriod", 80),
        strField("audienceTopAgeRange", 40),
        strField("metricsSource", 80),
    ];
    for (const err of checks) {
        if (err) return { ok: false, error: err };
    }

    if (
        out.reelViewsSampleSize !== undefined &&
        out.reelViewsIncludedCount !== undefined &&
        out.reelViewsIncludedCount > out.reelViewsSampleSize
    ) {
        return { ok: false, error: "'reelViewsIncludedCount' cannot exceed 'reelViewsSampleSize'" };
    }

    for (const key of METRIC_JSON_PCT_FIELDS) {
        if (raw[key] === undefined || raw[key] === null) continue;
        if (typeof raw[key] !== "object" || Array.isArray(raw[key])) {
            return { ok: false, error: `'${key}' must be a JSON object of { label: percentage }` };
        }
        const entries = Object.entries(raw[key]);
        if (entries.length === 0 || entries.length > 25) {
            return { ok: false, error: `'${key}' must have between 1 and 25 entries` };
        }
        const cleanMap: Record<string, number> = {};
        for (const [k, v] of entries) {
            const label = String(k || "").trim();
            const pct = Number(v);
            if (!label || !Number.isFinite(pct) || pct < 0 || pct > 100) {
                return { ok: false, error: `'${key}.${label}' must be a percentage between 0 and 100` };
            }
            cleanMap[label] = Math.round(pct * 100) / 100;
        }
        out[key] = cleanMap;
    }

    if (raw.metricsUpdatedAt !== undefined && raw.metricsUpdatedAt !== null) {
        const ts = Date.parse(String(raw.metricsUpdatedAt));
        if (Number.isNaN(ts)) {
            return { ok: false, error: "'metricsUpdatedAt' must be a valid ISO-8601 timestamp" };
        }
        out.metricsUpdatedAt = new Date(ts).toISOString();
    }

    if (Object.keys(out).length === 0) {
        return { ok: false, error: "No supported metrics fields provided" };
    }

    if (!out.metricsUpdatedAt) {
        out.metricsUpdatedAt = new Date().toISOString();
    }
    return { ok: true, metrics: out };
}

export async function upsertPartnerCreator(
    query: QueryFn,
    body: any,
    opts: { workspaceId: string; sourceApp: string; actorEmail?: string; triggerEnrich?: boolean }
): Promise<{ action: "created" | "merged"; creator: any; enrichmentQueued: boolean }> {
    const cleanHandle = normalizePartnerHandle(body?.handle || body?.instagramHandle || body?.profileUrl || "");
    if (!cleanHandle) {
        throw new Error("Valid Instagram 'handle' (or profileUrl) is required");
    }
    const canonicalHandle = `@${cleanHandle}`;
    const existing = await findCreatorByIdOrHandle(query, cleanHandle, opts.workspaceId);

    if (existing) {
        // Non-destructive merge: only fill missing fields unless overwrite=true is explicitly requested
        const overwrite = Boolean(body?.overwrite);
        const sets: string[] = [];
        const vals: any[] = [existing.id];
        let pIdx = 2;

        for (const field of EDITABLE_STRING_FIELDS) {
            const rawVal = field === "primaryEmail" ? (body.primaryEmail ?? body.email) : body[field];
            if (rawVal === undefined || rawVal === null) continue;
            const trimmed = String(rawVal).trim();
            if (!trimmed) continue;
            const finalVal = field === "primaryEmail" ? trimmed.toLowerCase() : trimmed;
            if (overwrite || !existing[field]) {
                sets.push(`"${field}" = $${pIdx++}`);
                vals.push(finalVal);
            }
        }
        for (const arrField of EDITABLE_ARRAY_FIELDS) {
            if (!Array.isArray(body[arrField]) || body[arrField].length === 0) continue;
            const cleanArr = body[arrField].map((x: any) => String(x || "").trim()).filter(Boolean);
            if (cleanArr.length === 0) continue;
            if (overwrite || !Array.isArray(existing[arrField]) || existing[arrField].length === 0) {
                sets.push(`"${arrField}" = $${pIdx++}`);
                vals.push(cleanArr);
            } else {
                const merged = Array.from(new Set([...existing[arrField], ...cleanArr]));
                sets.push(`"${arrField}" = $${pIdx++}`);
                vals.push(merged);
            }
        }
        if (body.commercialRates && typeof body.commercialRates === "object") {
            const mergedRates = { ...(existing.commercialRates || {}), ...body.commercialRates };
            sets.push(`"commercialRates" = $${pIdx++}::jsonb`);
            vals.push(JSON.stringify(mergedRates));
        }

        if (sets.length > 0) {
            sets.push(`"updatedAt" = NOW()`);
            await query(`UPDATE "Creator" SET ${sets.join(", ")} WHERE "id" = $1`, vals);
        }
        const refreshed = (await findCreatorByIdOrHandle(query, existing.id, opts.workspaceId)) || existing;
        return { action: "merged", creator: refreshed, enrichmentQueued: false };
    }

    // Insert brand-new creator
    const newId = `cr_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const intakeToken = crypto.randomBytes(16).toString("hex");
    const email = String(body.primaryEmail || body.email || "").trim().toLowerCase() || null;
    const fullName = String(body.fullName || canonicalHandle).trim();
    const profileUrl = String(body.profileUrl || `https://www.instagram.com/${cleanHandle}/`).trim();
    const category = String(body.category || "Lifestyle").trim();
    const discoveryTag = `partner:${opts.sourceApp}${opts.actorEmail ? `:${opts.actorEmail}` : ""}`.slice(0, 120);

    await query(
        `INSERT INTO "Creator" (
            "id", "workspaceId", "handle", "platform", "fullName", "profileUrl",
            "primaryEmail", "whatsappNumber", "city", "state", "pincode", "shippingAddress",
            "category", "subGenres", "languages", "collabType", "commercialRates",
            "managementType", "agencyName", "brandAffinity", "contentDescription", "upiId",
            "discoveryKeyword", "intakeToken", "intakeStatus", "intakeCompletionPct",
            "createdAt", "updatedAt"
        ) VALUES (
            $1, $2, $3, 'instagram', $4, $5,
            $6, $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16::jsonb,
            $17, $18, $19, $20, $21,
            $22, $23, 'SCRAPED_BASELINE', 25,
            NOW(), NOW()
        )
        ON CONFLICT ("handle", "workspaceId") DO UPDATE SET "updatedAt" = NOW()`,
        [
            newId,
            opts.workspaceId,
            canonicalHandle,
            fullName,
            profileUrl,
            email,
            body.whatsappNumber ? String(body.whatsappNumber).trim() : null,
            body.city ? String(body.city).trim() : null,
            body.state ? String(body.state).trim() : null,
            body.pincode ? String(body.pincode).trim() : null,
            body.shippingAddress ? String(body.shippingAddress).trim() : null,
            category,
            Array.isArray(body.subGenres) ? body.subGenres.map((x: any) => String(x).trim()).filter(Boolean) : null,
            Array.isArray(body.languages) ? body.languages.map((x: any) => String(x).trim()).filter(Boolean) : null,
            body.collabType ? String(body.collabType).trim() : null,
            body.commercialRates && typeof body.commercialRates === "object" ? JSON.stringify(body.commercialRates) : null,
            body.managementType ? String(body.managementType).trim() : null,
            body.agencyName ? String(body.agencyName).trim() : null,
            body.brandAffinity ? String(body.brandAffinity).trim() : null,
            body.contentDescription ? String(body.contentDescription).trim() : null,
            body.upiId ? String(body.upiId).trim() : null,
            discoveryTag,
            intakeToken,
        ]
    );

    const created = await findCreatorByIdOrHandle(query, cleanHandle, opts.workspaceId);

    // Non-blocking auto-enrichment so every new creator added by Campaign Panel compounds DB quality!
    let enrichmentQueued = false;
    if (opts.triggerEnrich !== false && body.autoEnrich !== false) {
        enrichmentQueued = true;
        scoutAndAutoStoreCreator(cleanHandle, {
            workspaceId: opts.workspaceId,
            category,
            brand: body.brandAffinity || undefined,
            forceRefresh: false,
        }).catch(() => {});
    }

    return { action: "created", creator: created, enrichmentQueued };
}

export async function patchPartnerCreator(
    query: QueryFn,
    idOrHandle: string,
    body: any,
    opts: { workspaceId: string }
): Promise<{ creator: any; updatedFields: string[] } | null> {
    const existing = await findCreatorByIdOrHandle(query, idOrHandle, opts.workspaceId);
    if (!existing) return null;

    const sets: string[] = [];
    const vals: any[] = [existing.id];
    const updatedFields: string[] = [];
    let pIdx = 2;

    for (const field of EDITABLE_STRING_FIELDS) {
        const rawVal = field === "primaryEmail" ? (body.primaryEmail ?? body.email) : body[field];
        if (rawVal === undefined) continue;
        const trimmed = rawVal === null ? "" : String(rawVal).trim();
        if (!trimmed) continue; // Non-destructive: blank strings never erase verified data
        sets.push(`"${field}" = $${pIdx++}`);
        vals.push(field === "primaryEmail" ? trimmed.toLowerCase() : trimmed);
        updatedFields.push(field);
    }

    for (const arrField of EDITABLE_ARRAY_FIELDS) {
        if (!Array.isArray(body[arrField])) continue;
        const cleanArr = body[arrField].map((x: any) => String(x || "").trim()).filter(Boolean);
        if (cleanArr.length === 0) continue;
        sets.push(`"${arrField}" = $${pIdx++}`);
        vals.push(cleanArr);
        updatedFields.push(arrField);
    }

    if (body.commercialRates && typeof body.commercialRates === "object") {
        const mergedRates = { ...(existing.commercialRates || {}), ...body.commercialRates };
        sets.push(`"commercialRates" = $${pIdx++}::jsonb`);
        vals.push(JSON.stringify(mergedRates));
        updatedFields.push("commercialRates");
    }

    if (body.metrics !== undefined) {
        const parsedMetrics = validateAndBuildMuseMetrics(body.metrics);
        if (!parsedMetrics.ok) {
            throw new Error(parsedMetrics.error);
        }
        const existingInsights = (existing.instagramInsights && typeof existing.instagramInsights === "object")
            ? existing.instagramInsights
            : {};
        const existingMuse = (existingInsights.museMetrics && typeof existingInsights.museMetrics === "object")
            ? existingInsights.museMetrics
            : {};
        const mergedMuse = { ...existingMuse, ...parsedMetrics.metrics };
        sets.push(`"instagramInsights" = COALESCE("instagramInsights", '{}'::jsonb) || jsonb_build_object('museMetrics', $${pIdx++}::jsonb)`);
        vals.push(JSON.stringify(mergedMuse));
        updatedFields.push(...Object.keys(parsedMetrics.metrics).map((k) => `metrics.${k}`));

        // Non-destructive backfill of top-level followersCount ONLY if currently missing/zero
        if (
            parsedMetrics.metrics.followersCount !== undefined &&
            (!existing.followersCount || Number(existing.followersCount) === 0)
        ) {
            sets.push(`"followersCount" = $${pIdx++}`);
            vals.push(parsedMetrics.metrics.followersCount);
            updatedFields.push("followersCount");
        }
    }

    if (sets.length === 0) {
        return { creator: existing, updatedFields: [] };
    }

    sets.push(`"updatedAt" = NOW()`);
    await query(`UPDATE "Creator" SET ${sets.join(", ")} WHERE "id" = $1`, vals);
    const updated = (await findCreatorByIdOrHandle(query, existing.id, opts.workspaceId)) || existing;
    return { creator: updated, updatedFields };
}

/**
 * External Partner Creator API Handler (`/api/v1/external/creators`)
 * Scoped API-key access for Campaign Panel & external TBM services:
 *   GET    /api/v1/external/creators              -> Search, filter, paginate
 *   GET    /api/v1/external/creators/facets       -> Dropdown facets (niches, cities, languages, agencies)
 *   GET    /api/v1/external/creators/export       -> Filtered CSV or JSON export (max 2,000 rows)
 *   GET    /api/v1/external/creators/:idOrHandle  -> Full creator profile
 *   POST   /api/v1/external/creators              -> Add or non-destructively upsert creator + auto-enrich
 *   POST   /api/v1/external/creators/batch        -> Bulk upsert up to 50 creators
 *   PATCH  /api/v1/external/creators/:idOrHandle  -> Safe allowlisted field-level edit
 */
export function createPartnerCreatorsHandler(query: QueryFn = pgQuery, opts?: { disableEnrich?: boolean }) {
    return async function partnerCreatorsHandler(req: IncomingMessage, res: ServerResponse) {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "Access-Control-Allow-Origin": getAllowedPartnerOrigin(req),
                "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-Actor-Email, X-Source-App",
            });
            res.end();
            return;
        }

        const auth = verifyApiKey(req);
        if (!auth.ok) {
            return sendJson(req, res, 401, { error: "unauthorized", message: auth.reason });
        }

        const method = (req.method || "GET").toUpperCase();
        if (method === "DELETE") {
            return sendJson(req, res, 405, {
                error: "method_not_allowed",
                message: "Hard DELETE is disabled for external partner keys. Use PATCH to update status/notes.",
            });
        }

        const parsedUrl = new URL(req.url || "/", "http://localhost");
        const pathname = parsedUrl.pathname.replace(/\/+$/, "");
        const qp = parsedUrl.searchParams;
        const workspaceId = DEFAULT_WORKSPACE_ID;
        const sourceApp = String(req.headers["x-source-app"] || "campaign_panel").trim().slice(0, 40);
        const actorEmail = String(req.headers["x-actor-email"] || "").trim().slice(0, 80) || undefined;

        const isExport = pathname.endsWith("/export");
        const rl = checkRateLimit(`${auth.keyId}:${isExport ? "export" : "std"}`, isExport ? 10 : 120);
        if (!rl.allowed) {
            return sendJson(req, res, 429, {
                error: "rate_limit_exceeded",
                message: `Rate limit exceeded. Retry in ${rl.resetInSec}s.`,
            });
        }

        const basePrefix = "/api/v1/external/creators";
        const subPath = pathname.startsWith(basePrefix) ? pathname.slice(basePrefix.length) : "";

        try {
            // 1. GET /facets
            if (method === "GET" && subPath === "/facets") {
                const facets = await getCreatorFacets(query, workspaceId);
                return sendJson(req, res, 200, { ok: true, workspaceId, facets });
            }

            // 2. GET /export?format=csv|json
            if (method === "GET" && subPath === "/export") {
                const format = (qp.get("format") || "csv").toLowerCase();
                const maxRows = Math.min(Math.max(Number(qp.get("limit") || 500), 1), 2000);
                const result = await searchCreators(query, {
                    workspaceId,
                    search: qp.get("search") || undefined,
                    category: qp.get("category") || undefined,
                    subGenre: qp.get("subGenre") || undefined,
                    city: qp.get("city") || undefined,
                    language: qp.get("language") || undefined,
                    tier: (qp.get("tier") as any) || "all",
                    channel: (qp.get("channel") as any) || "all",
                    intakeStatus: (qp.get("intakeStatus") as any) || "all",
                    verifiedIndianOnly: qp.get("verifiedIndianOnly") !== "false",
                    sortBy: (qp.get("sortBy") as any) || "followersCount",
                    reverse: qp.get("reverse") === "true",
                    limit: Math.min(maxRows, 200),
                    offset: Number(qp.get("offset") || 0),
                });
                const rows = result.creators || [];
                if (format === "json") {
                    return sendJson(req, res, 200, {
                        ok: true,
                        total: result.total,
                        exported: rows.length,
                        creators: rows,
                    });
                }
                const headers = [
                    "id", "handle", "fullName", "category", "city", "state",
                    "followersCount", "primaryEmail", "whatsappNumber", "agencyName",
                    "languages", "subGenres", "commercialRates", "profileUrl", "intakeStatus",
                ];
                const csvLines = [
                    headers.join(","),
                    ...rows.map((r: any) => headers.map((h) => csvCell(r[h])).join(",")),
                ];
                res.writeHead(200, {
                    "Content-Type": "text/csv; charset=utf-8",
                    "Content-Disposition": `attachment; filename="tbm_creators_export_${Date.now()}.csv"`,
                    "Access-Control-Allow-Origin": getAllowedPartnerOrigin(req),
                });
                res.end(csvLines.join("\n"));
                return;
            }

            // 3. GET / (Search, filter, paginate)
            if (method === "GET" && (subPath === "" || subPath === "/")) {
                const result = await searchCreators(query, {
                    workspaceId,
                    search: qp.get("search") || undefined,
                    category: qp.get("category") || undefined,
                    subGenre: qp.get("subGenre") || undefined,
                    city: qp.get("city") || undefined,
                    agency: qp.get("agency") || undefined,
                    brand: qp.get("brand") || undefined,
                    language: qp.get("language") || undefined,
                    tier: (qp.get("tier") as any) || "all",
                    channel: (qp.get("channel") as any) || "all",
                    intakeStatus: (qp.get("intakeStatus") as any) || "all",
                    verifiedIndianOnly: qp.get("verifiedIndianOnly") !== "false",
                    sortBy: (qp.get("sortBy") as any) || "followersCount",
                    reverse: qp.get("reverse") === "true",
                    limit: Math.min(Math.max(Number(qp.get("limit") || 50), 1), 200),
                    offset: Math.max(Number(qp.get("offset") || 0), 0),
                });
                return sendJson(req, res, 200, {
                    ok: true,
                    total: result.total,
                    limit: Math.min(Math.max(Number(qp.get("limit") || 50), 1), 200),
                    offset: Math.max(Number(qp.get("offset") || 0), 0),
                    creators: result.creators,
                });
            }

            // 4. GET /:idOrHandle
            if (method === "GET" && subPath.startsWith("/") && subPath.split("/").length === 2) {
                const idOrHandle = subPath.slice(1);
                const creator = await findCreatorByIdOrHandle(query, idOrHandle, workspaceId);
                if (!creator) {
                    return sendJson(req, res, 404, { error: "not_found", message: `Creator '${idOrHandle}' not found` });
                }
                return sendJson(req, res, 200, { ok: true, creator });
            }

            // 5. POST /batch (Bulk upsert up to 50 creators)
            if (method === "POST" && subPath === "/batch") {
                const body = await parseBody(req);
                const items: any[] = Array.isArray(body?.creators) ? body.creators.slice(0, 50) : [];
                if (items.length === 0) {
                    return sendJson(req, res, 400, { error: "bad_request", message: "Body must include non-empty 'creators' array (max 50)" });
                }
                const results: any[] = [];
                for (const item of items) {
                    try {
                        const r = await upsertPartnerCreator(query, item, {
                            workspaceId,
                            sourceApp,
                            actorEmail,
                            triggerEnrich: !opts?.disableEnrich,
                        });
                        results.push({ ok: true, action: r.action, handle: r.creator?.handle, id: r.creator?.id, enrichmentQueued: r.enrichmentQueued });
                    } catch (err: any) {
                        results.push({ ok: false, handle: item?.handle, error: err?.message || "Invalid creator row" });
                    }
                }
                return sendJson(req, res, 200, {
                    ok: true,
                    processed: results.length,
                    created: results.filter((r) => r.action === "created").length,
                    merged: results.filter((r) => r.action === "merged").length,
                    failed: results.filter((r) => !r.ok).length,
                    results,
                });
            }

            // 6. POST / (Add or upsert single creator)
            if (method === "POST" && (subPath === "" || subPath === "/")) {
                const body = await parseBody(req);
                try {
                    const r = await upsertPartnerCreator(query, body, {
                        workspaceId,
                        sourceApp,
                        actorEmail,
                        triggerEnrich: !opts?.disableEnrich,
                    });
                    return sendJson(req, res, r.action === "created" ? 201 : 200, {
                        ok: true,
                        action: r.action,
                        enrichmentQueued: r.enrichmentQueued,
                        creator: r.creator,
                    });
                } catch (err: any) {
                    return sendJson(req, res, 422, { error: "validation_error", message: err?.message || "Invalid creator payload" });
                }
            }

            // 7. PATCH /:idOrHandle/metrics (Dedicated validated metrics & audience enrichment)
            if (method === "PATCH" && subPath.startsWith("/") && subPath.endsWith("/metrics") && subPath.split("/").length === 3) {
                const idOrHandle = subPath.split("/")[1];
                const body = await parseBody(req);
                const metricsPayload = body && typeof body.metrics === "object" ? body.metrics : body;
                try {
                    const updated = await patchPartnerCreator(query, idOrHandle, { metrics: metricsPayload }, { workspaceId });
                    if (!updated) {
                        return sendJson(req, res, 404, { error: "not_found", message: `Creator '${idOrHandle}' not found` });
                    }
                    return sendJson(req, res, 200, {
                        ok: true,
                        updatedFields: updated.updatedFields,
                        museMetrics: updated.creator?.instagramInsights?.museMetrics || null,
                        creator: updated.creator,
                    });
                } catch (err: any) {
                    return sendJson(req, res, 422, { error: "validation_error", message: err?.message || "Invalid metrics payload" });
                }
            }

            // 8. PATCH /:idOrHandle (Allowlisted edit + optional validated metrics block)
            if (method === "PATCH" && subPath.startsWith("/") && subPath.split("/").length === 2) {
                const idOrHandle = subPath.slice(1);
                const body = await parseBody(req);
                try {
                    const updated = await patchPartnerCreator(query, idOrHandle, body, { workspaceId });
                    if (!updated) {
                        return sendJson(req, res, 404, { error: "not_found", message: `Creator '${idOrHandle}' not found` });
                    }
                    return sendJson(req, res, 200, {
                        ok: true,
                        updatedFields: updated.updatedFields,
                        museMetrics: updated.creator?.instagramInsights?.museMetrics || null,
                        creator: updated.creator,
                    });
                } catch (err: any) {
                    return sendJson(req, res, 422, { error: "validation_error", message: err?.message || "Invalid patch payload" });
                }
            }

            return sendJson(req, res, 404, { error: "not_found", message: `Unknown route: ${method} ${pathname}` });
        } catch (err: any) {
            return sendJson(req, res, 500, { error: "internal_error", message: err?.message || "Unexpected server error" });
        }
    };
}

const tenantScopedPgQuery: QueryFn = <T = any>(sql: string, params?: any[]) =>
    withTenantTransaction(DEFAULT_WORKSPACE_ID, (tx) => tx<T>(sql, params));

export default createPartnerCreatorsHandler(tenantScopedPgQuery);
