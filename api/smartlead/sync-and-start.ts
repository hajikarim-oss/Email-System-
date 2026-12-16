import type { IncomingMessage, ServerResponse } from "http";
import https from "https";
import { smartleadPrimary, smartleadSecondary } from "../../server/smartleadKeys";
import { requireUser } from "../../server/handlers/auth";
import { pgQuery } from "../../server/pg";
import { ensureImmediateSendingSchedule } from "../../server/smartleadSync";
import { filterLeadsWithBounceGuard } from "../../server/bounceGuard";

const PRIMARY_KEY = smartleadPrimary();
const SECONDARY_KEY = smartleadSecondary();
const BASE_URL = "https://server.smartlead.ai/api/v1";

function apiCall(endpoint: string, method: string = "GET", body?: any, customKey?: string): Promise<{ status: number; data: any }> {
    const apiKey = customKey || PRIMARY_KEY;
    if (!apiKey) {
        return Promise.resolve({ status: 503, data: { error: "smartlead_api_key_not_configured" } });
    }
    return new Promise((resolve, reject) => {
        const separator = endpoint.includes("?") ? "&" : "?";
        const fullPath = `${endpoint}${separator}api_key=${apiKey}`;
        const url = `${BASE_URL}${fullPath}`;
        const payload = body ? JSON.stringify(body) : "";

        const req = https.request(url, {
            method,
            headers: {
                "Content-Type": "application/json",
                ...(body ? { "Content-Length": Buffer.byteLength(payload) } : {}),
            },
        }, (res: any) => {
            let text = "";
            res.on("data", (chunk: any) => { text += chunk; });
            res.on("end", async () => {
                try {
                    const parsed = text ? JSON.parse(text) : {};
                    if ((res.statusCode === 401 || res.statusCode === 404) && !customKey && SECONDARY_KEY && apiKey !== SECONDARY_KEY) {
                        try {
                            const fallbackRes = await apiCall(endpoint, method, body, SECONDARY_KEY);
                            if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
                                return resolve(fallbackRes);
                            }
                        } catch {}
                    }
                    resolve({ status: res.statusCode, data: parsed });
                } catch {
                    resolve({ status: res.statusCode, data: { raw: text } });
                }
            });
        });
        req.on("error", (err: any) => reject(err));
        if (payload) req.write(payload);
        req.end();
    });
}

function normalizeToSmartleadTemplate(text: string): string {
    if (!text) return "";
    let res = text
        .replace(/&nbsp;/g, " ")
        .replace(/<span[^>]*style="[^"]*(?:background|border|monospace)[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, "$1")
        .replace(/<span[^>]*class="[^"]*(?:variable-badge|token-badge)[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, "$1")
        .replace(/\{\{\s*(\.?first_?name|first|fname|CreatorName)\s*\}\}/gi, "{{firstName}}")
        .replace(/\[\s*(Creator\s*Name|First\s*Name|Name)\s*\]/gi, "{{firstName}}")
        .replace(/\{\{\s*(\.?last_?name|last|lname|surname)\s*\}\}/gi, "{{lastName}}")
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

// Detect and warn about spam-trigger phrases
function detectSpamTriggers(text: string): string[] {
    const triggers = [
        { phrase: /I hope this message finds you/gi, reason: "Classic spam phrase" },
        { phrase: /pleasure to formally confirm/gi, reason: "Overly formal (spam indicator)" },
        { phrase: /I am writing to you/gi, reason: "Generic spam opener" },
        { phrase: /please ensure/gi, reason: "Directive tone (looks like instruction)" },
        { phrase: /kindly request/gi, reason: "Formal/robotic language" },
        { phrase: /per your request/gi, reason: "Generic corporate speak" },
        { phrase: /seamless campaign execution/gi, reason: "Corporate jargon (spam trigger)" },
        { phrase: /adhering to this schedule/gi, reason: "Directive language (not personal)" },
    ];

    const found: string[] = [];
    for (const trigger of triggers) {
        if (trigger.phrase.test(text)) {
            found.push(`⚠️ "${text.match(trigger.phrase)?.[0]}" - ${trigger.reason}`);
        }
    }
    return found;
}

function cleanCompanyName(nameOrDomain?: string): string {
    if (!nameOrDomain) return "TheBoredMonkey";
    let cleaned = nameOrDomain.trim();
    if (cleaned.startsWith("@")) return cleaned;
    if (cleaned.includes("@")) {
        cleaned = cleaned.split("@")[1] || cleaned;
    }
    cleaned = cleaned.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
    cleaned = cleaned.split("/")[0].split("?")[0].trim();
    cleaned = cleaned.replace(/\.(com|co|org|net|in|io|ai|tech|biz|info|us|uk|ca|de|jp|fr|au|ru|ch|it|nl|se|no|es|cz|eu|gov|edu)(\.[a-z]{2,3})?$/i, "");
    cleaned = cleaned.replace(/\.[a-z]{2,4}$/i, "");
    return cleaned || nameOrDomain;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

    if (req.method === "OPTIONS") {
        res.statusCode = 200;
        res.end();
        return;
    }

    if (req.method !== "POST") {
        res.statusCode = 405;
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
    }

    const user = await requireUser(req, res);
    if (!user) return;

    let body = "";
    const MAX_PAYLOAD_SIZE = 10 * 1024 * 1024; // 10 MB limit
    let totalSize = 0;

    req.on("data", (chunk: any) => {
        totalSize += chunk.length;
        if (totalSize > MAX_PAYLOAD_SIZE) {
            req.destroy();
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "payload_too_large", max_size: MAX_PAYLOAD_SIZE }));
            return;
        }
        body += chunk.toString();
    });

    req.on("end", async () => {
        try {
            const parsed = JSON.parse(body || "{}");
            let campaignName = (parsed.name || "").trim();
            if (!campaignName) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "campaign_name_required" }));
                return;
            }

            // Validate campaign name (max 255 chars, no null bytes)
            if (!campaignName || campaignName.length > 255) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_campaign_name", message: "Campaign name must be 1-255 characters" }));
                return;
            }

            if (campaignName.includes("\0")) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "invalid_campaign_name", message: "Campaign name contains invalid characters" }));
                return;
            }
            let smartleadId = parsed.smartlead_id;

            const sender = (parsed.sender_email || parsed.from_email || "").toLowerCase();
            const isPreeti = sender.includes("preeti") || (Array.isArray(parsed.mailbox_ids) && parsed.mailbox_ids.includes(23458016));
            const chosenKey = parsed.api_key || (isPreeti ? SECONDARY_KEY : PRIMARY_KEY);

            // 1. Create or find campaign in Smartlead (never reuse old COMPLETED/PAUSED/ACTIVE campaigns that happen to share a name like "Test campaign")
            if (!smartleadId) {
                const createRes = await apiCall("/campaigns/create", "POST", { name: campaignName }, chosenKey);
                if (createRes.data?.id) {
                    smartleadId = validateSmartleadId(createRes.data.id);
                    if (!smartleadId) {
                        throw new Error("Invalid Smartlead campaign ID format from API");
                    }
                    console.log(`[Smartlead Sync] Created new campaign: ${smartleadId}`);
                } else {
                    throw new Error("Failed to create campaign in Smartlead");
                }
            } else {
                // Validate provided smartleadId
                const validated = validateSmartleadId(smartleadId);
                if (!validated) {
                    throw new Error("Invalid Smartlead campaign ID provided");
                }
                smartleadId = validated;
            }

            // Helper function to validate Smartlead numeric IDs (prevent overflow)
            function validateSmartleadId(id: any): string | null {
                if (!id) return null;
                const idStr = String(id).trim();
                // Must be numeric string, no spaces, no overflow risk
                if (!/^\d{1,15}$/.test(idStr)) return null;
                const num = BigInt(idStr);
                if (num > BigInt("999999999999999")) return null; // Max safe Smartlead ID
                return idStr;
            }

            // 2. Link rotational mailboxes (TBM Master exclusively uses kumar.monu@theboredmonkey.com #24993809)
            let mailboxIds: number[] = [];
            const userEmail = (user?.email || parsed.owner_email || "").toLowerCase();
            let isTroops = parsed.is_troops === true ||
                userEmail.includes("pratik") || userEmail.includes("naveen") || userEmail.includes("meenakshi") ||
                parsed.user_id === "usr_troops_0c4c79fd" || parsed.user_id === "usr_troops_87e6f943" || parsed.user_id === "usr_troops_4d72a76b" ||
                (parsed.workspace && String(parsed.workspace).toLowerCase().includes("troops")) ||
                sender.includes("tbmtroop") ||
                (parsed.name && String(parsed.name).toLowerCase().includes("troops"));

            let isDbMaster = false;
            if (!isTroops) {
                try {
                    const dbCampCheck = await pgQuery<any>(
                        `SELECT c.id, c."userId", u.email as user_email, u.name as user_name, u.role as user_role FROM "Campaign" c LEFT JOIN "User" u ON u.id = c."userId" WHERE (c."providerCampaignId" = $1 AND $1 != '') OR lower(c.name) = $2 LIMIT 1`,
                        [smartleadId ? String(smartleadId) : '', (parsed.name || '').toLowerCase()]
                    );
                    const cOwner = dbCampCheck?.[0];
                    const cEmail = (cOwner?.user_email || "").toLowerCase();
                    const cId = cOwner?.userId || "";
                    const cRole = (cOwner?.user_role || "").toUpperCase();
                    if (
                        cEmail.includes("pratik") || cEmail.includes("naveen") || cEmail.includes("meenakshi") ||
                        cId === "usr_troops_0c4c79fd" || cId === "usr_troops_87e6f943" || cId === "usr_troops_4d72a76b"
                    ) {
                        isTroops = true;
                    } else if (cEmail.includes("monu") || cId === "cmtr9pp8t0000cygeyjpsz5lt") {
                        isDbMaster = true;
                    }
                } catch (e) {
                    console.warn("[Smartlead Sync] DB safeguard check failed:", e);
                }
            }
            const isMonuMaster = !isTroops && (
                isDbMaster ||
                userEmail.includes("monu") ||
                sender.includes("kumar.monu") ||
                parsed.is_master === true ||
                (Array.isArray(parsed.mailboxes) && parsed.mailboxes.includes("mbx_kumar_monu_master")) ||
                (Array.isArray(parsed.mailbox_ids) && parsed.mailbox_ids.map(String).includes("24993809"))
            );

            if (isMonuMaster) {
                // TBM Master account exclusively uses kumar.monu@theboredmonkey.com (Smartlead ID: 24993809)
                mailboxIds = [24993809];
                console.log(`[Smartlead Sync] TBM Master campaign detected. Exclusively assigning kumar.monu@theboredmonkey.com (ID: 24993809)`);
            } else {
                // Troops and team member logic: Master's dedicated mailbox (24993809) is strictly isolated and excluded
                try {
                    const mbRes = await apiCall("/email-accounts", "GET", undefined, chosenKey);
                    const allAccounts: any[] = (Array.isArray(mbRes.data) ? mbRes.data : [])
                        .filter((m: any) => {
                            const em = String(m.from_email || m.email || "").toLowerCase().trim();
                            if (m.id === 24993809 || em === "kumar.monu@theboredmonkey.com") return false;
                            if (m.is_smtp_success === false) return false;
                            if (isTroops) {
                                return em.includes("tbmtroop");
                            }
                            // TBM shared team pool: healthy @theboredmonkey.com + healthy @tbmtroop.com
                            // (excludes future dedicated NODD MEN mailboxes)
                            return em.includes("theboredmonkey.com") || em.includes("tbmtroop");
                        });

                    if (Array.isArray(parsed.mailbox_ids) && parsed.mailbox_ids.length > 0) {
                        const allowedIds = new Set(allAccounts.map((a: any) => a.id));
                        mailboxIds = parsed.mailbox_ids.map(Number).filter((id: number) => allowedIds.has(id));
                    } else if (Array.isArray(parsed.sender_emails) && parsed.sender_emails.length > 0) {
                        const requested = parsed.sender_emails.map((e: string) => String(e).toLowerCase().trim());
                        mailboxIds = allAccounts
                            .filter((m: any) => requested.includes(String(m.from_email || m.email || "").toLowerCase().trim()))
                            .map((m: any) => m.id);
                    } else if (sender) {
                        const matched = allAccounts.filter((m: any) =>
                            String(m.from_email || m.email || "").toLowerCase().trim() === sender
                        );
                        if (matched.length > 0) {
                            mailboxIds = matched.map((m: any) => m.id);
                        }
                    }

                    if (mailboxIds.length === 0 && allAccounts.length > 0) {
                        mailboxIds = allAccounts.map((m: any) => m.id);
                    }
                } catch (err: any) {
                    console.warn("[Smartlead Sync] Mailbox lookup warning:", err.message);
                }
            }

            // Remove mismatched email accounts if already attached to campaign on Smartlead
            try {
                const curAccs = await apiCall(`/campaigns/${smartleadId}/email-accounts`, "GET", undefined, chosenKey);
                if (Array.isArray(curAccs.data) && curAccs.data.length > 0) {
                    if (isMonuMaster) {
                        const unwanted = curAccs.data.filter((a: any) => a.id !== 24993809).map((a: any) => a.id);
                        if (unwanted.length > 0) {
                            await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                        }
                    } else if (isTroops) {
                        const unwanted = curAccs.data.filter((a: any) => a.is_smtp_success === false || !String(a.from_email || a.email || "").toLowerCase().includes("tbmtroop")).map((a: any) => a.id);
                        if (unwanted.length > 0) {
                            await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                        }
                    } else {
                        const unwanted = curAccs.data.filter((a: any) => {
                            const em = String(a.from_email || a.email || "").toLowerCase();
                            return a.id === 24993809 || a.is_smtp_success === false || (!em.includes("theboredmonkey.com") && !em.includes("tbmtroop"));
                        }).map((a: any) => a.id);
                        if (unwanted.length > 0) {
                            await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                        }
                    }
                }
            } catch {}

            if (mailboxIds.length > 0) {
                const mbRes = await apiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", {
                    email_account_ids: mailboxIds,
                }, chosenKey);
                if (mbRes.status < 200 || mbRes.status >= 300) {
                    console.error(`[Smartlead Sync] CRITICAL: Failed to link email accounts to campaign ${smartleadId}`);
                    console.error(`   Status: ${mbRes.status}, Response:`, mbRes.data);
                    throw new Error(`Email account linking failed: ${mbRes.status}`);
                }
                console.log(`[Smartlead Sync] ✅ Linked ${mailboxIds.length} email accounts to campaign ${smartleadId}`);
            } else {
                console.warn(`[Smartlead Sync] ⚠️  WARNING: No mailboxes found to link to campaign ${smartleadId}`);
                throw new Error("No mailboxes available for campaign");
            }

            // 3. Sequences (Step 1, Step 2, Step 3 with precise delay_in_days)
            const seqSteps = (parsed.steps && parsed.steps.length > 0)
                ? parsed.steps.map((s: any, idx: number) => {
                    const rawSub = (s.subject || "").trim();
                    const isFollowUp = idx > 0;
                    const subject = !isFollowUp
                        ? normalizeToSmartleadTemplate(rawSub || `Quick question for {{first_name}}`)
                        : (/^step\s*\d+$/i.test(rawSub) ? "" : normalizeToSmartleadTemplate(rawSub));
                    const body = normalizeToSmartleadTemplate(s.body_html || s.body_plain || (idx === 0
                        ? "<p>Hi {{first_name}},</p><p>Thought of you when I came across {{company_name}}.</p><p>Quick question - how are you handling [topic]?</p><p>Haji</p>"
                        : "<p>Hi {{first_name}},</p><p>Did you get a chance to think about it?</p><p>Happy to chat.</p><p>Haji</p>"
                    ));

                    // Warn about spam triggers
                    const triggers = detectSpamTriggers(subject + " " + body);
                    if (triggers.length > 0) {
                        console.warn(`[Smartlead Sync] ⚠️ SPAM ALERT - Step ${idx + 1}:`);
                        triggers.forEach(t => console.warn(`     ${t}`));
                    }

                    return {
                        seq_number: idx + 1,
                        seq_delay_details: { delay_in_days: idx === 0 ? 0 : (s.wait_after !== undefined ? Number(s.wait_after) : 3) },
                        subject: subject,
                        email_body: body,
                    };
                })
                : [
                    {
                        seq_number: 1,
                        seq_delay_details: { delay_in_days: 0 },
                        subject: `Quick question for {{first_name}}`,
                        email_body: "<p>Hi {{first_name}},</p><p>Thought of you when I came across {{company_name}}.</p><p>How are you handling [key area]?</p><p>Haji</p>",
                    },
                ];

            const forceSyncSequences = Boolean(parsed.force_sync_sequences === true);
            let existingSeqs: any[] = [];
            if (!forceSyncSequences) {
                try {
                    const seqCheck = await apiCall(`/campaigns/${smartleadId}/sequences`, "GET", undefined, chosenKey);
                    if (Array.isArray(seqCheck.data)) {
                        existingSeqs = seqCheck.data;
                    }
                } catch {}
            }

            if (existingSeqs.length === 0 || forceSyncSequences) {
                const seqRes = await apiCall(`/campaigns/${smartleadId}/sequences`, "POST", { sequences: seqSteps }, chosenKey);
                if (seqRes.status < 200 || seqRes.status >= 300) {
                    console.error(`[Smartlead Sync] CRITICAL: Failed to create sequences for campaign ${smartleadId}`);
                    console.error(`   Status: ${seqRes.status}, Response:`, seqRes.data);
                    throw new Error(`Sequence creation failed: ${seqRes.status}`);
                }
                console.log(`[Smartlead Sync] ✅ Synced ${seqSteps.length} sequences for campaign ${smartleadId}`);
            } else {
                console.log(`[Smartlead Sync] Campaign #${smartleadId} already has ${existingSeqs.length} sequences. Skipping sequence creation to prevent duplicate sends.`);
            }

            // 4. Decode Schedule (Timezone, Days of week bitmask/array, sending window)
            // Smartlead expects 0=Sunday, 1=Monday, ..., 6=Saturday
            let daysOfTheWeek: number[] = [1, 2, 3, 4, 5];
            if (Array.isArray(parsed.days) && parsed.days.length > 0) {
                daysOfTheWeek = parsed.days.map((d: any) => {
                    const n = Number(d);
                    return n === 7 ? 0 : n;
                });
            } else if (typeof parsed.days === "number" && parsed.days > 0) {
                const decodedDays: number[] = [];
                for (let i = 0; i < 7; i++) {
                    if ((parsed.days & (1 << i)) !== 0) {
                        // Bit 0 is Mon -> 1, Bit 5 is Sat -> 6, Bit 6 is Sun -> 0
                        decodedDays.push(i === 6 ? 0 : i + 1);
                    }
                }
                if (decodedDays.length > 0) daysOfTheWeek = decodedDays.sort((a, b) => a - b);
            }

            // Pre-Launch Bounce Guard (fail-open: strips syntax-invalid, previously bounced/suppressed, and dead-MX emails)
            const inputLeads: any[] = Array.isArray(parsed.leads) ? parsed.leads : [];
            const bounceGuard = parsed.bypass_bounce_guard === true
                ? {
                    cleanLeads: inputLeads,
                    totalInput: inputLeads.length,
                    removedInvalidSyntax: 0,
                    removedPreviouslyBouncedOrSuppressed: 0,
                    removedDeadMxDomain: 0,
                    enterpriseDomainSpike: null,
                    recommendedDailyCap: null,
                    warnings: [] as string[],
                }
                : await filterLeadsWithBounceGuard(inputLeads);
            if (bounceGuard.warnings.length > 0) {
                bounceGuard.warnings.forEach((w) => console.warn(`[BounceGuard] ${w}`));
            }

            const startHour = parsed.start_time || parsed.startTime || "10:00";
            const endHour = parsed.end_time || parsed.endTime || "19:00";
            let dailyCap = Number(parsed.daily_limit) || Number(parsed.max_new_leads_per_day) || 50;
            if (bounceGuard.recommendedDailyCap && dailyCap > bounceGuard.recommendedDailyCap) {
                dailyCap = bounceGuard.recommendedDailyCap;
            }

            // Support aggressive sending: 2-4 sec for ultra-fast, default 180 sec (3 min)
            let minTimeSeconds = Number(parsed.min_time_between_emails) || Number(parsed.send_interval_seconds) || 180;

            // Auto-optimize interval based on mailbox count (if provided)
            const mailboxCount = parsed.mailbox_count || mailboxIds?.length || 8;
            if (parsed.auto_optimize_interval === true && mailboxCount > 0) {
                // Calculate optimal interval: 9 hours / (max_daily_cap / mailbox_count)
                const leadsPerMailbox = dailyCap / mailboxCount;
                const nineHoursSeconds = 9 * 60 * 60; // 32,400 seconds
                const calculatedInterval = Math.round(nineHoursSeconds / leadsPerMailbox);
                minTimeSeconds = calculatedInterval;
                console.log(`[Smartlead Sync] Auto-optimized interval: ${calculatedInterval}s for ${mailboxCount} mailboxes (${leadsPerMailbox} leads/mailbox)`);
            }

            // Allow 2-600 seconds (2 sec to 10 min) - WARNING: <5 sec is high-risk for ISP blocks
            const safeSendInterval = Math.max(2, Math.min(minTimeSeconds, 600));

            // Log warning for aggressive intervals
            if (safeSendInterval < 5) {
                console.warn(`[Smartlead Sync] ⚠️  AGGRESSIVE SENDING: ${safeSendInterval}sec interval - HIGH RISK for ISP blocks/spam filters`);
            }

            // Log optimization info
            if (mailboxCount > 8) {
                console.log(`[Smartlead Sync] 📊 Optimized for ${mailboxCount} mailboxes: ${safeSendInterval}s interval, ${dailyCap / mailboxCount} leads/mailbox`);
            }

            const schedulePayload: Record<string, any> = {
                timezone: parsed.timezone || "Asia/Kolkata",
                days_of_the_week: daysOfTheWeek,
                start_hour: startHour,
                end_hour: endHour,
                min_time_btw_emails: safeSendInterval,
                max_new_leads_per_day: dailyCap,
            };
            if (parsed.start_date) schedulePayload.start_date = parsed.start_date;
            if (parsed.end_date) schedulePayload.end_date = parsed.end_date;

            const schedRes = await apiCall(`/campaigns/${smartleadId}/schedule`, "POST", schedulePayload, chosenKey);
            if (schedRes.status < 200 || schedRes.status >= 300) {
                console.error(`[Smartlead Sync] CRITICAL: Failed to set schedule for campaign ${smartleadId}`);
                console.error(`   Status: ${schedRes.status}, Response:`, schedRes.data);
                console.error(`   Payload:`, schedulePayload);
                throw new Error(`Schedule configuration failed: ${schedRes.status}`);
            }
            console.log(`[Smartlead Sync] ✅ Schedule configured: ${schedulePayload.start_hour}-${schedulePayload.end_hour} ${schedulePayload.timezone}, ${safeSendInterval}s intervals`);

            // 5. Update Campaign Settings (Stop on Reply, Open & Click Tracking)
            try {
                const trackSettings: string[] = [];
                if (parsed.open_tracking === false || parsed.track_opens === false) {
                    trackSettings.push("DONT_TRACK_EMAIL_OPEN");
                }
                if (parsed.link_tracking === false || parsed.track_clicks === false) {
                    trackSettings.push("DONT_TRACK_LINK_CLICK");
                }
                const stopCondition = parsed.stop_on_reply === false ? null : "REPLY_TO_AN_EMAIL";

                const setRes = await apiCall(`/campaigns/${smartleadId}/settings`, "POST", {
                    stop_lead_settings: stopCondition,
                    track_settings: trackSettings,
                }, chosenKey);
                if (setRes.status < 200 || setRes.status >= 300) {
                    console.error(`[Smartlead Sync] WARNING: Failed to set campaign settings for ${smartleadId}`);
                    console.error(`   Status: ${setRes.status}, Will continue anyway`);
                }
            } catch (settingsErr: any) {
                console.warn("[Smartlead Sync] Settings update warning:", settingsErr.message);
            }

            // 5. Leads (filtered by fail-open Bounce Guard)
            const rawLeads = bounceGuard.cleanLeads;
            if (rawLeads.length > 0) {
                const appOrigin = process.env.APP_URL || "https://tbmoutreach.tech";
                const leadList = rawLeads.map((l: any) => {
                    const fName = l.first_name || l.firstName || (l.name ? l.name.split(" ")[0] : "") || (l.email ? l.email.split("@")[0] : "Prospect");
                    const lName = l.last_name || l.lastName || (l.name ? l.name.split(" ").slice(1).join(" ") : "") || "";
                    const cName = cleanCompanyName(l.company || l.company_name || l.custom_fields?.company);
                    const jobTitle = l.title || l.role || l.custom_fields?.title || "Executive";
                    const custom = (typeof l.customData === "object" && l.customData) ? l.customData : (l.custom_fields || {});
                    let formLink = custom.form_link || custom.intake_link || custom.IntakeFormUrl || l.intake_link || l.form_link || "";
                    const rawHandle = (custom.handle || (cName.startsWith("@") ? cName : "")).replace(/^@/, "");
                    if (!formLink && rawHandle) {
                        const token = custom.intake_token || custom.intakeToken || l.id || rawHandle || l.email.split("@")[0];
                        formLink = `${appOrigin}/creator/intake/${encodeURIComponent(token)}`;
                    }
                    if (formLink) {
                        formLink = String(formLink).replace(/^https?:\/\/(www\.)?(theboredmonkey\.com|app\.theboredmonkey\.com|localhost:\d+)/i, "https://tbmoutreach.tech");
                    }

                    return {
                        email: l.email,
                        first_name: fName,
                        last_name: lName,
                        company_name: cName,
                        custom_fields: {
                            ...custom,
                            title: jobTitle,
                            job_title: jobTitle,
                            JobTitle: jobTitle,
                            firstName: fName,
                            first_name: fName,
                            lastName: lName,
                            last_name: lName,
                            company: cName,
                            company_name: cName,
                            CompanyName: cName,
                            ...(formLink ? { form_link: formLink, intake_link: formLink, IntakeFormUrl: formLink, link: formLink, Link: formLink } : {}),
                            ...(rawHandle ? { handle: `@${rawHandle}` } : {}),
                        },
                    };
                });
                const hasPieCustomFields = leadList.some((l: any) => Boolean(l.custom_fields?.pie_subject || l.custom_fields?.pie_opening_hook));
                const forceSyncLeads = Boolean(parsed.force_sync_leads === true) || hasPieCustomFields;
                let existingLeadCount = 0;
                if (!forceSyncLeads) {
                    try {
                        const leadCheck = await apiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, chosenKey);
                        existingLeadCount = Number(leadCheck.data?.total_leads) || (Array.isArray(leadCheck.data?.data) ? leadCheck.data.data.length : 0);
                    } catch {}
                }

                if (existingLeadCount < leadList.length || forceSyncLeads) {
                    console.log(`[Smartlead Sync] Enrolling/updating leads in batches: campaign #${smartleadId} (forceSyncLeads=${forceSyncLeads}, total=${leadList.length})`);
                    let totalUploaded = 0;
                    for (let i = 0; i < leadList.length; i += 50) {
                        const batch = leadList.slice(i, i + 50);
                        const leadsRes = await apiCall(`/campaigns/${smartleadId}/leads`, "POST", { lead_list: batch }, chosenKey);
                        if (leadsRes.status < 200 || leadsRes.status >= 300) {
                            console.error(`[Smartlead Sync] WARNING: Batch ${i}..${i + batch.length} upload failed for campaign ${smartleadId}`);
                            console.error(`   Status: ${leadsRes.status}, Response:`, leadsRes.data);
                        } else {
                            totalUploaded += batch.length;
                        }
                    }
                    console.log(`[Smartlead Sync] ✅ Uploaded/updated ${totalUploaded}/${leadList.length} leads to campaign ${smartleadId}`);
                } else {
                    console.log(`[Smartlead Sync] Campaign #${smartleadId} already has ${existingLeadCount} leads enrolled. Skipping duplicate lead upload.`);
                }
            }

            // 6. Start campaign - CRITICAL: Validate success before continuing (skip if auto_start is false)
            const isAutoStart = parsed.auto_start !== false && !parsed.draft_only && parsed.status !== "DRAFT";
            let startRes: any = null;
            if (isAutoStart) {
                console.log(`[Smartlead Sync] Starting campaign ${smartleadId} at Smartlead...`);
                startRes = await apiCall(`/campaigns/${smartleadId}/status`, "POST", { status: "START" }, chosenKey);

                if (startRes.status < 200 || startRes.status >= 300) {
                    console.error(`[Smartlead Sync] CRITICAL: Campaign START FAILED for campaign ${smartleadId}`);
                    console.error(`   Status: ${startRes.status}, Response:`, startRes.data);
                    throw new Error(`Campaign start failed with status ${startRes.status}: ${JSON.stringify(startRes.data)}`);
                }

                const campaignStatus = startRes.data?.status || startRes.data?.campaign_status;
                if (!campaignStatus || (campaignStatus !== "RUNNING" && campaignStatus !== "START" && campaignStatus !== "started")) {
                    console.error(`[Smartlead Sync] CRITICAL: Campaign did not start properly`);
                    console.error(`   Expected status: RUNNING, Got: ${campaignStatus}`);
                    console.error(`   Full response:`, startRes.data);
                    throw new Error(`Campaign status invalid after start: ${campaignStatus}`);
                }

                console.log(`[Smartlead Sync] ✅ Campaign ${smartleadId} SUCCESSFULLY STARTED in Smartlead`);

                // 7. Force immediate sending window so Smartlead dispatches now instead of next day
                try {
                    await ensureImmediateSendingSchedule(smartleadId, {
                        timezone: parsed.timezone || "Asia/Kolkata",
                        days: parsed.days,
                        start_time: parsed.start_time || parsed.startTime || "10:00",
                        end_time: parsed.end_time || parsed.endTime || "19:00",
                        interval_minutes: Number(parsed.min_time_between_emails) || 3,
                        daily_limit: dailyCap,
                        apiKey: chosenKey,
                    });
                    console.log(`[Smartlead Sync] ✅ Active window confirmed. Campaign #${smartleadId} starts dispatching immediately.`);
                } catch (schedErr: any) {
                    console.warn("[Smartlead Sync] Immediate schedule check warning:", schedErr.message);
                }
            } else {
                console.log(`[Smartlead Sync] Campaign ${smartleadId} synced as DRAFT/PAUSED (auto_start=false)`);
            }

            // 8. Save campaign to database robustly
            let dbCampaignId: string | null = null;
            const targetDbStatus = isAutoStart ? 'ACTIVE' : 'DRAFT';
            try {
                const existingCamp = await pgQuery<any>(
                    `SELECT id FROM "Campaign" WHERE "providerCampaignId" = $1 OR ("userId" = $2 AND name = $3) LIMIT 1`,
                    [String(smartleadId), user.id, campaignName]
                );

                if (existingCamp && existingCamp.length > 0) {
                    dbCampaignId = existingCamp[0].id;
                    await pgQuery(
                        `UPDATE "Campaign"
                         SET "providerCampaignId" = $1, status = $2, "updatedAt" = NOW()
                         WHERE id = $3`,
                        [String(smartleadId), targetDbStatus, dbCampaignId]
                    );
                } else {
                    const insertRes = await pgQuery<any>(
                        `INSERT INTO "Campaign" (id, "userId", name, status, "providerCampaignId", "sendTimezone", "preferredSendHour", "preferredSendDays", "createdAt", "updatedAt")
                         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
                         RETURNING id`,
                        [
                            user.id,
                            campaignName,
                            targetDbStatus,
                            String(smartleadId),
                            parsed.timezone || "Asia/Kolkata",
                            parsed.start_time ? parseInt(parsed.start_time.split(":")[0]) : 10,
                            (Array.isArray(parsed.days) ? parsed.days : [1, 2, 3, 4, 5]).map(Number),
                        ]
                    );
                    dbCampaignId = insertRes?.[0]?.id || null;
                }
                console.log(`[Smartlead Sync] Campaign saved to database: ${dbCampaignId}`);
                if (dbCampaignId) {
                    await pgQuery(
                        `UPDATE "CreatorCampaign"
                         SET "smartleadCampaignId" = $1, "status" = $2, "updatedAt" = NOW()
                         WHERE id = $3 OR lower(trim(name)) = lower(trim($4))`,
                        [Number(smartleadId) || null, targetDbStatus, dbCampaignId, campaignName]
                    ).catch(() => {});
                }
            } catch (dbErr: any) {
                console.error("[Smartlead Sync] Database persistence warning:", dbErr.message);
            }

            // 9. Save leads to database with campaign linkage
            if (rawLeads.length > 0 && dbCampaignId) {
                try {
                    const existingEmails = new Set(
                        (await pgQuery<any>(`SELECT LOWER(email) as email FROM "Lead" WHERE "campaignId" = $1`, [dbCampaignId]))
                            .map((r: any) => r.email)
                    );

                    const toInsert = rawLeads.filter((l: any) => {
                        const email = (l.email || "").toLowerCase().trim();
                        return email && email.includes("@") && !existingEmails.has(email);
                    });

                    for (let i = 0; i < toInsert.length; i += 50) {
                        const chunk = toInsert.slice(i, i + 50);
                        const values: string[] = [];
                        const params: any[] = [];
                        let pIdx = 1;

                        for (const lead of chunk) {
                            const firstName = (lead.first_name || lead.firstName || (lead.name ? lead.name.split(" ")[0] : "") || (lead.email ? lead.email.split("@")[0] : "Prospect")).slice(0, 100);
                            const lastName = (lead.last_name || lead.lastName || (lead.name ? lead.name.split(" ").slice(1).join(" ") : "") || "").slice(0, 100);
                            const email = (lead.email || "").toLowerCase().trim();
                            const custom = (typeof lead.customData === "object" && lead.customData) ? lead.customData : (lead.custom_fields || {});
                            const customData = JSON.stringify({
                                company: lead.company || lead.company_name || custom.company || "",
                                title: lead.title || lead.role || custom.title || "",
                                ...custom,
                            });

                            values.push(`(gen_random_uuid()::text, $${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}::jsonb, 'smartlead', 'ACTIVE', NOW(), NOW())`);
                            params.push(dbCampaignId, email, firstName, lastName, customData);
                            pIdx += 5;
                        }

                        if (values.length > 0) {
                            await pgQuery(
                                `INSERT INTO "Lead" (id, "campaignId", email, "firstName", "lastName", "customData", source, status, "createdAt", "updatedAt")
                                 VALUES ${values.join(", ")}`,
                                params
                            );
                        }
                    }
                    console.log(`[Smartlead Sync] ${toInsert.length} leads inserted into database for campaign ${dbCampaignId}`);
                } catch (leadsErr: any) {
                    console.error("[Smartlead Sync] Lead DB insert warning (non-fatal):", leadsErr.message);
                }
            }

            // 9. Ensure Live Webhook is registered pointing to production domain
            try {
                // Use environment variable for webhook URL to support different deployments
                const webhookUrl = process.env.WEBHOOK_URL || "https://tbmoutreach.tech/api/webhooks/smartlead";

                const whRes = await apiCall(`/campaigns/${smartleadId}/webhooks`, "GET", undefined, chosenKey);
                const existing = Array.isArray(whRes.data) ? whRes.data : [];
                const hasWebhook = existing.some((w: any) => w.webhook_url === webhookUrl);

                if (!hasWebhook) {
                    await apiCall(`/campaigns/${smartleadId}/webhooks`, "POST", {
                        name: "Email System Live Webhook",
                        webhook_url: webhookUrl,
                        event_types: [
                            "EMAIL_OPEN",
                            "EMAIL_SENT",
                            "EMAIL_REPLY",
                            "EMAIL_BOUNCE",
                            "EMAIL_LINK_CLICK",
                            "LEAD_UNSUBSCRIBED",
                        ],
                    }, chosenKey);
                    console.log(`[Smartlead Sync] Webhook registered: ${webhookUrl}`);
                }
            } catch (wErr: any) {
                console.warn(`[Smartlead API] Webhook check/register warning:`, wErr.message);
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                ok: true,
                id: dbCampaignId,
                smartlead_id: smartleadId,
                status: "ACTIVE",
                leads_count: rawLeads.length,
                mailbox_linked: mailboxIds,
                bounce_guard: {
                    input: bounceGuard.totalInput,
                    clean: bounceGuard.cleanLeads.length,
                    removed_syntax: bounceGuard.removedInvalidSyntax,
                    removed_prior_bounce_or_suppressed: bounceGuard.removedPreviouslyBouncedOrSuppressed,
                    removed_dead_mx: bounceGuard.removedDeadMxDomain,
                    enterprise_domain_spike: bounceGuard.enterpriseDomainSpike,
                    warnings: bounceGuard.warnings,
                },
                smartlead_response: startRes?.data || null,
            }));
        } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
        }
    });
}
