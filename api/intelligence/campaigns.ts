import type { IncomingMessage, ServerResponse } from "http";
import https from "https";
import { requireUser } from "../../server/handlers/auth";
import { pgQuery, DatabaseUnavailableError } from "../../server/pg";
import { scopeFor } from "../../server/scope";
import { send } from "../../server/handlers/send";
import { smartleadPrimary, smartleadSecondary } from "../../server/smartleadKeys";
import { reconcileSmartleadCampaigns, ensureImmediateSendingSchedule } from "../../server/smartleadSync";

const SL_BASE = "https://server.smartlead.ai/api/v1";

function slApiCall(endpoint: string, method: string, body?: any, apiKey?: string): Promise<{ status: number; data: any }> {
    const key = apiKey || smartleadPrimary();
    if (!key) return Promise.resolve({ status: 503, data: { error: "no_api_key" } });
    return new Promise((resolve, reject) => {
        const sep = endpoint.includes("?") ? "&" : "?";
        const url = `${SL_BASE}${endpoint}${sep}api_key=${key}`;
        const payload = body ? JSON.stringify(body) : "";
        const req = https.request(url, {
            method,
            headers: { "Content-Type": "application/json", ...(body ? { "Content-Length": String(Buffer.byteLength(payload)) } : {}) },
        }, (res) => {
            let text = "";
            res.on("data", (c: any) => { text += c; });
            res.on("end", () => {
                try { resolve({ status: res.statusCode || 200, data: JSON.parse(text) }); }
                catch { resolve({ status: res.statusCode || 200, data: text }); }
            });
        });
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function normalizeTemplate(text: string): string {
    if (!text) return "";
    let res = text
        .replace(/\{\{\s*(\.?first_?name|CreatorName|firstName|first|fname)\s*\}\}/gi, "{{firstName}}")
        .replace(/\[\s*(Creator\s*Name|First\s*Name|Name)\s*\]/gi, "{{firstName}}")
        .replace(/\{\{\s*(\.?last_?name|lastName|last|lname|surname)\s*\}\}/gi, "{{lastName}}")
        .replace(/\[\s*(Last\s*Name|Surname)\s*\]/gi, "{{lastName}}")
        .replace(/\{\{\s*(\.?company_?name|company|CompanyName|org|organization|brand)\s*\}\}/gi, "{{company}}")
        .replace(/\[\s*(Company\s*Name|Company|Brand\s*Name|Brand|Org)\s*\]/gi, "{{company}}")
        .replace(/\{\{\s*(\.?job_?title|title|JobTitle|role|position)\s*\}\}/gi, "{{title}}")
        .replace(/\[\s*(Job\s*Title|Title|Role|Position)\s*\]/gi, "{{title}}")
        .replace(/\{\{\s*\.?Handle\s*\}\}/gi, "{{handle}}")
        .replace(/\{\{\s*\.?Category\s*\}\}/gi, "{{category}}")
        .replace(/\{\{\s*\.?Followers\s*\}\}/gi, "{{followers}}")
        .replace(/\{\{\s*(\.?IntakeFormUrl|intake_link|form_link|Link|link)\s*\}\}/gi, "{{form_link}}")
        .replace(/\[\s*Form\s*Link\s*\]/gi, "{{form_link}}");

    // Standardize anchor tags with {{form_link}} as href to display highlighted "Link"
    res = res.replace(/<a\b[^>]*href=[\x27\x22]\{\{form_link\}\}[\x27\x22][^>]*>([\s\S]*?)<\/a>/gi,
        `<a href="{{form_link}}" target="_blank" style="color: #ea580c; font-weight: 700; text-decoration: underline;">Link</a>`);

    // Wrap any remaining bare {{form_link}} not inside an href attribute into highlighted "Link" anchor
    res = res.replace(/(?<!href=[\x27\x22])\{\{form_link\}\}/gi,
        `<a href="{{form_link}}" target="_blank" style="color: #ea580c; font-weight: 700; text-decoration: underline;">Link</a>`);

    return res;
}

function deleteFromSmartlead(campaignId: string | number): Promise<boolean> {
    const keys = [smartleadPrimary(), smartleadSecondary()].filter(Boolean);
    if (!keys.length || !campaignId) return Promise.resolve(false);

    return Promise.all(
        keys.map(
            (k) =>
                new Promise<boolean>((resolve) => {
                    const url = `https://server.smartlead.ai/api/v1/campaigns/${campaignId}?api_key=${k}`;
                    const parsedUrl = new URL(url);
                    const req = https.request(
                        {
                            hostname: parsedUrl.hostname,
                            path: parsedUrl.pathname + parsedUrl.search,
                            method: "DELETE",
                            headers: { "Content-Type": "application/json" },
                        },
                        (res) => {
                            resolve(res.statusCode === 200 || res.statusCode === 204);
                        }
                    );
                    req.on("error", () => resolve(false));
                    req.setTimeout(5000, () => {
                        req.destroy();
                        resolve(false);
                    });
                    req.end();
                })
        )
    ).then((results) => results.some(Boolean));
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
        let text = "";
        req.on("data", (chunk) => { text += chunk; });
        req.on("end", () => resolve(text));
        req.on("error", () => resolve(""));
    });
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
    try {
        const user = await requireUser(req, res);
        if (!user) return;
        const scope = scopeFor(user);

        const parsedUrl = new URL(req.url || "", "http://localhost:3000");
        const pathParts = parsedUrl.pathname.split("/").filter(Boolean);

        let campIdParam: string | null = null;
        let subAction: string | null = null;

        const campaignsIdx = pathParts.findIndex((p) => p === "campaigns");
        if (campaignsIdx >= 0 && pathParts.length > campaignsIdx + 1) {
            campIdParam = pathParts[campaignsIdx + 1];
            if (pathParts.length > campaignsIdx + 2) {
                subAction = pathParts[campaignsIdx + 2];
            }
        } else if (pathParts.length > 0) {
            const last = pathParts[pathParts.length - 1];
            if (!["campaigns", "intelligence", "v1", "api"].includes(last)) {
                campIdParam = last;
            }
        }

        if (!campIdParam || ["campaigns", "intelligence", "v1", "api"].includes(campIdParam)) {
            campIdParam = parsedUrl.searchParams.get("id") || parsedUrl.searchParams.get("campaignId");
        }

        if (campIdParam && ["stats", "steps", "analytics", "logs"].includes(campIdParam)) {
            campIdParam = null;
        }

        // Handle DELETE campaign (both live DB and Smartlead)
        if (req.method === "DELETE") {
            let campId = campIdParam;

            if (!campId) {
                const rawBody = await readBody(req);
                try {
                    const parsed = JSON.parse(rawBody || "{}");
                    campId = parsed.id || parsed.campaignId;
                } catch { }
            }

            if (!campId) {
                send(res, 400, { error: "missing_campaign_id" });
                return;
            }

            // Find campaign in DB
            const existing = await pgQuery<any>(
                `SELECT id, "userId", "providerCampaignId", name FROM "Campaign" WHERE id = $1 OR "providerCampaignId" = $1 LIMIT 1`,
                [campId]
            );

            if (existing && existing.length > 0) {
                const camp = existing[0];

                // Authorization check: master can delete any campaign, team members can only delete their own
                if (!scope.master && camp.userId !== scope.userId) {
                    send(res, 403, { error: "You can only delete your own campaigns" });
                    return;
                }

                console.log(`[Campaigns DELETE] User ${user.email} deleting campaign ${camp.id} (owner: ${camp.userId})`);

                // Delete associated records
                await pgQuery(`DELETE FROM "CampaignMailbox" WHERE "campaignId" = $1`, [camp.id]);
                await pgQuery(`DELETE FROM "CampaignStep" WHERE "campaignId" = $1`, [camp.id]);
                await pgQuery(`UPDATE "Lead" SET "campaignId" = NULL WHERE "campaignId" = $1 OR "campaignId" = $2`, [camp.id, camp.providerCampaignId || camp.id]);
                await pgQuery(`DELETE FROM "Campaign" WHERE id = $1`, [camp.id]);

                // Delete from Smartlead if connected
                if (camp.providerCampaignId) {
                    await deleteFromSmartlead(camp.providerCampaignId);
                }

                console.log(`[Campaigns DELETE] ✓ Campaign deleted successfully`);
            } else {
                if (/^\d+$/.test(campId)) {
                    await deleteFromSmartlead(campId);
                }
            }

            send(res, 200, { success: true, deleted_id: campId });
            return;
        }

        // Handle POST / PUT campaign launch or start
        if (campIdParam && (subAction === "launch" || subAction === "start") && (req.method === "POST" || req.method === "PUT")) {
            const existing = await pgQuery<any>(
                `SELECT id, name, status, "userId", "providerCampaignId", "sendTimezone", "preferredSendHour", "preferredSendDays"
                 FROM "Campaign"
                 WHERE id = $1 OR "providerCampaignId" = $1 LIMIT 1`,
                [campIdParam]
            );

            if (!existing || existing.length === 0) {
                send(res, 404, { error: "campaign_not_found" });
                return;
            }

            const camp = existing[0];
            if (!scope.master && camp.userId !== scope.userId) {
                send(res, 403, { error: "unauthorized" });
                return;
            }

            const apiKey = smartleadPrimary();
            if (!apiKey) {
                send(res, 500, { error: "smartlead_api_key_not_configured" });
                return;
            }

            const tz = camp.sendTimezone || "Asia/Kolkata";
            const days = Array.isArray(camp.preferredSendDays) && camp.preferredSendDays.length > 0
                ? camp.preferredSendDays : [1, 2, 3, 4, 5];

            // 1. Fetch active leads from database
            const leads = await pgQuery<any>(
                `SELECT email, "firstName", "lastName", "customData"
                 FROM "Lead" WHERE "campaignId" = $1 AND status = 'ACTIVE'`, [camp.id]
            );
            if (leads.length === 0) {
                send(res, 400, { error: "no_active_leads", message: "Campaign has no active leads" });
                return;
            }

            // 2. Get linked mailbox Smartlead IDs
            const campOwner = await pgQuery<any>(
                `SELECT u.id, u.role, u.email FROM "Campaign" c JOIN "User" u ON u.id = c."userId" WHERE c.id = $1`, [camp.id]
            );
            const ownerEmail = (campOwner?.[0]?.email || "").toLowerCase();
            const ownerId = campOwner?.[0]?.id || "";
            const isTroops = ownerEmail.includes("pratik") || ownerEmail.includes("naveen") || ownerEmail.includes("meenakshi") ||
                ownerId === "usr_troops_0c4c79fd" || ownerId === "usr_troops_87e6f943" || ownerId === "usr_troops_4d72a76b" ||
                (camp.name || "").toLowerCase().includes("troops");
            const isMasterCamp = !isTroops && (ownerEmail.includes("monu") || ownerId === "cmtr9pp8t0000cygeyjpsz5lt");

            let slMailboxIds: number[] = [];
            if (isMasterCamp) {
                // Master account exclusively uses kumar.monu@theboredmonkey.com (Smartlead ID: 24993809)
                slMailboxIds = [24993809];
                console.log(`[Launch] Master campaign detected (#${camp.id}). Exclusively routing through kumar.monu@theboredmonkey.com (24993809)`);
            } else if (isTroops) {
                // Troops Outreach exclusively uses @tbmtroop.com mailboxes
                const mailboxRows = await pgQuery<any>(
                    `SELECT m."providerMailboxId" FROM "CampaignMailbox" cm
                     JOIN "Mailbox" m ON m.id = cm."mailboxId"
                     WHERE cm."campaignId" = $1 AND lower(m."senderEmail") LIKE '%@tbmtroop%'`, [camp.id]
                );
                slMailboxIds = mailboxRows
                    .map((m: any) => parseInt(m.providerMailboxId, 10))
                    .filter((id: number) => !isNaN(id) && id > 0);

                if (slMailboxIds.length === 0) {
                    try {
                        const mbRes = await slApiCall("/email-accounts", "GET", undefined, apiKey);
                        if (Array.isArray(mbRes.data)) {
                            slMailboxIds = mbRes.data
                                .filter((m: any) => m.is_smtp_success !== false && String(m.from_email || "").toLowerCase().includes("tbmtroop"))
                                .map((m: any) => m.id)
                                .filter(Boolean);
                        }
                    } catch { }
                }
                console.log(`[Launch] Troops campaign detected (#${camp.id}). Routing strictly through @tbmtroop.com accounts (${slMailboxIds.join(",")})`);
            } else {
                // TBM shared team pool: healthy @theboredmonkey.com (excluding Master 24993809) + healthy @tbmtroop.com
                // Explicitly scoped to these two domains so future NODD MEN dedicated mailboxes remain isolated.
                try {
                    const mbRes = await slApiCall("/email-accounts", "GET", undefined, apiKey);
                    if (Array.isArray(mbRes.data)) {
                        slMailboxIds = mbRes.data
                            .filter((m: any) => {
                                const em = String(m.from_email || "").toLowerCase();
                                return m.id !== 24993809 &&
                                    em !== "kumar.monu@theboredmonkey.com" &&
                                    m.is_smtp_success !== false &&
                                    (em.includes("theboredmonkey.com") || em.includes("tbmtroop"));
                            })
                            .map((m: any) => m.id)
                            .filter(Boolean);
                    }
                } catch { }

                if (slMailboxIds.length === 0) {
                    const mailboxRows = await pgQuery<any>(
                        `SELECT m."providerMailboxId" FROM "CampaignMailbox" cm
                         JOIN "Mailbox" m ON m.id = cm."mailboxId"
                         WHERE cm."campaignId" = $1 AND m.status = 'ACTIVE'
                           AND m."providerMailboxId" != '24993809'
                           AND lower(m."senderEmail") != 'kumar.monu@theboredmonkey.com'
                           AND (lower(m."senderEmail") LIKE '%@theboredmonkey.com' OR lower(m."senderEmail") LIKE '%@tbmtroop%')`, [camp.id]
                    );
                    slMailboxIds = mailboxRows
                        .map((m: any) => parseInt(m.providerMailboxId, 10))
                        .filter((id: number) => !isNaN(id) && id > 0 && id !== 24993809);
                }
            }
            if (slMailboxIds.length === 0) {
                send(res, 400, { error: "no_mailboxes_available" });
                return;
            }

            // 3. Resolve or create campaign on Smartlead
            let smartleadId = camp.providerCampaignId;
            if (!smartleadId) {
                const createRes = await slApiCall("/campaigns/create", "POST", { name: camp.name }, apiKey);
                if (!createRes.data?.id) {
                    send(res, 502, { error: "smartlead_campaign_creation_failed", detail: createRes.data });
                    return;
                }
                smartleadId = String(createRes.data.id);
                console.log(`[Launch] Created Smartlead campaign #${smartleadId} for "${camp.name}"`);

                await pgQuery(
                    `UPDATE "Campaign" SET "providerCampaignId" = $1, status = 'ACTIVE', "updatedAt" = NOW() WHERE id = $2`,
                    [smartleadId, camp.id]
                );
            } else {
                await pgQuery(`UPDATE "Campaign" SET status = 'ACTIVE', "updatedAt" = NOW() WHERE id = $1`, [camp.id]);
            }
            await pgQuery(
                `UPDATE "CreatorCampaign"
                 SET "smartleadCampaignId" = COALESCE($1, "smartleadCampaignId"), "status" = 'ACTIVE', "updatedAt" = NOW()
                 WHERE id = $2 OR lower(trim(name)) = lower(trim($3))`,
                [Number(smartleadId) || null, camp.id, camp.name]
            ).catch(() => { });

            // 4. Ensure sequences are present in Smartlead
            const steps = await pgQuery<any>(
                `SELECT "stepNumber", "delayDays", subject, "bodyTemplate"
                 FROM "CampaignStep" WHERE "campaignId" = $1 ORDER BY "stepNumber" ASC`, [camp.id]
            );
            if (steps.length > 0) {
                let existingSeqs: any[] = [];
                try {
                    const seqCheck = await slApiCall(`/campaigns/${smartleadId}/sequences`, "GET", undefined, apiKey);
                    if (Array.isArray(seqCheck.data)) existingSeqs = seqCheck.data;
                } catch { }

                const hasBareFormLink = existingSeqs.some((es: any) =>
                    /(?<!href=[\x27\x22])\{\{form_link\}\}/i.test(es.email_body || "") ||
                    /\{\{\s*(\.?IntakeFormUrl|intake_link)\s*\}\}/i.test(es.email_body || "") ||
                    /\{\{\s*(\.?first_name|CreatorName)\s*\}\}/i.test(es.email_body || "") ||
                    /\{\{\s*(\.?first_name|CreatorName)\s*\}\}/i.test(es.subject || "")
                );

                if (existingSeqs.length === 0 || hasBareFormLink) {
                    const sequences = steps.map((s: any, idx: number) => {
                        const existing = existingSeqs[idx];
                        return {
                            ...(existing?.id ? { id: existing.id } : {}),
                            seq_number: idx + 1,
                            seq_delay_details: { delay_in_days: s.delayDays || (idx === 0 ? 0 : 3) },
                            subject: normalizeTemplate(
                                idx === 0
                                    ? (s.subject || "Discussion regarding partnership")
                                    : (s.subject && !/^step\s*\d+$/i.test(s.subject.trim()) ? s.subject : "")
                            ),
                            email_body: normalizeTemplate(s.bodyTemplate || existing?.email_body || ""),
                        };
                    });
                    const seqRes = await slApiCall(`/campaigns/${smartleadId}/sequences`, "POST", { sequences }, apiKey);
                    if (seqRes.status >= 300) console.error("[Launch] Sequences error:", seqRes.data);
                }
            }

            // 5. Clean up any unwanted accounts and link appropriate rotational mailboxes
            try {
                const curAccs = await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "GET", undefined, apiKey);
                if (Array.isArray(curAccs.data) && curAccs.data.length > 0) {
                    const unwanted = isMasterCamp
                        ? curAccs.data.filter((a: any) => a.id !== 24993809).map((a: any) => a.id)
                        : isTroops
                            ? curAccs.data.filter((a: any) => a.is_smtp_success === false || !String(a.from_email || a.email || "").toLowerCase().includes("tbmtroop")).map((a: any) => a.id)
                            : curAccs.data.filter((a: any) => {
                                const em = String(a.from_email || a.email || "").toLowerCase();
                                return a.id === 24993809 || a.is_smtp_success === false || (!em.includes("theboredmonkey.com") && !em.includes("tbmtroop"));
                            }).map((a: any) => a.id);
                    if (unwanted.length > 0) {
                        await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, apiKey);
                    }
                }
            } catch { }

            const mbLinkRes = await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", {
                email_account_ids: slMailboxIds,
            }, apiKey);
            if (mbLinkRes.status >= 300) console.error("[Launch] Mailbox link error:", mbLinkRes.data);

            // 6. Check existing leads in Smartlead & upload missing leads in batches of 100
            let slTotalLeads = 0;
            try {
                const slLeadsCheck = await slApiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, apiKey);
                slTotalLeads = Number(slLeadsCheck.data?.total_leads) || 0;
            } catch { }

            console.log(`[Launch] Campaign #${smartleadId} has ${slTotalLeads} leads in Smartlead, ${leads.length} in DB`);

            // Disable Smartlead link-click wrapping (go.tbmtroop.com lacks SSL on open.sleadtrack.com)
            // so creators always receive direct https://tbmoutreach.tech/creator/intake/... HTTPS links.
            try {
                await slApiCall(`/campaigns/${smartleadId}/settings`, "POST", {
                    stop_lead_settings: "REPLY_TO_AN_EMAIL",
                    track_settings: [],
                }, apiKey);
            } catch { }

            const hasFormLinkInSteps = steps.some((s: any) =>
                (s.bodyTemplate || "").includes("form_link") ||
                (s.bodyTemplate || "").includes("intake_link") ||
                (s.bodyTemplate || "").includes("IntakeFormUrl")
            );
            const isCreatorCampaign = (camp.name || "").toLowerCase().includes("creator") || hasFormLinkInSteps;

            const leadEmails = leads.map((l: any) => (l.email || "").toLowerCase().trim()).filter(Boolean);
            const creatorMap = new Map<string, any>();
            try {
                if (leadEmails.length > 0) {
                    const cRows = await pgQuery<any>(
                        `SELECT "id", "primaryEmail", "handle", "intakeToken" FROM "Creator" WHERE lower("primaryEmail") = ANY($1::text[])`,
                        [leadEmails]
                    );
                    for (const cr of cRows) {
                        if (cr.primaryEmail) creatorMap.set(cr.primaryEmail.toLowerCase().trim(), cr);
                    }
                }
            } catch (err) {
                console.warn("[Launch] Could not query Creator table for enrichment:", err);
            }

            const formatLead = (l: any) => {
                const custom = (typeof l.customData === "object" && l.customData) ? l.customData : {};
                const emailLower = (l.email || "").toLowerCase().trim();
                const matchedCreator = creatorMap.get(emailLower);
                const rawCompany = custom.company || custom.company_name || l.company || l.company_name || "";
                const isHandleCompany = rawCompany.startsWith("@");
                const cleanHandle = (matchedCreator?.handle || custom.handle || (isHandleCompany ? rawCompany : "")).replace(/^@/, "");
                const companyName = isHandleCompany ? rawCompany : (custom.company || custom.company_name || l.company || l.company_name || "");
                const title = custom.title || custom.role || l.title || l.role || "";
                const fName = l.firstName || l.first_name || (l.name ? l.name.split(" ")[0] : "") || (l.email ? l.email.split("@")[0] : "Prospect");
                const lName = l.lastName || l.last_name || (l.name ? l.name.split(" ").slice(1).join(" ") : "") || "";

                const appOrigin = process.env.APP_URL || "https://tbmoutreach.tech";
                let formLink = custom.form_link || custom.intake_link || custom.IntakeFormUrl || "";
                if (!formLink && (isCreatorCampaign || matchedCreator || isHandleCompany || cleanHandle)) {
                    const token = matchedCreator?.intakeToken || custom.intake_token || custom.intakeToken || matchedCreator?.id || l.id || cleanHandle || emailLower.split("@")[0];
                    formLink = `${appOrigin}/creator/intake/${encodeURIComponent(token)}`;
                }
                if (formLink) {
                    formLink = String(formLink).replace(/^https?:\/\/(www\.)?(theboredmonkey\.com|app\.theboredmonkey\.com|localhost:\d+)/i, "https://tbmoutreach.tech");
                }

                const customFields: Record<string, any> = {
                    ...custom,
                    company: companyName,
                    company_name: companyName,
                    CompanyName: companyName,
                    title: title,
                    job_title: title,
                    JobTitle: title,
                    firstName: fName,
                    first_name: fName,
                    lastName: lName,
                    last_name: lName,
                };

                if (formLink) {
                    customFields.form_link = formLink;
                    customFields.intake_link = formLink;
                    customFields.IntakeFormUrl = formLink;
                    customFields.link = formLink;
                    customFields.Link = formLink;
                }
                if (cleanHandle) {
                    customFields.handle = `@${cleanHandle}`;
                }

                return {
                    email: l.email,
                    first_name: fName,
                    last_name: lName,
                    company_name: companyName,
                    custom_fields: customFields,
                };
            };

            // If Smartlead lead count is less than DB, or if it's a creator campaign (to ensure custom fields like form_link are refreshed), upload/sync leads
            if (slTotalLeads < leads.length || isCreatorCampaign) {
                const BATCH_SIZE = 100;
                for (let i = 0; i < leads.length; i += BATCH_SIZE * 2) {
                    const b1 = leads.slice(i, i + BATCH_SIZE);
                    const b2 = leads.slice(i + BATCH_SIZE, i + BATCH_SIZE * 2);

                    const tasks = [slApiCall(`/campaigns/${smartleadId}/leads`, "POST", { lead_list: b1.map(formatLead) }, apiKey)];
                    if (b2.length > 0) {
                        tasks.push(slApiCall(`/campaigns/${smartleadId}/leads`, "POST", { lead_list: b2.map(formatLead) }, apiKey));
                    }
                    const results = await Promise.all(tasks);
                    for (const r of results) {
                        if (r.status >= 300) console.error(`[Launch] Leads upload error for #${smartleadId}:`, r.data);
                    }
                }
            }

            // 7. Set schedule using campaign's configured send hour
            const configuredStartH = camp.preferredSendHour != null ? `${String(camp.preferredSendHour).padStart(2, "0")}:00` : "10:00";
            const configuredEndH = "19:00";

            await slApiCall(`/campaigns/${smartleadId}/schedule`, "POST", {
                timezone: tz,
                days_of_the_week: days,
                start_hour: configuredStartH,
                end_hour: configuredEndH,
                min_time_btw_emails: 3,
                max_new_leads_per_day: 50 * slMailboxIds.length,
            }, apiKey);

            // 8. Start campaign
            await slApiCall(`/campaigns/${smartleadId}/status`, "POST", { status: "START" }, apiKey);

            // 9. Ensure immediate sending window
            try {
                await ensureImmediateSendingSchedule(smartleadId, { timezone: tz, days, start_time: configuredStartH, end_time: configuredEndH, apiKey });
            } catch { }

            // 10. Register webhook
            const webhookUrl = process.env.WEBHOOK_URL || "https://tbmoutreach.tech/api/webhooks/smartlead";
            await slApiCall(`/campaigns/${smartleadId}/webhooks`, "POST", {
                name: "TBM Webhook",
                webhook_url: webhookUrl,
                event_types: ["EMAIL_OPEN", "EMAIL_SENT", "EMAIL_REPLY", "EMAIL_BOUNCE", "EMAIL_LINK_CLICK", "LEAD_UNSUBSCRIBED"],
            }, apiKey).catch(() => { });

            console.log(`[Launch] Campaign "${camp.name}" fully synced to Smartlead #${smartleadId} (${leads.length} leads, ${slMailboxIds.length} mailboxes)`);

            send(res, 200, {
                ok: true,
                id: camp.id,
                status: "ACTIVE",
                name: camp.name,
                smartlead_id: smartleadId,
                leads_count: leads.length,
                mailboxes_linked: slMailboxIds.length,
                message: `Campaign launched on Smartlead (ID: ${smartleadId}). ${leads.length} leads queued.`,
            });
            return;
        }

        // Handle POST campaign pause / stop
        if (campIdParam && (subAction === "pause" || subAction === "stop") && (req.method === "POST" || req.method === "PUT")) {
            const existing = await pgQuery<any>(
                `SELECT id, name, "userId", "providerCampaignId"
                 FROM "Campaign" WHERE id = $1 OR "providerCampaignId" = $1 LIMIT 1`,
                [campIdParam]
            );
            if (!existing || existing.length === 0) {
                send(res, 404, { error: "campaign_not_found" });
                return;
            }
            const camp = existing[0];
            if (!scope.master && camp.userId !== scope.userId) {
                send(res, 403, { error: "unauthorized" });
                return;
            }

            await pgQuery(`UPDATE "Campaign" SET status = 'PAUSED', "updatedAt" = NOW() WHERE id = $1`, [camp.id]);

            if (camp.providerCampaignId) {
                const apiKey = smartleadPrimary();
                if (apiKey) {
                    await slApiCall(`/campaigns/${camp.providerCampaignId}/status`, "POST", { status: "PAUSED" }, apiKey).catch(() => { });
                    console.log(`[Pause] Paused Smartlead campaign #${camp.providerCampaignId} ("${camp.name}")`);
                }
            }

            send(res, 200, { ok: true, id: camp.id, status: "PAUSED", name: camp.name });
            return;
        }

        // Handle POST test campaign: sends actual test email & sequences to snehal.maurya & vatsal.vadecha
        if (campIdParam && (subAction === "test-campaign" || subAction === "test" || subAction === "test-email" || subAction === "test-send") && (req.method === "POST" || req.method === "PUT")) {
            const existing = await pgQuery<any>(
                `SELECT id, name, "userId", "providerCampaignId", status
                 FROM "Campaign" WHERE id = $1 OR "providerCampaignId" = $1 LIMIT 1`,
                [campIdParam]
            );
            if (!existing || existing.length === 0) {
                send(res, 404, { error: "campaign_not_found" });
                return;
            }
            const camp = existing[0];
            const rawBody = await readBody(req);
            let input: any = {};
            try { input = JSON.parse(rawBody || "{}"); } catch { }

            const apiKey = smartleadPrimary();
            let smartleadId = camp.providerCampaignId;

            // Fetch steps from DB
            const steps = await pgQuery<any>(
                `SELECT id, "stepNumber", subject, "bodyTemplate", "delayDays" FROM "CampaignStep" WHERE "campaignId" = $1 ORDER BY "stepNumber" ASC`,
                [camp.id]
            );

            // If not yet in Smartlead, create it as DRAFT
            if (!smartleadId && apiKey) {
                const createRes = await slApiCall("/campaigns/create", "POST", { name: camp.name }, apiKey);
                if (createRes.data?.id) {
                    smartleadId = String(createRes.data.id);
                    await pgQuery(`UPDATE "Campaign" SET "providerCampaignId" = $1 WHERE id = $2`, [smartleadId, camp.id]);

                    // Link mailboxes: Monu Master gets 24993809, Troops strictly gets @tbmtroop.com, TBM Team strictly gets non-troops non-master
                    const campUser = await pgQuery<any>(`SELECT u.id, u.role, u.email FROM "Campaign" c JOIN "User" u ON u.id = c."userId" WHERE c.id = $1`, [camp.id]);
                    const campUserEmail = (campUser?.[0]?.email || "").toLowerCase();
                    const campUserId = campUser?.[0]?.id || "";
                    const isTroops = campUserEmail.includes("pratik") || campUserEmail.includes("naveen") || campUserEmail.includes("meenakshi") ||
                        campUserId === "usr_troops_0c4c79fd" || campUserId === "usr_troops_87e6f943" || campUserId === "usr_troops_4d72a76b" ||
                        (camp.name || "").toLowerCase().includes("troops");
                    const isMonuMaster = !isTroops && (campUserEmail.includes("monu") || campUserId === "cmtr9pp8t0000cygeyjpsz5lt");

                    if (isMonuMaster) {
                        await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", { email_account_ids: [24993809] }, apiKey);
                    } else if (isTroops) {
                        const mbList = await slApiCall("/email-accounts", "GET", undefined, apiKey);
                        const mbIds = Array.isArray(mbList.data)
                            ? mbList.data.filter((m: any) => m.is_smtp_success !== false && String(m.from_email || "").toLowerCase().includes("tbmtroop")).map((m: any) => m.id)
                            : [];
                        if (mbIds.length > 0) {
                            await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", { email_account_ids: mbIds }, apiKey);
                        }
                    } else {
                        const mbList = await slApiCall("/email-accounts", "GET", undefined, apiKey);
                        const mbIds = Array.isArray(mbList.data)
                            ? mbList.data.filter((m: any) => {
                                const em = String(m.from_email || "").toLowerCase();
                                return m.id !== 24993809 &&
                                    em !== "kumar.monu@theboredmonkey.com" &&
                                    m.is_smtp_success !== false &&
                                    (em.includes("theboredmonkey.com") || em.includes("tbmtroop"));
                            }).map((m: any) => m.id)
                            : [];
                        if (mbIds.length > 0) {
                            await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", { email_account_ids: mbIds }, apiKey);
                        }
                    }

                    // Push sequences
                    if (steps.length > 0) {
                        const sequences = steps.map((s: any, idx: number) => ({
                            seq_number: s.stepNumber || idx + 1,
                            seq_delay_details: { delay_in_days: s.delayDays || 0 },
                            subject: idx === 0 ? (s.subject || "Outreach") : (/^step\s*\d+$/i.test(s.subject?.trim() || "") ? "" : (s.subject || "")),
                            email_body: s.bodyTemplate || "<p>Hi {{first_name}},</p>",
                        }));
                        await slApiCall(`/campaigns/${smartleadId}/sequences`, "POST", { sequences }, apiKey);
                    }
                }
            }

            if (!smartleadId) {
                send(res, 500, { error: "smartlead_campaign_not_available" });
                return;
            }

            // Safeguard: Ensure email accounts on Smartlead match Monu Master dedicated mailbox or Troops rules
            try {
                const campUser = await pgQuery<any>(`SELECT u.id, u.role, u.email FROM "Campaign" c JOIN "User" u ON u.id = c."userId" WHERE c.id = $1`, [camp.id]);
                const campUserEmail = (campUser?.[0]?.email || "").toLowerCase();
                const campUserId = campUser?.[0]?.id || "";
                const isTroops = campUserEmail.includes("pratik") || campUserEmail.includes("naveen") || campUserEmail.includes("meenakshi") ||
                    campUserId === "usr_troops_0c4c79fd" || campUserId === "usr_troops_87e6f943" || campUserId === "usr_troops_4d72a76b" ||
                    (camp.name || "").toLowerCase().includes("troops");
                const isMonuMaster = !isTroops && (campUserEmail.includes("monu") || campUserId === "cmtr9pp8t0000cygeyjpsz5lt" || input?.is_master === true);

                if (isMonuMaster) {
                    const curAccs = await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "GET", undefined, apiKey);
                    const curIds = Array.isArray(curAccs.data) ? curAccs.data.map((a: any) => a.id) : [];
                    const unwanted = curIds.filter((id: number) => id !== 24993809);
                    if (unwanted.length > 0) {
                        await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, apiKey);
                    }
                    if (!curIds.includes(24993809)) {
                        await slApiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", { email_account_ids: [24993809] }, apiKey);
                    }
                }
            } catch (safeguardErr: any) {
                console.warn("[Test Campaign] Safeguard mailbox check:", safeguardErr.message);
            }

            // Ensure test token lead exists
            let leadCheck = await slApiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, apiKey);
            let leadId = leadCheck.data?.data?.[0]?.lead?.id || leadCheck.data?.data?.[0]?.id;

            if (!leadId) {
                await slApiCall(`/campaigns/${smartleadId}/leads`, "POST", {
                    lead_list: [{
                        email: "test.preview@theboredmonkey.com",
                        first_name: "Snehal",
                        last_name: "Maurya",
                        company_name: "TheBoredMonkey",
                        custom_fields: {
                            firstName: "Snehal",
                            lastName: "Maurya",
                            company: "TheBoredMonkey",
                            title: "Brand Partnerships",
                        }
                    }]
                }, apiKey);
                leadCheck = await slApiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, apiKey);
                leadId = leadCheck.data?.data?.[0]?.lead?.id || leadCheck.data?.data?.[0]?.id;
            }

            const seqRes = await slApiCall(`/campaigns/${smartleadId}/sequences`, "GET", undefined, apiKey);
            const seqs = Array.isArray(seqRes.data) ? seqRes.data : [];
            const stepsCount = seqs.length > 0 ? seqs.length : (steps.length || 1);

            const testRecipients: string[] = Array.isArray(input.recipients) && input.recipients.length > 0
                ? input.recipients
                : ["snehal.maurya@theboredmonkey.com", "vatsal.vadecha@theboredmonkey.com"];

            const dispatchResults: any[] = [];
            for (const recipient of testRecipients) {
                for (let seq = 1; seq <= stepsCount; seq++) {
                    try {
                        const sendRes = await slApiCall(`/campaigns/${smartleadId}/send-test-email`, "POST", {
                            leadId: leadId || 1,
                            sequenceNumber: seq,
                            customEmailAddress: recipient,
                        }, apiKey);
                        dispatchResults.push({ recipient, sequenceNumber: seq, status: sendRes.status, ok: sendRes.data?.ok });
                    } catch (e: any) {
                        dispatchResults.push({ recipient, sequenceNumber: seq, error: e.message });
                    }
                }
            }

            await pgQuery(`UPDATE "Campaign" SET "testSentAt" = NOW() WHERE id = $1`, [camp.id]).catch(() => { });

            send(res, 200, {
                success: true,
                campaignId: camp.id,
                providerCampaignId: smartleadId,
                recipients: testRecipients,
                stepsCount,
                dispatches: dispatchResults,
                message: `Test campaign sequence sent to ${testRecipients.join(" & ")}. Actual campaign remains as Draft.`,
            });
            return;
        }
        if (req.method === "POST" && (!subAction || subAction === "create")) {
            const rawBody = await readBody(req);
            try {
                const input = JSON.parse(rawBody || "{}");
                const campaignName = input.name || `Campaign ${Date.now()}`;

                // Validate required fields
                if (!campaignName || !campaignName.trim()) {
                    send(res, 400, { error: "campaign_name_required" });
                    return;
                }

                // Check for duplicate campaign name (unique per user)
                const existing = await pgQuery<any>(
                    `SELECT id FROM "Campaign" WHERE "userId" = $1 AND name = $2 LIMIT 1`,
                    [scope.userId, campaignName]
                );

                if (existing && existing.length > 0) {
                    send(res, 409, { error: "campaign_name_taken", name: campaignName });
                    return;
                }

                // Create campaign in database
                const campaign = await pgQuery<any>(
                    `INSERT INTO "Campaign" (id, "userId", name, status, "sendTimezone", "preferredSendHour", "preferredSendDays", "createdAt", "updatedAt")
                     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, NOW(), NOW())
                     RETURNING id, "userId", name, status, "providerCampaignId", "createdAt", "updatedAt"`,
                    [
                        scope.userId,
                        campaignName,
                        input.status || "DRAFT",
                        input.timezone || "Asia/Kolkata",
                        input.start_time ? parseInt(input.start_time.split(":")[0]) : 10,
                        (Array.isArray(input.days) ? input.days : [1, 2, 3, 4, 5]).map(Number),
                    ]
                );

                if (!campaign || campaign.length === 0) {
                    send(res, 500, { error: "campaign_creation_failed" });
                    return;
                }

                const campaignId = campaign[0].id;

                // If campaign has steps, create them
                if (Array.isArray(input.steps) && input.steps.length > 0) {
                    for (let i = 0; i < input.steps.length; i++) {
                        const step = input.steps[i];
                        const stepSubject = (i === 0
                            ? (step.subject || "Initial Outreach")
                            : (step.subject && !/^step\s*\d+$/i.test(step.subject.trim()) ? step.subject : "")).slice(0, 255);
                        const body = (step.body_html || step.body_plain || "<p>Hello {{first_name}}</p>").slice(0, 65535);

                        await pgQuery(
                            `INSERT INTO "CampaignStep" (id, "campaignId", "stepNumber", "delayDays", subject, "bodyTemplate", "createdAt", "updatedAt")
                             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, NOW(), NOW())`,
                            [
                                campaignId,
                                i + 1,
                                step.wait_after || (i === 0 ? 0 : 3),
                                stepSubject,
                                body,
                            ]
                        );
                    }
                }

                // Auto-assign mailboxes: Troops strictly gets @tbmtroop.com, TBM Master gets kumar.monu@theboredmonkey.com, TBM team gets team pool
                try {
                    const userRes = await pgQuery<any>(`SELECT id, email, role FROM "User" WHERE id = $1`, [scope.userId]);
                    const userEmail = (userRes?.[0]?.email || "").toLowerCase();
                    const isTroops = userEmail.includes("pratik") || userEmail.includes("naveen") || userEmail.includes("meenakshi") ||
                        scope.userId === "usr_troops_0c4c79fd" || scope.userId === "usr_troops_87e6f943" || scope.userId === "usr_troops_4d72a76b" ||
                        (input.name || "").toLowerCase().includes("troops");

                    if (isTroops) {
                        // Troops Outreach exclusively uses @tbmtroop.com mailboxes
                        const troopsMbs = await pgQuery<any>(
                            `SELECT id, "senderEmail" FROM "Mailbox" 
                             WHERE status = 'ACTIVE' 
                               AND lower("senderEmail") LIKE '%@tbmtroop%'
                             ORDER BY CASE 
                                WHEN lower("senderEmail") LIKE '%' || $1 || '%' THEN 0 
                                ELSE 1 
                             END`,
                            [userEmail.includes("naveen") ? "naveen" : (userEmail.includes("meenakshi") ? "meenakshi" : "pratik")]
                        );
                        for (const mb of troopsMbs) {
                            await pgQuery(
                                `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                                [campaignId, mb.id]
                            ).catch(() => { });
                        }
                    } else if (scope.master && userEmail.includes("monu")) {
                        // TBM Master account exclusively uses kumar.monu@theboredmonkey.com (24993809)
                        const masterMb = await pgQuery<any>(
                            `SELECT id FROM "Mailbox" WHERE "providerMailboxId" = '24993809' OR lower("senderEmail") = 'kumar.monu@theboredmonkey.com' LIMIT 1`
                        );
                        if (masterMb && masterMb.length > 0) {
                            await pgQuery(
                                `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                                [campaignId, masterMb[0].id]
                            ).catch(() => { });
                        }
                    } else {
                        // Team members keep their rotational pool intact, strictly excluding Master's email and Troops mailboxes
                        const activeMbs = await pgQuery<any>(
                            `SELECT id FROM "Mailbox" WHERE status = 'ACTIVE' AND "providerMailboxId" != '24993809' AND lower("senderEmail") != 'kumar.monu@theboredmonkey.com' AND lower("senderEmail") NOT LIKE '%@tbmtroop%'`
                        );
                        for (const mb of activeMbs) {
                            await pgQuery(
                                `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                                [campaignId, mb.id]
                            ).catch(() => { });
                        }
                    }
                } catch { }

                // NO CACHE on campaign creation - devices must sync immediately
                send(res, 201, {
                    ...campaign[0],
                    status: (campaign[0].status || "draft").toLowerCase(),
                }, 0);
                return;
            } catch (err: any) {
                if (err instanceof DatabaseUnavailableError) {
                    send(res, 503, { error: "database_unavailable" });
                    return;
                }
                send(res, 500, { error: err?.message || "Campaign creation failed" });
                return;
            }
        }

        // Single campaign GET: /:id
        if (req.method === "GET" && campIdParam && !subAction) {
            const campRows = await pgQuery<any>(
                `SELECT c.id, c.name, c.status, c."providerCampaignId", c."createdAt", c."updatedAt", c."userId",
                        c."sendTimezone", c."preferredSendHour", c."preferredSendDays",
                        (
                            SELECT COUNT(*)::int FROM "Lead" l
                            WHERE l."campaignId" IN (
                                SELECT c2.id FROM "Campaign" c2
                                WHERE c2.id = c.id
                                   OR (c."providerCampaignId" IS NOT NULL AND c."providerCampaignId" != '' AND c2."providerCampaignId" = c."providerCampaignId")
                                   OR (lower(trim(c2.name)) = lower(trim(c.name)) AND c2."userId" IS NOT DISTINCT FROM c."userId")
                            )
                        ) AS lead_count
                 FROM "Campaign" c
                 WHERE c.id = $1 OR c."providerCampaignId" = $1 OR lower(c.name) = lower($1)
                 ORDER BY CASE WHEN c.id = $1 THEN 0 WHEN c."providerCampaignId" = $1 THEN 1 ELSE 2 END
                 LIMIT 1`,
                [campIdParam]
            );

            if (!campRows || campRows.length === 0) {
                send(res, 404, { error: "campaign_not_found" });
                return;
            }

            const camp = campRows[0];

            // Authorization check: master or same team
            if (!scope.master && camp.userId !== scope.userId) {
                const userTeams = await pgQuery<{ teamId: string }>(
                    `SELECT DISTINCT "teamId" FROM "UserTeam" WHERE "userId" = $1`,
                    [scope.userId]
                );
                const teamIds = userTeams.map((t: any) => t.teamId).filter(Boolean);
                let authorized = false;
                if (teamIds.length > 0) {
                    const teamUsers = await pgQuery<{ userId: string }>(
                        `SELECT DISTINCT "userId" FROM "UserTeam" WHERE "teamId" = ANY($1::text[])`,
                        [teamIds]
                    );
                    authorized = teamUsers.some((u: any) => u.userId === camp.userId);
                }
                if (!authorized) {
                    send(res, 403, { error: "unauthorized" });
                    return;
                }
            }

            const stepRows = await pgQuery<any>(
                `SELECT id, "stepNumber", "delayDays", subject, "bodyTemplate", "createdAt", "updatedAt"
                 FROM "CampaignStep"
                 WHERE "campaignId" = $1
                 ORDER BY "stepNumber" ASC`,
                [camp.id]
            );

            const mailboxRows = await pgQuery<any>(
                `SELECT cm."campaignId", cm."mailboxId", m."senderEmail", m."providerMailboxId"
                 FROM "CampaignMailbox" cm
                 JOIN "Mailbox" m ON m.id = cm."mailboxId"
                 WHERE cm."campaignId" = $1`,
                [camp.id]
            );

            const mappedCamp = {
                id: camp.id,
                userId: camp.userId,
                user_id: camp.userId,
                name: camp.name,
                description: "Outreach sequence",
                status: (camp.status || "draft").toLowerCase(),
                kind: "sequence",
                stop_on_reply: true,
                open_tracking: true,
                link_tracking: true,
                utm_tracking: false,
                text_only: false,
                daily_limit: 200,
                unsubscribe_header: true,
                risky_emails: false,
                unsubscribe_mode: "inherit",
                cc: [],
                bcc: [],
                start_date: camp.createdAt,
                end_date: null,
                timezone: camp.sendTimezone || "Asia/Kolkata",
                days: camp.preferredSendDays || [1, 2, 3, 4, 5],
                start_time: camp.preferredSendHour ? `${String(camp.preferredSendHour).padStart(2, "0")}:00` : "10:00",
                end_time: "19:00",
                total_leads: Number(camp.lead_count || 0),
                lead_count: Number(camp.lead_count || 0),
                _count: { leads: Number(camp.lead_count || 0) },
                smartlead_id: camp.providerCampaignId ? parseInt(camp.providerCampaignId) : undefined,
                smartlead_status: (camp.status || "").toUpperCase() === "ACTIVE" ? "ACTIVE" : "PAUSED",
                steps: stepRows.map((s: any) => ({
                    id: s.id,
                    stepNumber: s.stepNumber,
                    position: s.stepNumber,
                    name: `Step ${s.stepNumber}`,
                    subject: s.subject || "",
                    body_plain: s.bodyTemplate || "",
                    body_html: s.bodyTemplate || "",
                    wait_after: s.delayDays ?? (s.stepNumber === 1 ? 0 : 3),
                })),
                mailboxes: mailboxRows.map((mb: any) => ({
                    id: mb.mailboxId,
                    senderEmail: mb.senderEmail,
                    senderName: (mb.senderEmail || "").split("@")[0],
                    providerMailboxId: mb.providerMailboxId,
                })),
                created_at: camp.createdAt ? new Date(camp.createdAt).toISOString() : new Date().toISOString(),
                updated_at: camp.updatedAt ? new Date(camp.updatedAt).toISOString() : new Date().toISOString(),
            };

            send(res, 200, mappedCamp, 0);
            return;
        }

        // GET campaigns - Team-based visibility
        if (!scope.master && !scope.userId) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "user_id_required", message: "User ID missing from scope" }));
            return;
        }

        console.log(`[Campaigns API] User: ${user.email}, Role: ${user.role}, Master: ${scope.master}`);

        // Automatically reconcile Smartlead campaigns in the background so GET /api/campaigns returns in <150ms without blocking
        reconcileSmartleadCampaigns().catch(() => { });

        // Optional `?scope=creator` returns ONLY creator campaigns (those registered in
        // CreatorCampaign). Default behaviour (no param) hides them from outreach lists.
        const creatorClause = parsedUrl.searchParams.get("scope") === "creator" ? "AND EXISTS" : "AND NOT EXISTS";
        const leadCountsSubquery = `(SELECT "campaignId", COUNT(*)::int AS lead_count FROM "Lead" WHERE "campaignId" IS NOT NULL GROUP BY "campaignId")`;

        let campaigns: any[] = [];

        if (scope.master) {
            if (scope.isTroops) {
                // Troops Master sees campaigns created by Troops team 
                campaigns = await pgQuery<any>(
                    `SELECT c.id, c.name, c.status, c."providerCampaignId", c."createdAt", c."updatedAt", c."userId",
                            COALESCE(lc.lead_count, 0)::int AS lead_count
                     FROM "Campaign" c
                     LEFT JOIN ${leadCountsSubquery} lc ON lc."campaignId" = c.id
                     WHERE (c."userId" IN (SELECT id FROM "User" WHERE email LIKE '%@tbmtroop%' OR id LIKE 'usr_troops_%')
                        OR lower(c.name) LIKE '%troops%')
                       ${creatorClause} (
                           SELECT 1 FROM "CreatorCampaign" cc 
                           WHERE (c."providerCampaignId" IS NOT NULL AND cc."smartleadCampaignId"::text = c."providerCampaignId")
                              OR cc.id = c.id
                              OR lower(trim(cc.name)) = lower(trim(c.name))
                       )
                     ORDER BY c."createdAt" DESC`
                );
            } else {
                // TheBoredMonkey Workspace Master sees all TBM workspace campaigns 
                campaigns = await pgQuery<any>(
                    `SELECT c.id, c.name, c.status, c."providerCampaignId", c."createdAt", c."updatedAt", c."userId",
                            COALESCE(lc.lead_count, 0)::int AS lead_count
                     FROM "Campaign" c
                     LEFT JOIN ${leadCountsSubquery} lc ON lc."campaignId" = c.id
                     WHERE (c."userId" IS NULL OR c."userId" NOT IN (SELECT id FROM "User" WHERE email LIKE '%@tbmtroop%' OR id LIKE 'usr_troops_%'))
                       AND (c.name IS NULL OR lower(c.name) NOT LIKE '%troops%')
                       ${creatorClause} (
                           SELECT 1 FROM "CreatorCampaign" cc 
                           WHERE (c."providerCampaignId" IS NOT NULL AND cc."smartleadCampaignId"::text = c."providerCampaignId")
                              OR cc.id = c.id
                              OR lower(trim(cc.name)) = lower(trim(c.name))
                       )
                     ORDER BY c."createdAt" DESC`
                );
            }
        } else {
            // Team member sees strictly their own outreach campaigns 
            campaigns = await pgQuery<any>(
                `SELECT c.id, c.name, c.status, c."providerCampaignId", c."createdAt", c."updatedAt", c."userId",
                        COALESCE(lc.lead_count, 0)::int AS lead_count
                 FROM "Campaign" c
                 LEFT JOIN ${leadCountsSubquery} lc ON lc."campaignId" = c.id
                 WHERE c."userId" = $1
                   ${creatorClause} (
                       SELECT 1 FROM "CreatorCampaign" cc 
                       WHERE (c."providerCampaignId" IS NOT NULL AND cc."smartleadCampaignId"::text = c."providerCampaignId")
                          OR cc.id = c.id
                          OR lower(trim(cc.name)) = lower(trim(c.name))
                   )
                 ORDER BY c."createdAt" DESC`,
                [scope.userId]
            );
        }

        // Verify authorization
        if (!scope.master && campaigns.length > 0) {
            campaigns = campaigns.filter((c: any) => c.userId === scope.userId);
        }

        const formatted = campaigns.map((c: any) => ({
            ...c,
            status: (c.status || "draft").toLowerCase(),
            created_at: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
            updated_at: c.updatedAt ? new Date(c.updatedAt).toISOString() : new Date().toISOString(),
            user_id: c.userId || "",
            smartlead_id: c.providerCampaignId ? Number(c.providerCampaignId) : undefined,
            _count: { leads: Number(c.lead_count || 0) },
            total_leads: Number(c.lead_count || 0),
        }));

        // NO CACHE for campaigns list - always fresh from database
        send(res, 200, formatted, 0);
    } catch (err: any) {
        if (err instanceof DatabaseUnavailableError) {
            send(res, 503, { error: "database_unavailable" });
            return;
        }
        send(res, 500, { error: err?.message || "Internal server error" });
    }
}
