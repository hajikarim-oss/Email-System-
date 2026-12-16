/**
 * TBM Outreach Bounce Guard (Fail-Open Safety Layer)
 * (server/bounceGuard.ts)
 *
 * Layer A (Pre-Launch):
 *   - Removes syntax-invalid, previously suppressed, previously bounced, and dead-MX (NXDOMAIN) emails
 *     before Smartlead upload.
 *   - Detects single-enterprise-domain velocity spikes (>30 leads at same corporate domain like @pg.com)
 *     and recommends a safe daily cap (25/day) so corporate gateways don't quarantine the campaign.
 *   - 100% fail-open: transient DNS timeouts or DB errors NEVER block campaign creation or sending.
 *
 * Layer B (Live Circuit Breaker):
 *   - Checks ACTIVE campaigns with >= 30 sends AND >= 3 bounces AND >= 3.0% bounce rate.
 *   - Auto-pauses in Smartlead + Postgres so a bad lead list stops early instead of damaging all mailboxes.
 */

import dns from "node:dns/promises";
import https from "node:https";
import { pgQuery } from "./pg";
import { smartleadPrimary } from "./smartleadKeys";

const EMAIL_SYNTAX_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const FREE_EMAIL_DOMAINS = new Set([
    "gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "yahoo.co.in",
    "outlook.com", "hotmail.com", "live.com", "icloud.com", "me.com",
    "rediffmail.com", "protonmail.com", "proton.me", "ymail.com", "aol.com",
]);

// In-memory MX cache (TTL 6 hours) so repeated launches are instant (<1ms)
const mxCache = new Map<string, { valid: boolean; checkedAt: number }>();
const MX_TTL_MS = 6 * 60 * 60 * 1000;

async function hasValidMailDomain(domain: string): Promise<boolean> {
    const dom = domain.toLowerCase().trim();
    if (!dom || !dom.includes(".")) return false;
    if (FREE_EMAIL_DOMAINS.has(dom)) return true;

    const cached = mxCache.get(dom);
    if (cached && Date.now() - cached.checkedAt < MX_TTL_MS) {
        return cached.valid;
    }

    try {
        const result = await Promise.race([
            dns.resolveMx(dom).then((records) => Array.isArray(records) && records.length > 0),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 2500)), // Fail-open on timeout
        ]);
        if (result) {
            mxCache.set(dom, { valid: true, checkedAt: Date.now() });
            return true;
        }
        // RFC 5321 fallback: domain might accept mail on A record without MX
        const hasA = await Promise.race([
            dns.resolve4(dom).then((ips) => Array.isArray(ips) && ips.length > 0),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 1500)),
        ]).catch(() => false);
        mxCache.set(dom, { valid: hasA, checkedAt: Date.now() });
        return hasA;
    } catch (err: any) {
        const code = String(err?.code || "").toUpperCase();
        // Only reject on definitive "domain does not exist / no mail records"
        if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") {
            const hasA = await dns.resolve4(dom).then((ips) => ips.length > 0).catch(() => false);
            mxCache.set(dom, { valid: hasA, checkedAt: Date.now() });
            return hasA;
        }
        // Transient network/DNS error -> fail-open so we never block valid campaigns
        return true;
    }
}

export interface BounceGuardResult<T> {
    cleanLeads: T[];
    totalInput: number;
    removedInvalidSyntax: number;
    removedPreviouslyBouncedOrSuppressed: number;
    removedDeadMxDomain: number;
    enterpriseDomainSpike: { domain: string; count: number } | null;
    recommendedDailyCap: number | null;
    warnings: string[];
}

export async function filterLeadsWithBounceGuard<T extends { email?: string }>(
    rawLeads: T[]
): Promise<BounceGuardResult<T>> {
    const warnings: string[] = [];
    if (!Array.isArray(rawLeads) || rawLeads.length === 0) {
        return {
            cleanLeads: rawLeads || [],
            totalInput: 0,
            removedInvalidSyntax: 0,
            removedPreviouslyBouncedOrSuppressed: 0,
            removedDeadMxDomain: 0,
            enterpriseDomainSpike: null,
            recommendedDailyCap: null,
            warnings,
        };
    }

    try {
        // 1. Syntax check + deduplicate inside batch
        let removedInvalidSyntax = 0;
        const syntaxValid: T[] = [];
        const uniqueEmails: string[] = [];
        const seenInBatch = new Set<string>();

        for (const lead of rawLeads) {
            const em = String(lead?.email || "").trim().toLowerCase();
            if (!em || !EMAIL_SYNTAX_RE.test(em)) {
                removedInvalidSyntax++;
                continue;
            }
            if (seenInBatch.has(em)) continue;
            seenInBatch.add(em);
            syntaxValid.push(lead);
            uniqueEmails.push(em);
        }

        // 2. Check Postgres for previously suppressed or previously bounced emails (fail-open)
        const blockedEmails = new Set<string>();
        if (uniqueEmails.length > 0) {
            try {
                const [supRows, bounceRows] = await Promise.all([
                    pgQuery<{ email: string }>(
                        `SELECT lower(email) AS email FROM "SuppressedEmail" WHERE lower(email) = ANY($1::text[])`,
                        [uniqueEmails]
                    ).catch(() => []),
                    pgQuery<{ email: string }>(
                        `SELECT DISTINCT lower(l.email) AS email
                         FROM "EmailEvent" e
                         JOIN "Lead" l ON l.id = e."leadId"
                         WHERE e."eventType" IN ('bounced', 'email_bounce', 'hard_bounce')
                           AND lower(l.email) = ANY($1::text[])`,
                        [uniqueEmails]
                    ).catch(() => []),
                ]);
                for (const r of supRows || []) if (r.email) blockedEmails.add(r.email);
                for (const r of bounceRows || []) if (r.email) blockedEmails.add(r.email);
            } catch (dbErr: any) {
                console.warn("[BounceGuard] DB suppression/bounce lookup skipped (fail-open):", dbErr?.message);
            }
        }

        let removedPreviouslyBouncedOrSuppressed = 0;
        const afterHistory: T[] = [];
        const uniqueDomains = new Set<string>();
        for (const lead of syntaxValid) {
            const em = String(lead.email || "").trim().toLowerCase();
            if (blockedEmails.has(em)) {
                removedPreviouslyBouncedOrSuppressed++;
                continue;
            }
            afterHistory.push(lead);
            const dom = em.split("@")[1];
            if (dom) uniqueDomains.add(dom);
        }

        // 3. Parallel DNS MX check on unique domains (concurrency 15, fail-open)
        const deadDomains = new Set<string>();
        const domainList = Array.from(uniqueDomains);
        const CONC = 15;
        for (let i = 0; i < domainList.length; i += CONC) {
            const chunk = domainList.slice(i, i + CONC);
            const checks = await Promise.all(
                chunk.map(async (d) => ({ d, ok: await hasValidMailDomain(d) }))
            );
            for (const c of checks) {
                if (!c.ok) deadDomains.add(c.d);
            }
        }

        let removedDeadMxDomain = 0;
        const cleanLeads: T[] = [];
        const corpDomainCounts = new Map<string, number>();

        for (const lead of afterHistory) {
            const em = String(lead.email || "").trim().toLowerCase();
            const dom = em.split("@")[1] || "";
            if (deadDomains.has(dom)) {
                removedDeadMxDomain++;
                continue;
            }
            cleanLeads.push(lead);
            if (dom && !FREE_EMAIL_DOMAINS.has(dom)) {
                corpDomainCounts.set(dom, (corpDomainCounts.get(dom) || 0) + 1);
            }
        }

        // 4. Enterprise single-domain velocity check (>30 leads at same corporate domain)
        let enterpriseDomainSpike: { domain: string; count: number } | null = null;
        for (const [domain, count] of corpDomainCounts.entries()) {
            if (count > 30 && (!enterpriseDomainSpike || count > enterpriseDomainSpike.count)) {
                enterpriseDomainSpike = { domain, count };
            }
        }

        let recommendedDailyCap: number | null = null;
        if (enterpriseDomainSpike) {
            recommendedDailyCap = 25;
            warnings.push(
                `Enterprise velocity guard: ${enterpriseDomainSpike.count} leads target @${enterpriseDomainSpike.domain} — daily cap safely throttled to 25/day to prevent corporate quarantine.`
            );
        }

        const totalRemoved = removedInvalidSyntax + removedPreviouslyBouncedOrSuppressed + removedDeadMxDomain;
        if (totalRemoved > 0) {
            warnings.push(
                `Bounce Guard removed ${totalRemoved}/${rawLeads.length} risky emails (syntax=${removedInvalidSyntax}, priorBounce/suppressed=${removedPreviouslyBouncedOrSuppressed}, deadMX=${removedDeadMxDomain}).`
            );
        }

        return {
            cleanLeads,
            totalInput: rawLeads.length,
            removedInvalidSyntax,
            removedPreviouslyBouncedOrSuppressed,
            removedDeadMxDomain,
            enterpriseDomainSpike,
            recommendedDailyCap,
            warnings,
        };
    } catch (err: any) {
        // 100% Fail-open: never break campaign creation
        console.warn("[BounceGuard] Unexpected error, failing open:", err?.message);
        return {
            cleanLeads: rawLeads,
            totalInput: rawLeads.length,
            removedInvalidSyntax: 0,
            removedPreviouslyBouncedOrSuppressed: 0,
            removedDeadMxDomain: 0,
            enterpriseDomainSpike: null,
            recommendedDailyCap: null,
            warnings: [],
        };
    }
}

function smartleadPost(endpoint: string, body: any, apiKey: string): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
        const sep = endpoint.includes("?") ? "&" : "?";
        const url = `https://server.smartlead.ai/api/v1${endpoint}${sep}api_key=${apiKey}`;
        const payload = JSON.stringify(body);
        const req = https.request(
            url,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(payload),
                },
            },
            (res) => {
                let text = "";
                res.on("data", (c) => (text += c));
                res.on("end", () => {
                    try {
                        resolve({ status: res.statusCode || 200, data: JSON.parse(text || "{}") });
                    } catch {
                        resolve({ status: res.statusCode || 200, data: text });
                    }
                });
            }
        );
        req.on("error", reject);
        req.write(payload);
        req.end();
    });
}

/**
 * Layer B: Live Auto-Pause Circuit Breaker
 * Automatically pauses any ACTIVE campaign with >= 30 sent, >= 3 bounces, and >= 3.0% bounce rate.
 */
export async function enforceLiveBounceCircuitBreaker(): Promise<{ checked: number; autoPaused: string[] }> {
    const apiKey = smartleadPrimary();
    if (!apiKey) return { checked: 0, autoPaused: [] };

    try {
        const risky = await pgQuery<{
            id: string;
            name: string;
            providerCampaignId: string;
            sentCount: number;
            bounceCount: number;
        }>(
            `SELECT id, name, "providerCampaignId", "sentCount", "bounceCount"
             FROM "Campaign"
             WHERE status = 'ACTIVE'
               AND "providerCampaignId" IS NOT NULL
               AND "sentCount" >= 30
               AND "bounceCount" >= 3
               AND ("bounceCount"::float / NULLIF("sentCount", 0)) >= 0.03
               AND "createdAt" >= NOW() - INTERVAL '30 days'`
        );

        const autoPaused: string[] = [];
        for (const camp of risky || []) {
            const pct = ((camp.bounceCount / camp.sentCount) * 100).toFixed(2);
            try {
                const res = await smartleadPost(
                    `/campaigns/${camp.providerCampaignId}/status`,
                    { status: "PAUSED" },
                    apiKey
                );
                if (res.status >= 200 && res.status < 300) {
                    await pgQuery(
                        `UPDATE "Campaign" SET status = 'PAUSED', "updatedAt" = NOW() WHERE id = $1`,
                        [camp.id]
                    );
                    const msg = `#${camp.providerCampaignId} "${camp.name}" (${camp.bounceCount}/${camp.sentCount} = ${pct}% bounce)`;
                    autoPaused.push(msg);
                    console.warn(`[BounceGuard] 🛑 AUTO-PAUSED high-bounce campaign ${msg}`);
                }
            } catch (pauseErr: any) {
                console.warn(`[BounceGuard] Failed to auto-pause #${camp.providerCampaignId}:`, pauseErr?.message);
            }
        }
        return { checked: (risky || []).length, autoPaused };
    } catch (err: any) {
        console.warn("[BounceGuard] Circuit breaker check warning:", err?.message);
        return { checked: 0, autoPaused: [] };
    }
}
