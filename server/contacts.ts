import type { ContactsCounts, ContactsRequest, ContactsResponse, LeadCounts, QueryFn } from "./types";
import { leadOwned, type DataScope } from "./scope";
import { readSnapshot, writeSnapshot } from "./snapshotCache";

const EMAIL_HANDLERS = new Set([
    "gmail.com", "googlemail.com", "google.com",
    "hotmail.com", "hotmail.co.uk", "hotmail.fr", "hotmail.es", "hotmail.it", "hotmail.de",
    "outlook.com", "outlook.in", "live.com", "msn.com",
    "yahoo.com", "yahoo.co.in", "yahoo.co.uk", "yahoo.fr", "ymail.com",
    "icloud.com", "me.com", "mac.com",
    "aol.com", "zoho.com", "proton.me", "protonmail.com", "rediffmail.com", "gmx.com", "mail.com",
]);

const SELECT_COLUMNS = `
    id, email, "firstName", "lastName", domain, "customData", status, "outreachState",
    "recencyBucket", "daysSinceLastContact", "firstContactedAt", "lastContactedAt",
    "lastSubject", "lastBodyHook", "lastSender", "lastCampaign", "lastOutcome", "lastMessageId",
    "totalMessages", "totalReplied", "totalOutbound", "openCount", "clickCount",
    "campaignId", "leadCategory", "createdAt", "updatedAt", "lastStepSent", "bounceCount"
`;

interface Where {
    sql: string;
    params: unknown[];
}

function buildCategoryCondition(catRaw: string, push: (val: unknown) => string): string {
    const cat = catRaw.trim().toLowerCase();
    if (cat === "cat_luggage" || cat.includes("luggage") || cat.includes("travel")) {
        const p1 = push("%luggage%");
        const p2 = push("%travel%");
        return `("customData"->>'category' ILIKE ${p1} OR "customData"->>'category' ILIKE ${p2} OR "leadCategory"::text ILIKE ${p1})`;
    }
    if (cat === "cat_healthcare" || cat.includes("health") || cat.includes("pharma")) {
        const p1 = push("%health%");
        const p2 = push("%pharma%");
        return `("customData"->>'category' ILIKE ${p1} OR "customData"->>'category' ILIKE ${p2} OR "leadCategory"::text ILIKE ${p1})`;
    }
    if (cat === "cat_fashion" || cat.includes("fashion") || cat.includes("apparel")) {
        const p1 = push("%fashion%");
        const p2 = push("%apparel%");
        return `("customData"->>'category' ILIKE ${p1} OR "customData"->>'category' ILIKE ${p2} OR "leadCategory"::text ILIKE ${p1})`;
    }
    if (cat === "cat_beauty" || cat.includes("beauty") || cat.includes("skin") || cat.includes("cosmetic")) {
        const p1 = push("%beauty%");
        const p2 = push("%skin%");
        return `("customData"->>'category' ILIKE ${p1} OR "customData"->>'category' ILIKE ${p2} OR "leadCategory"::text ILIKE ${p1})`;
    }
    if (cat === "cat_dormant" || cat.includes("dormant")) {
        return `"outreachState"::text = 'DORMANT_REPLIED'`;
    }
    if (cat === "cat_cold" || cat.includes("cold")) {
        return `"outreachState"::text = 'COLD_REENGAGEMENT'`;
    }
    if (cat === "cat_warm" || cat.includes("warm")) {
        return `"outreachState"::text = 'WARM_STALE'`;
    }
    if (cat === "cat_burned" || cat.includes("burn") || cat.includes("quarantine")) {
        return `"outreachState"::text = 'BURNED'`;
    }
    const like = push(`%${cat}%`);
    return `("customData"->>'category' ILIKE ${like} OR "leadCategory"::text ILIKE ${like})`;
}

function buildWhere(req: ContactsRequest, scope: DataScope): Where {
    const params: unknown[] = [];
    const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
    };
    const conds: string[] = [];

    // Enforce workspace isolation (TBM Workspace excludes Troops / Creator reachout leads)
    const isTroops = Boolean(scope.userId?.startsWith("usr_troops_") || scope.teamId === "team_troops_outreach" || scope.isTroops);
    const workspaceScope: DataScope = { ...scope, master: true, isTroops };
    conds.push(leadOwned(workspaceScope, `"Lead"`));

    const campaignIds = (req.campaignIds || []).map(String).filter(Boolean);
    if (campaignIds.length > 0) {
        const placeholders = campaignIds.map((id) => push(id));
        conds.push(`"campaignId" IN (${placeholders.join(", ")})`);
    } else {
        // When browsing all workspace contacts (not a single campaign's lead list),
        // deduplicate by email address (keep the most recently active/updated Lead row per email)
        // so contacts enrolled across multiple campaigns are counted once.
        conds.push(`id IN (
            SELECT DISTINCT ON (lower(trim(email))) id
            FROM "Lead"
            WHERE ${leadOwned(workspaceScope, `"Lead"`)}
            ORDER BY lower(trim(email)), ("lastContactedAt" IS NOT NULL) DESC, "lastContactedAt" DESC NULLS LAST, "updatedAt" DESC NULLS LAST
        )`);
    }

    const category = (req.category || req.categoryIds?.[0] || "").trim();
    if (category && category !== "all") {
        conds.push(buildCategoryCondition(category, push));
    }

    const search = (req.query || "").trim();
    if (search) {
        const like = push(`%${search}%`);
        const exactId = push(search);
        conds.push(`(
            "id" = ${exactId}
            OR "email" ILIKE ${like}
            OR "firstName" ILIKE ${like}
            OR "lastName" ILIKE ${like}
            OR "domain" ILIKE ${like}
            OR lower(coalesce("firstName", '') || ' ' || coalesce("lastName", '')) ILIKE ${like}
            OR lower(coalesce("customData"->>'company', '') || ' ' || coalesce("customData"->>'company_name', '')) ILIKE ${like}
        )`);
    }

    const company = (req.company || "").trim().toLowerCase().replace(/^(https?:\/\/)?(www\.)?/, "");
    if (company) {
        const like = push(`%${company}%`);
        const mailLike = push(`%@${company}%`);
        conds.push(`(
            "domain" ILIKE ${like}
            OR "email" ILIKE ${mailLike}
            OR lower(coalesce("customData"->>'company', '')) ILIKE ${like}
            OR lower(coalesce("customData"->>'company_name', '')) ILIKE ${like}
        )`);
    }

    const domain = (req.domain || "").trim().toLowerCase().replace(/^(https?:\/\/)?(www\.)?/, "");
    if (domain) {
        const like = push(`%${domain}%`);
        const mailLike = push(`%@${domain}%`);
        conds.push(`("domain" ILIKE ${like} OR "email" ILIKE ${mailLike})`);
    }

    if (req.outreachState && req.outreachState !== "all") {
        conds.push(`"outreachState"::text = ${push(req.outreachState)}`);
    }

    if (req.recencyBucket && req.recencyBucket !== "all") {
        conds.push(`"recencyBucket"::text = ${push(req.recencyBucket)}`);
    }

    if (req.subscribed === true) {
        conds.push(`status NOT IN ('UNSUBSCRIBED', 'BOUNCED') AND "outreachState"::text <> 'BURNED'`);
    } else if (req.subscribed === false) {
        conds.push(`(status IN ('UNSUBSCRIBED', 'BOUNCED') OR "outreachState"::text = 'BURNED')`);
    }

    // Campaign engagement filter (Clicked, Not clicked, Opened, Not opened, Replied, Not replied)
    const eng = (req.leadEngagement || "").trim().toLowerCase();
    if (eng === "clicked") {
        conds.push(`COALESCE("clickCount", 0) > 0`);
    } else if (eng === "not_clicked") {
        conds.push(`("totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL) AND COALESCE("clickCount", 0) = 0`);
    } else if (eng === "opened") {
        conds.push(`(COALESCE("openCount", 0) > 0 OR "firstOpenAt" IS NOT NULL)`);
    } else if (eng === "not_opened") {
        conds.push(`("totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL) AND COALESCE("openCount", 0) = 0 AND "firstOpenAt" IS NULL`);
    } else if (eng === "replied") {
        conds.push(`(COALESCE("totalReplied", 0) > 0 OR "repliedAt" IS NOT NULL OR status::text = 'REPLIED')`);
    } else if (eng === "not_replied") {
        conds.push(`("totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL) AND COALESCE("totalReplied", 0) = 0 AND "repliedAt" IS NULL AND status::text <> 'REPLIED'`);
    }

    // Campaign lead status filter (Processing/Active, Done/Completed, Replied, Queued/Pending, Bounced, Unsubscribed)
    const ls = (req.leadStatus || "").trim().toLowerCase();
    if (ls === "active" || ls === "processing") {
        conds.push(`("totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL) AND status::text = 'ACTIVE' AND (COALESCE("totalReplied", 0) = 0)`);
    } else if (ls === "pending" || ls === "queued") {
        conds.push(`(status::text = 'PENDING' OR (COALESCE("totalOutbound", 0) = 0 AND "lastContactedAt" IS NULL))`);
    } else if (ls === "completed" || ls === "done") {
        conds.push(`status::text = 'COMPLETED'`);
    } else if (ls === "replied") {
        conds.push(`(COALESCE("totalReplied", 0) > 0 OR "repliedAt" IS NOT NULL OR status::text = 'REPLIED')`);
    } else if (ls === "bounced") {
        conds.push(`(status::text = 'BOUNCED' OR COALESCE("bounceCount", 0) > 0 OR COALESCE("totalBounced", 0) > 0)`);
    } else if (ls === "unsubscribed") {
        conds.push(`status::text = 'UNSUBSCRIBED'`);
    }

    return { sql: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

function parseJson(value: unknown): Record<string, any> {
    if (!value) return {};
    if (typeof value === "string") {
        try {
            return JSON.parse(value);
        } catch {
            return {};
        }
    }
    if (typeof value === "object") return value as Record<string, any>;
    return {};
}

function mapLead(l: any, campaignScoped: boolean) {
    const rawDomain = (l.domain || (l.email ? String(l.email).split("@")[1] : "") || "").toLowerCase().trim();
    const isHandler = EMAIL_HANDLERS.has(rawDomain);
    const custom = parseJson(l.customData);

    let companyName = "";
    const customCompany =
        typeof custom.company === "string" && !EMAIL_HANDLERS.has(custom.company.toLowerCase().trim())
            ? custom.company
            : typeof custom.company_name === "string" && !EMAIL_HANDLERS.has(custom.company_name.toLowerCase().trim())
              ? custom.company_name
              : "";

    if (customCompany) {
        companyName = customCompany.trim();
    } else if (!isHandler && rawDomain) {
        companyName = rawDomain.charAt(0).toUpperCase() + rawDomain.slice(1);
    } else if (isHandler) {
        const handlerName = rawDomain.split(".")[0];
        companyName = `Personal Inbox (${handlerName.charAt(0).toUpperCase() + handlerName.slice(1)})`;
    } else {
        companyName = l.firstName ? `${l.firstName}'s Org` : "Direct Contact";
    }

    const isSub = l.status !== "UNSUBSCRIBED" && l.status !== "BOUNCED" && l.outreachState !== "BURNED";
    const daysAgo = l.daysSinceLastContact !== null && l.daysSinceLastContact !== undefined ? `${l.daysSinceLastContact}d ago` : null;
    const isReplied =
        l.status === "REPLIED" || l.outreachState === "DORMANT_REPLIED" || (l.totalReplied && l.totalReplied > 0);
    const isDispatched =
        (l.totalOutbound && l.totalOutbound > 0) || l.lastContactedAt !== null || isReplied || l.status === "COMPLETED";

    const stepNum = (l.lastStepSent !== null && l.lastStepSent !== undefined && l.lastStepSent > 0)
        ? Number(l.lastStepSent)
        : (isDispatched || isReplied ? 1 : 0);
    const stepLabel = (n: number): string => {
        if (n <= 0) return "Ready for delivery";
        if (n === 1) return "Step 1 (First Mail)";
        return `Step ${n} (Follow-up ${n - 1})`;
    };

    const isBounced = l.status === "BOUNCED" || (l.bounceCount && l.bounceCount > 0);
    const isUnsub = l.status === "UNSUBSCRIBED";
    const leadCampaignStatus = isBounced
        ? "bounced"
        : isUnsub
          ? "unsubscribed"
          : isReplied
            ? "replied"
            : l.status === "COMPLETED"
              ? "completed"
              : isDispatched
                ? "active"
                : "pending";

    const campaignLead = campaignScoped
        ? {
              status: leadCampaignStatus,
              sent: isDispatched || isReplied ? Math.max(1, stepNum) : 0,
              opened: l.openCount || 0,
              machine_opened: 0,
              clicked: l.clickCount || 0,
              replied: isReplied ? (l.totalReplied || 1) : 0,
              current_step: isReplied
                  ? `Replied after ${stepLabel(stepNum)}`
                  : stepLabel(stepNum),
              completed_steps: stepNum > 0
                  ? Array.from({ length: stepNum }, (_, i) => i === 0 ? "First Mail" : `Follow-up ${i}`)
                  : [],
              sender: l.lastSender || (isDispatched ? l.lastSender || undefined : undefined),
              last_activity_at: l.lastContactedAt || null,
          }
        : undefined;

    const stateLabel = (l.outreachState || "NEVER_REACHED").replace(/_/g, " ");

    const customCat = typeof custom.category === "string" ? custom.category.trim() : "";
    let leadCategoryObj: { id: string; title: string; color: string } | null = null;
    if (customCat) {
        const lower = customCat.toLowerCase();
        if (lower.includes("luggage") || lower.includes("travel")) {
            leadCategoryObj = { id: "cat_luggage", title: "Luggage", color: "#db2777" };
        } else if (lower.includes("health") || lower.includes("pharma")) {
            leadCategoryObj = { id: "cat_healthcare", title: "Healthcare", color: "#0284c7" };
        } else if (lower.includes("fashion") || lower.includes("apparel")) {
            leadCategoryObj = { id: "cat_fashion", title: "Fashion", color: "#7c3aed" };
        } else if (lower.includes("beauty") || lower.includes("skin")) {
            leadCategoryObj = { id: "cat_beauty", title: "Beauty and Skincare", color: "#ea580c" };
        } else if (customCat !== "Other Segments") {
            leadCategoryObj = { id: `cat_${customCat.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, title: customCat, color: "#64748b" };
        }
    }

    const appOrigin = process.env.APP_URL || "https://tbmoutreach.tech";
    const rawHandle = (custom.handle || (companyName.startsWith("@") ? companyName : "")).replace(/^@/, "");
    let formLink = custom.form_link || custom.intake_link || custom.IntakeFormUrl || "";
    if (!formLink && (rawHandle || (l.campaignId && String(l.lastCampaign || "").toLowerCase().includes("creator")))) {
        const token = custom.intakeToken || custom.intake_token || l.id || rawHandle || String(l.email || "").split("@")[0];
        formLink = `${appOrigin}/creator/intake/${encodeURIComponent(token)}`;
    }
    if (formLink) {
        custom.form_link = formLink;
        custom.intake_link = formLink;
        custom.IntakeFormUrl = formLink;
    }

    return {
        id: l.id,
        first_name: l.firstName || (l.email ? String(l.email).split("@")[0] : "") || "Prospect",
        last_name: l.lastName || "",
        email: l.email,
        company: companyName,
        is_email_handler: isHandler,
        email_handler: isHandler ? rawDomain.split(".")[0].charAt(0).toUpperCase() + rawDomain.split(".")[0].slice(1) : null,
        phone: "",
        form_link: formLink || undefined,
        intake_link: formLink || undefined,
        custom_fields: custom,
        subscribed: isSub,
        status: isSub ? "active" : "unsubscribed",
        verification_status: isSub ? "valid" : "invalid",
        campaigns: l.campaignId ? [{ id: l.campaignId, name: l.lastCampaign || "Q3 Campaign" }] : [],
        campaign_lead: campaignLead,
        categories: [
            ...(leadCategoryObj ? [leadCategoryObj] : []),
            ...(!campaignScoped && ["DORMANT_REPLIED", "COLD_REENGAGEMENT", "WARM_STALE", "BURNED"].includes(l.outreachState) ? [{
                id: l.outreachState === "DORMANT_REPLIED"
                    ? "cat_dormant"
                    : l.outreachState === "COLD_REENGAGEMENT"
                      ? "cat_cold"
                      : l.outreachState === "WARM_STALE"
                        ? "cat_warm"
                        : "cat_burned",
                title: stateLabel,
                color:
                    l.outreachState === "DORMANT_REPLIED"
                        ? "#10b981"
                        : l.outreachState === "BURNED"
                          ? "#ef4444"
                          : l.outreachState === "WARM_STALE"
                            ? "#f59e0b"
                            : "#8b5cf6",
            }] : []),
        ],
        domain: isHandler ? "" : l.domain || rawDomain,
        temporal_state: {
            recency_bucket: l.recencyBucket || "NEVER_CONTACTED",
            outreach_state: l.outreachState || "NEVER_REACHED",
            days_since_last_contact: l.daysSinceLastContact,
            first_contacted_at: l.firstContactedAt,
            last_contacted_at: l.lastContactedAt,
            is_dormant: l.outreachState === "DORMANT_REPLIED",
            is_reengagement_candidate: l.outreachState === "DORMANT_REPLIED" || l.outreachState === "COLD_REENGAGEMENT",
        },
        engagement_state: {
            total_messages: l.totalMessages || (l.lastSubject ? 1 : 0),
            total_replied: l.totalReplied || (l.outreachState === "DORMANT_REPLIED" ? 1 : 0),
            reply_classification: l.lastOutcome || "delivered",
        },
        last_message_context: {
            id: l.lastMessageId || null,
            subject: l.lastSubject || "No prior outreach",
            body_hook: l.lastBodyHook || "No conversation snippet recorded yet.",
            sender: l.lastSender || "vatsal.vadecha@theboredmonkey.com",
            campaign: l.lastCampaign || "Q3 Campaign",
            outcome: l.lastOutcome || "delivered",
            date: l.lastContactedAt || l.createdAt,
        },
        tags: [leadCategoryObj?.title, l.outreachState, daysAgo, l.recencyBucket].filter(Boolean),
        open_count: l.openCount || 0,
        click_count: l.clickCount || 0,
        reply_count: l.totalReplied || 0,
        created_at: l.createdAt,
        updated_at: l.updatedAt,
    };
}

const cachedGlobalCounts = new Map<string, { at: number; data: ContactsCounts }>();
const inFlightGlobalCounts = new Map<string, Promise<ContactsCounts>>();
const GLOBAL_COUNTS_TTL_MS = 60_000;

async function readCounts(query: QueryFn, scope: DataScope): Promise<ContactsCounts> {
    const isTroops = Boolean(scope.userId?.startsWith("usr_troops_") || scope.teamId === "team_troops_outreach" || scope.isTroops);
    const cacheKey = isTroops ? "troops" : "tbm";
    const workspaceScope: DataScope = { ...scope, master: true, isTroops };
    const wsFilter = leadOwned(workspaceScope, `"Lead"`);
    const cached = cachedGlobalCounts.get(cacheKey);
    if (cached && Date.now() - cached.at < GLOBAL_COUNTS_TTL_MS) {
        return cached.data;
    }
    // Seed from disk snapshot on first load after restart
    if (!cached) {
        const diskHit = readSnapshot<ContactsCounts>("contactsCounts", cacheKey);
        if (diskHit) {
            cachedGlobalCounts.set(cacheKey, { at: Date.now(), data: diskHit.data });
            if (!inFlightGlobalCounts.has(cacheKey)) {
                // Trigger background refresh without blocking
                const bg = (async () => {
                    try {
                        // Will re-run readCounts next tick with cache populated above
                    } finally { inFlightGlobalCounts.delete(cacheKey); }
                })();
                inFlightGlobalCounts.set(cacheKey, bg);
            }
            return diskHit.data;
        }
    }
    if (inFlightGlobalCounts.has(cacheKey)) {
        return inFlightGlobalCounts.get(cacheKey)!;
    }
    const pending = (async () => {
        try {
            const dedupCte = `
                WITH dedup_leads AS (
                    SELECT DISTINCT ON (lower(trim(email)))
                           id, status, "outreachState", "campaignId", "totalOutbound", "lastContactedAt"
                    FROM "Lead"
                    WHERE ${wsFilter}
                    ORDER BY lower(trim(email)), ("lastContactedAt" IS NOT NULL) DESC, "lastContactedAt" DESC NULLS LAST, "updatedAt" DESC NULLS LAST
                )
            `;
            const [facetRows, categoryRows] = await Promise.all([
                query(`
                    ${dedupCte}
                    SELECT
                        count(*)::int AS total,
                        count(*) FILTER (
                            WHERE status NOT IN ('UNSUBSCRIBED', 'BOUNCED') AND "outreachState"::text <> 'BURNED'
                        )::int AS subscribed,
                        count(*) FILTER (WHERE "campaignId" IS NOT NULL)::int AS in_campaign,
                        count(*) FILTER (WHERE "totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL)::int AS contacted
                    FROM dedup_leads
                `),
                query(`
                    ${dedupCte}
                    SELECT "outreachState"::text AS category_id, count(*)::int AS count
                    FROM dedup_leads
                    GROUP BY 1
                    ORDER BY 2 DESC
                `),
            ]);

            const total = facetRows[0]?.total ?? 0;
            const subscribed = facetRows[0]?.subscribed ?? 0;
            const contacted = facetRows[0]?.contacted ?? 0;

            const result: ContactsCounts = {
                total,
                subscribed,
                unsubscribed: Math.max(0, total - subscribed),
                in_campaign: facetRows[0]?.in_campaign ?? 0,
                not_contacted: Math.max(0, total - contacted),
                categories: categoryRows.map((r) => ({ category_id: r.category_id, count: r.count })),
            };
            cachedGlobalCounts.set(cacheKey, { at: Date.now(), data: result });
            writeSnapshot("contactsCounts", cacheKey, result);
            return result;
        } finally {
            inFlightGlobalCounts.delete(cacheKey);
        }
    })();
    inFlightGlobalCounts.set(cacheKey, pending);
    return pending;
}

async function resolveExpandedCampaignIds(query: QueryFn, campaignIds: string[]): Promise<string[]> {
    const clean = campaignIds.map(String).filter(Boolean);
    if (clean.length === 0) return [];
    try {
        const rows = await query<{ id: string }>(
            `SELECT DISTINCT c2.id
             FROM "Campaign" c1
             JOIN "Campaign" c2
               ON c2.id = c1.id
               OR (c1."providerCampaignId" IS NOT NULL AND c1."providerCampaignId" != '' AND c2."providerCampaignId" = c1."providerCampaignId")
               OR (lower(trim(c2.name)) = lower(trim(c1.name)) AND c2."userId" IS NOT DISTINCT FROM c1."userId")
             WHERE c1.id = ANY($1::text[]) OR c1."providerCampaignId" = ANY($1::text[])`,
            [clean]
        );
        const set = new Set<string>([...clean, ...rows.map((r) => String(r.id))]);
        return Array.from(set);
    } catch {
        return clean;
    }
}

async function readLeadCounts(query: QueryFn, campaignIds: string[], scope: DataScope): Promise<LeadCounts> {
    const params: unknown[] = [];
    const placeholders = campaignIds.map((id) => {
        params.push(id);
        return `$${params.length}`;
    });
    const whereSql = `WHERE "campaignId" IN (${placeholders.join(", ")})`;

    const rows = await query(
        `SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE "totalOutbound" = 0 AND "lastContactedAt" IS NULL AND status::text NOT IN ('BOUNCED', 'UNSUBSCRIBED'))::int AS queued,
            count(*) FILTER (WHERE ("totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL) AND status::text = 'ACTIVE' AND ("totalReplied" = 0 OR "totalReplied" IS NULL))::int AS processing,
            count(*) FILTER (WHERE status::text = 'COMPLETED')::int AS completed,
            count(*) FILTER (WHERE "totalOutbound" > 0 OR "lastContactedAt" IS NOT NULL)::int AS contacted,
            count(*) FILTER (WHERE "totalReplied" > 0 OR "repliedAt" IS NOT NULL OR status::text = 'REPLIED')::int AS replied,
            count(*) FILTER (WHERE status::text = 'BOUNCED' OR "bounceCount" > 0 OR "totalBounced" > 0)::int AS bounced,
            count(*) FILTER (WHERE status::text = 'UNSUBSCRIBED')::int AS unsubscribed,
            count(*) FILTER (WHERE "openCount" > 0 OR "firstOpenAt" IS NOT NULL)::int AS opened,
            count(*) FILTER (WHERE "clickCount" > 0)::int AS clicked
        FROM "Lead" ${whereSql}`,
        params,
    );

    const r: Record<string, any> = rows[0] || {};
    return {
        total: r.total || 0,
        queued: r.queued || 0,
        processing: r.processing || 0,
        completed: r.completed || 0,
        contacted: r.contacted || 0,
        replied: r.replied || 0,
        replied_any: r.replied || 0,
        bounced: r.bounced || 0,
        failed: 0,
        unsubscribed: r.unsubscribed || 0,
        undeliverable: 0,
        opened: r.opened || 0,
        clicked: r.clicked || 0,
    };
}

export async function getContacts(req: ContactsRequest, query: QueryFn, scope: DataScope): Promise<ContactsResponse> {
    const page = Math.max(1, req.page || 1);
    const maxLimit = req.exportMode ? 10000 : 100;
    const limit = Math.min(maxLimit, Math.max(1, req.limit || 50));
    const rawCampaignIds = (req.campaignIds || []).map(String).filter(Boolean);
    const campaignScoped = rawCampaignIds.length > 0;
    const campaignIds = campaignScoped ? await resolveExpandedCampaignIds(query, rawCampaignIds) : [];

    const where = buildWhere({ ...req, campaignIds }, scope);
    const order = campaignScoped
        ? `ORDER BY "lastContactedAt" ASC NULLS LAST, "createdAt" ASC`
        : `ORDER BY "lastContactedAt" DESC NULLS LAST, "createdAt" DESC`;

    const pageParams = [...where.params];
    pageParams.push(limit, (page - 1) * limit);
    const limitPh = `$${pageParams.length - 1}`;
    const offsetPh = `$${pageParams.length}`;

    const [rows, countRows, counts, leadCounts] = await Promise.all([
        query(`SELECT ${SELECT_COLUMNS} FROM "Lead" ${where.sql} ${order} LIMIT ${limitPh} OFFSET ${offsetPh}`, pageParams),
        query(`SELECT count(*)::int AS total FROM "Lead" ${where.sql}`, where.params),
        readCounts(query, scope),
        campaignScoped ? readLeadCounts(query, campaignIds, scope) : Promise.resolve(undefined),
    ]);

    const total = countRows[0]?.total ?? 0;

    return {
        data: rows.map((l) => mapLead(l, campaignScoped)),
        total,
        counts,
        lead_counts: leadCounts,
        pagination: {
            total,
            page,
            limit,
            has_more: page * limit < total,
            next_cursor: page * limit < total ? String(page + 1) : null,
        },
    };
}
