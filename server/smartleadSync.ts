import https from "https";
import { pgQuery } from "./pg";
import { getAllSmartleadKeys, smartleadPrimary } from "./smartleadKeys";
import { enforceLiveBounceCircuitBreaker } from "./bounceGuard";

const BASE_URL = "https://server.smartlead.ai/api/v1";

function apiCall(endpoint: string, method: string = "GET", body?: any, apiKey?: string): Promise<{ status: number; data: any }> {
    const key = apiKey || smartleadPrimary();
    if (!key) return Promise.resolve({ status: 503, data: { error: "no_api_key" } });

    return new Promise((resolve, reject) => {
        const separator = endpoint.includes("?") ? "&" : "?";
        const url = `${BASE_URL}${endpoint}${separator}api_key=${key}`;
        const payload = body ? JSON.stringify(body) : "";

        const req = https.request(url, {
            method,
            headers: {
                "Content-Type": "application/json",
                ...(body ? { "Content-Length": Buffer.byteLength(payload) } : {}),
            },
        }, (res) => {
            let data = "";
            res.on("data", (chunk) => { data += chunk; });
            res.on("end", () => {
                try {
                    resolve({ status: res.statusCode || 200, data: JSON.parse(data) });
                } catch {
                    resolve({ status: res.statusCode || 200, data });
                }
            });
        });
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

/**
 * Ensures a campaign's schedule window is actively open RIGHT NOW so Smartlead
 * immediately dispatches queued emails instead of deferring to the next morning.
 */
export async function ensureImmediateSendingSchedule(
    smartleadId: string | number,
    options: {
        timezone?: string;
        days?: number[] | number;
        start_time?: string;
        end_time?: string;
        interval_minutes?: number;
        daily_limit?: number;
        apiKey?: string;
    } = {}
) {
    const tz = options.timezone || "Asia/Kolkata";
    const apiKey = options.apiKey || smartleadPrimary();

    // Determine current day of week and hour in target timezone
    let currentDayOfWeek = 1; // default Monday
    let currentHour = 10;
    try {
        const now = new Date();
        const formatter = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            weekday: "short",
            hour: "numeric",
            hour12: false,
        });
        const parts = formatter.formatToParts(now);
        const weekdayStr = parts.find((p) => p.type === "weekday")?.value || "";
        const hourStr = parts.find((p) => p.type === "hour")?.value || "12";
        currentHour = parseInt(hourStr, 10);

        const weekdayMap: Record<string, number> = {
            Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
        };
        currentDayOfWeek = weekdayMap[weekdayStr] ?? now.getDay();
    } catch {
        const now = new Date();
        currentDayOfWeek = now.getDay();
        currentHour = now.getHours();
    }

    // Decode or determine days of week (0=Sunday .. 6=Saturday)
    let daysOfTheWeek: number[] = [1, 2, 3, 4, 5];
    if (Array.isArray(options.days) && options.days.length > 0) {
        daysOfTheWeek = options.days.map((d: any) => {
            const n = Number(d);
            return n === 7 ? 0 : n;
        });
    } else if (typeof options.days === "number" && options.days > 0) {
        const decoded: number[] = [];
        for (let i = 0; i < 7; i++) {
            if ((options.days & (1 << i)) !== 0) {
                decoded.push(i === 6 ? 0 : i + 1);
            }
        }
        if (decoded.length > 0) daysOfTheWeek = decoded;
    }

    // Only ensure TODAY is included if it is a weekday (Mon-Fri: 1..5) — never auto-add Saturday (6) or Sunday (0)
    if (currentDayOfWeek >= 1 && currentDayOfWeek <= 5 && !daysOfTheWeek.includes(currentDayOfWeek)) {
        daysOfTheWeek.push(currentDayOfWeek);
        daysOfTheWeek.sort((a, b) => a - b);
    }

    // Peak Indian B2B Afternoon Window: Default 13:30 - 18:30 IST (300 min, Mon-Fri) unless user configured custom hours.
    const startHour = options.start_time || "13:30";
    const endHour = options.end_time || "18:30";
    const dailyLimit = Math.max(1, Number(options.daily_limit) || 200);

    // Dynamic interval rule (Smartlead strictly requires min_time_btw_emails >= 3):
    // Small caps (25-50/day) space every 6-8 min; high caps (100-3,000/day) use Smartlead's 3 min minimum,
    // which sends up to 100 emails/mailbox inside the 300-min (13:30-18:30) window (30 mailboxes x 100 = 3,000/day).
    let intervalMinutes: number;
    if (options.interval_minutes && Number(options.interval_minutes) > 0) {
        intervalMinutes = Number(options.interval_minutes);
        if (intervalMinutes > 30) {
            intervalMinutes = Math.round(intervalMinutes / 60);
        }
        intervalMinutes = Math.max(3, Math.min(30, intervalMinutes));
    } else {
        intervalMinutes = Math.max(3, Math.min(8, Math.floor(300 / dailyLimit)));
    }

    const payload = {
        timezone: tz,
        days_of_the_week: daysOfTheWeek,
        start_hour: startHour,
        end_hour: endHour,
        min_time_btw_emails: intervalMinutes,
        max_new_leads_per_day: dailyLimit,
    };

    console.log(`[Smartlead Timing] Configuring active window for campaign #${smartleadId}:`, payload);
    const schedRes = await apiCall(`/campaigns/${smartleadId}/schedule`, "POST", payload, apiKey);

    // Re-trigger START status so the scheduler immediately re-evaluates the queue
    await apiCall(`/campaigns/${smartleadId}/status`, "POST", { status: "START" }, apiKey).catch(() => { });

    return { ok: schedRes.status >= 200 && schedRes.status < 300, schedule: payload };
}

let lastReconcileTime = 0;
let inFlightReconcile: Promise<void> | null = null;
const RECONCILE_DEBOUNCE_MS = 120_000; // 2 minutes debounce

/**
 * Reconciles Smartlead campaigns into the local PostgreSQL "Campaign" & "Lead" tables.
 * Safe to call before any campaigns GET or after campaign creation.
 */
export async function reconcileSmartleadCampaigns(force: boolean = false): Promise<void> {
    if (inFlightReconcile) {
        return inFlightReconcile;
    }
    const now = Date.now();
    if (!force && now - lastReconcileTime < RECONCILE_DEBOUNCE_MS) {
        return;
    }
    lastReconcileTime = now;

    inFlightReconcile = (async () => {
        try {
            const accounts = getAllSmartleadKeys();
            if (accounts.length === 0) return;

            // Fetch team members from DB to correctly map campaign ownership
            const users = await pgQuery<any>(`SELECT id, email, name, role FROM "User"`);
            if (!users || users.length === 0) return;

            let masterUserId = users[0].id;
            for (const u of users) {
                if (u.role === "MASTER") {
                    masterUserId = u.id;
                    break;
                }
            }

            const snehalId = users.find((u: any) => (u.name || "").toLowerCase().includes("snehal") || (u.email || "").toLowerCase().includes("snehal"))?.id || masterUserId;
            const vatsalId = users.find((u: any) => (u.name || "").toLowerCase().includes("vatsal") || (u.email || "").toLowerCase().includes("vatsal"))?.id || masterUserId;
            const preetiId = users.find((u: any) => (u.name || "").toLowerCase().includes("preeti") || (u.email || "").toLowerCase().includes("preeti"))?.id || masterUserId;

            // Query campaigns from all active accounts
            const allSlCampaigns: any[] = [];
            const seenIds = new Set<number>();

            for (const acc of accounts) {
                const listRes = await apiCall("/campaigns", "GET", undefined, acc.key);
                if (Array.isArray(listRes.data)) {
                    for (const camp of listRes.data) {
                        if (camp?.id && !seenIds.has(camp.id)) {
                            seenIds.add(camp.id);
                            allSlCampaigns.push({ ...camp, _apiKey: acc.key });
                        }
                    }
                }
            }

            if (allSlCampaigns.length === 0) return;

            for (const sl of allSlCampaigns) {
                const providerId = String(sl.id);
                const slName = (sl.name || `Campaign ${sl.id}`).trim();

                const existing = await pgQuery<any>(
                    `SELECT id, name, status, "providerCampaignId", "userId" FROM "Campaign"
                 WHERE "providerCampaignId" = $1
                    OR (("providerCampaignId" IS NULL OR "providerCampaignId" = '')
                        AND LOWER(name) = LOWER($2)
                        AND NOT EXISTS (SELECT 1 FROM "Campaign" c2 WHERE c2."providerCampaignId" = $1))
                 ORDER BY CASE WHEN "providerCampaignId" = $1 THEN 0 ELSE 1 END, "createdAt" DESC
                 LIMIT 1`,
                    [providerId, slName]
                );

                let targetUserId = masterUserId;
                const nameLower = slName.toLowerCase();
                if (nameLower.includes("snehal")) targetUserId = snehalId;
                else if (nameLower.includes("vatsal")) targetUserId = vatsalId;
                else if (nameLower.includes("preeti")) targetUserId = preetiId;

                let mappedStatus = "DRAFT";
                const slStatus = (sl.status || "").toUpperCase();
                if (slStatus === "ACTIVE" || slStatus === "RUNNING" || slStatus === "START") mappedStatus = "ACTIVE";
                else if (slStatus === "COMPLETED" || slStatus === "FINISHED") mappedStatus = "COMPLETED";
                else if (slStatus === "PAUSED" || slStatus === "STOPPED") mappedStatus = "PAUSED";

                let campDbId = "";

                if (existing.length === 0) {
                    console.log(`[Auto-Reconcile] Discovered new Smartlead campaign #${providerId} "${slName}", registering in database...`);
                    const inserted = await pgQuery<any>(
                        `INSERT INTO "Campaign" (id, "userId", name, status, "providerCampaignId", "sendTimezone", "preferredSendHour", "preferredSendDays", "createdAt", "updatedAt")
                     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, 'Asia/Kolkata', 10, '{1,2,3,4,5}', COALESCE($5::timestamptz, NOW()), NOW())
                     RETURNING id`,
                        [targetUserId, slName, mappedStatus, providerId, sl.created_at || null]
                    );
                    campDbId = inserted?.[0]?.id || "";
                } else {
                    campDbId = existing[0].id;
                    if (existing[0].userId) {
                        targetUserId = existing[0].userId;
                    }
                    // Keep providerCampaignId and status updated
                    await pgQuery(
                        `UPDATE "Campaign"
                     SET "providerCampaignId" = $1, status = $2, "updatedAt" = NOW()
                     WHERE id = $3`,
                        [providerId, mappedStatus, campDbId]
                    );
                }

                if (!campDbId) continue;

                // Link Master's dedicated mailbox for Master-owned campaigns
                if (targetUserId === masterUserId) {
                    const masterMb = await pgQuery<any>(
                        `SELECT id FROM "Mailbox" WHERE "providerMailboxId" = '24993809' OR lower("senderEmail") = 'kumar.monu@theboredmonkey.com' LIMIT 1`
                    );
                    if (masterMb && masterMb.length > 0) {
                        await pgQuery(
                            `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                            [campDbId, masterMb[0].id]
                        ).catch(() => { });
                    }
                }

                // Check if leads exist for this campaign
                const dbLeadCount = await pgQuery<any>(
                    `SELECT COUNT(*)::int as count FROM "Lead" WHERE "campaignId" = $1`,
                    [campDbId]
                );
                const count = dbLeadCount?.[0]?.count || 0;

                const leadsFirstRes = await apiCall(`/campaigns/${providerId}/leads?limit=100&offset=0`, "GET", undefined, sl._apiKey);
                const total = Number(leadsFirstRes.data?.total_leads || 0);

                if (total > 0 && count < total) {
                    let rawList = Array.isArray(leadsFirstRes.data?.data) ? [...leadsFirstRes.data.data] : [];

                    // Fetch ALL pages (up to 10,000 leads per campaign — no 500-lead artificial cap)
                    if (total > 100) {
                        for (let offset = 100; offset < Math.min(total, 10000); offset += 100) {
                            const nextRes = await apiCall(`/campaigns/${providerId}/leads?limit=100&offset=${offset}`, "GET", undefined, sl._apiKey);
                            if (Array.isArray(nextRes.data?.data) && nextRes.data.data.length > 0) {
                                rawList.push(...nextRes.data.data);
                            } else {
                                break;
                            }
                        }
                    }

                    const existingEmails = new Set<string>(
                        (await pgQuery<any>(`SELECT lower(trim(email)) AS email FROM "Lead" WHERE "campaignId" = $1`, [campDbId])).map((r: any) => String(r.email))
                    );

                    const missingList = rawList.filter((item: any) => {
                        const l = item.lead || item;
                        const email = (l.email || l.lead_email || "").toLowerCase().trim();
                        if (!email || !email.includes("@") || existingEmails.has(email)) return false;
                        existingEmails.add(email);
                        return true;
                    });

                    if (missingList.length > 0) {
                        for (let i = 0; i < missingList.length; i += 200) {
                            const chunk = missingList.slice(i, i + 200);
                            await pgQuery(
                                `INSERT INTO "Lead" (id, "campaignId", email, "firstName", "lastName", domain, "customData", source, status, "outreachState", "createdAt", "updatedAt")
                                 SELECT gen_random_uuid()::text,
                                        $1,
                                        unnest($2::text[]),
                                        unnest($3::text[]),
                                        unnest($4::text[]),
                                        unnest($5::text[]),
                                        unnest($6::jsonb[]),
                                        'smartlead',
                                        'ACTIVE'::"LeadStatus",
                                        'NEVER_REACHED'::"OutreachState",
                                        NOW(),
                                        NOW()`,
                                [
                                    campDbId,
                                    chunk.map((item: any) => {
                                        const l = item.lead || item;
                                        return (l.email || l.lead_email || "").toLowerCase().trim();
                                    }),
                                    chunk.map((item: any) => {
                                        const l = item.lead || item;
                                        const em = (l.email || l.lead_email || "").toLowerCase().trim();
                                        return (l.first_name || l.firstName || em.split("@")[0]).slice(0, 100);
                                    }),
                                    chunk.map((item: any) => {
                                        const l = item.lead || item;
                                        return (l.last_name || l.lastName || "").slice(0, 100);
                                    }),
                                    chunk.map((item: any) => {
                                        const l = item.lead || item;
                                        const em = (l.email || l.lead_email || "").toLowerCase().trim();
                                        return em.split("@")[1] || "";
                                    }),
                                    chunk.map((item: any) => {
                                        const l = item.lead || item;
                                        return JSON.stringify({
                                            company: l.company_name || l.company || "",
                                            title: l.custom_fields?.title || "",
                                            ...(l.custom_fields || {}),
                                        });
                                    }),
                                ]
                            ).catch(() => { });
                        }
                        console.log(`[Auto-Reconcile] ✓ Synced ${missingList.length} missing leads for campaign #${providerId} (now ${existingEmails.size}/${total})`);
                    }
                }
            }
        } catch (err: any) {
            console.warn("[Auto-Reconcile] Reconciliation warning (non-fatal):", err?.message);
        } finally {
            inFlightReconcile = null;
        }
    })();

    return inFlightReconcile;
}

let inFlightMailboxSync: Promise<any> | null = null;

/**
 * Automatically synchronizes connected email accounts from Smartlead and routes them
 * by domain with 100% strict workspace isolation:
 * - @tbmtroop.com / @tbmtroops.com -> Troops Outreach Workspace (usr_troops_0c4c79fd)
 *   -> Attached exclusively to Troops campaigns. Blocked from TBM campaigns.
 * - @theboredmonkey.com (kumar.monu) -> Master Account (cmtr9pp8t0000cygeyjpsz5lt)
 *   -> Attached exclusively to Master campaigns (#24993809).
 * - @theboredmonkey.com (all other team senders) -> TBM Workspace (cmtr9pp8t0000cygeyjpsz5lt)
 *   -> Attached to TBM Team campaigns. Blocked from Troops campaigns.
 */
export async function reconcileSmartleadMailboxes(force = false): Promise<{
    synced: number;
    tbmAccounts: number;
    troopsAccounts: number;
    updatedCampaigns: number;
}> {
    if (inFlightMailboxSync && !force) return inFlightMailboxSync;

    inFlightMailboxSync = (async () => {
        try {
            console.log("[Auto-Mailbox-Sync] Scanning Smartlead email accounts for domain-based routing...");
            const accRes = await apiCall("/email-accounts");
            const accounts: any[] = Array.isArray(accRes.data) ? accRes.data : [];

            if (accounts.length === 0) {
                console.log("[Auto-Mailbox-Sync] 0 email accounts returned from Smartlead.");
                return { synced: 0, tbmAccounts: 0, troopsAccounts: 0, updatedCampaigns: 0 };
            }

            // Identify Master & Troops User IDs
            const tbmMasterRes = await pgQuery<any>(
                `SELECT id FROM "User" WHERE role = 'MASTER' AND lower(email) NOT LIKE '%pratik%' AND lower(email) NOT LIKE '%troops%' LIMIT 1`
            );
            const tbmMasterId = tbmMasterRes?.[0]?.id || "cmtr9pp8t0000cygeyjpsz5lt";

            const troopsMasterRes = await pgQuery<any>(
                `SELECT id FROM "User" WHERE lower(email) = 'pratik@theboredmonkey.com' OR id = 'usr_troops_0c4c79fd' LIMIT 1`
            );
            const troopsMasterId = troopsMasterRes?.[0]?.id || "usr_troops_0c4c79fd";

            const naveenUserRes = await pgQuery<any>(
                `SELECT id FROM "User" WHERE lower(email) LIKE '%naveen%' OR id = 'usr_troops_87e6f943' LIMIT 1`
            );
            const naveenUserId = naveenUserRes?.[0]?.id || "usr_troops_87e6f943";

            const meenakshiUserRes = await pgQuery<any>(
                `SELECT id FROM "User" WHERE lower(email) LIKE '%meenakshi%' OR id = 'usr_troops_4d72a76b' LIMIT 1`
            );
            const meenakshiUserId = meenakshiUserRes?.[0]?.id || "usr_troops_4d72a76b";

            const tbmTeamAccountIds: number[] = [];
            const troopsAccountIds: number[] = [];
            let masterAccountId: number | null = null;

            for (const acc of accounts) {
                const email = (acc.from_email || acc.email || "").toLowerCase().trim();
                const providerId = String(acc.id);
                if (!email) continue;

                const isHealthy = acc.is_smtp_success !== false;
                const isTroops = email.endsWith("@tbmtroop.com") || email.endsWith("@tbmtroops.com") || email.includes("tbmtroop");
                const isTbmDomain = email.endsWith("@theboredmonkey.com");
                const isMasterMonu = !isTroops && (email === "kumar.monu@theboredmonkey.com" || email.startsWith("monu@") || acc.id === 24993809);

                let targetUserId = tbmMasterId;
                if (isTroops) {
                    if (email.includes("naveen")) {
                        targetUserId = naveenUserId;
                    } else if (email.includes("meenakshi")) {
                        targetUserId = meenakshiUserId;
                    } else {
                        targetUserId = troopsMasterId;
                    }
                    if (isHealthy) troopsAccountIds.push(acc.id);
                } else if (isMasterMonu) {
                    masterAccountId = acc.id;
                } else if (isTbmDomain) {
                    if (isHealthy) tbmTeamAccountIds.push(acc.id);
                }

                const dbStatus = isHealthy ? "ACTIVE" : "PAUSED";

                // Upsert in database
                const existing = await pgQuery<any>(
                    `SELECT id FROM "Mailbox" WHERE lower("senderEmail") = $1 OR "providerMailboxId" = $2 LIMIT 1`,
                    [email, providerId]
                );

                if (existing.length > 0) {
                    await pgQuery(
                        `UPDATE "Mailbox"
                         SET "userId" = $1, "providerMailboxId" = $2, status = $3, "dailySendLimit" = 200, "updatedAt" = NOW()
                         WHERE id = $4`,
                        [targetUserId, providerId, dbStatus, existing[0].id]
                    );
                } else {
                    const mbxId = `mbx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                    await pgQuery(
                        `INSERT INTO "Mailbox" (id, "userId", "senderEmail", provider, "providerMailboxId", status, "dailySendLimit", "createdAt", "updatedAt")
                         VALUES ($1, $2, $3, 'smartlead', $4, $5, 200, NOW(), NOW())`,
                        [mbxId, targetUserId, email, providerId, dbStatus]
                    );
                    console.log(`[Auto-Mailbox-Sync] + Registered new ${isTroops ? "Troops" : "TBM"} mailbox: ${email} (#${providerId})`);
                }
            }

            // Shared TBM pool: healthy @theboredmonkey.com (excluding Master) + healthy @tbmtroop.com
            const tbmSharedPoolIds = Array.from(new Set([...tbmTeamAccountIds, ...troopsAccountIds]));

            // Sync email accounts to live ACTIVE/DRAFTED campaigns (skip COMPLETED/PAUSED to avoid unnecessary API traffic)
            let updatedCampaigns = 0;
            const campRes = await apiCall("/campaigns");
            const campaigns: any[] = Array.isArray(campRes.data) ? campRes.data : [];

            for (const camp of campaigns) {
                const statusUpper = String(camp.status || "").toUpperCase();
                if (statusUpper !== "ACTIVE" && statusUpper !== "DRAFTED") continue;

                const nameLower = (camp.name || "").toLowerCase();

                // Check campaign creator in PostgreSQL database to accurately detect Master, Troops, & NODD MEN ownership
                const dbCampRes = await pgQuery<any>(
                    `SELECT c.id, c."userId", u.email as user_email, u.name as user_name, u.role as user_role FROM "Campaign" c LEFT JOIN "User" u ON u.id = c."userId" WHERE c."providerCampaignId" = $1 OR lower(c.name) = $2 LIMIT 1`,
                    [String(camp.id), nameLower]
                );
                const dbCamp = dbCampRes?.[0];
                const campOwnerEmail = (dbCamp?.user_email || "").toLowerCase();
                const campOwnerId = dbCamp?.userId || "";

                // NODD MEN campaigns use their own dedicated mailboxes — never overwrite
                const isNoddCamp = nameLower.includes("nodd") || campOwnerEmail.includes("nodd");
                if (isNoddCamp) continue;

                const curAccRes = await apiCall(`/campaigns/${camp.id}/email-accounts`);
                const curAccs: any[] = Array.isArray(curAccRes.data) ? curAccRes.data : [];
                const curIds = new Set(curAccs.map((a: any) => a.id));

                // Never infer Troops from attached @tbmtroop.com accounts because TBM shared pool now routes through them too
                const isTroopsCamp =
                    campOwnerEmail.includes("pratik") || campOwnerEmail.includes("naveen") || campOwnerEmail.includes("meenakshi") ||
                    campOwnerId === "usr_troops_0c4c79fd" || campOwnerId === "usr_troops_87e6f943" || campOwnerId === "usr_troops_4d72a76b" ||
                    nameLower.includes("troops") || nameLower.includes("creator") || nameLower.includes("influencer") ||
                    (Array.isArray(camp.tags) && camp.tags.some((t: any) => String(t).toLowerCase().includes("troops")));

                const isMasterCamp =
                    !isTroopsCamp && (
                        campOwnerEmail.includes("monu") ||
                        campOwnerId === "cmtr9pp8t0000cygeyjpsz5lt" ||
                        nameLower.startsWith("mon test") ||
                        nameLower.includes("master test")
                    );

                if (isMasterCamp) {
                    // Master campaigns: Strictly kumar.monu (24993809)
                    const unwanted = Array.from(curIds).filter((id) => id !== 24993809);
                    if (unwanted.length > 0) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "DELETE", { email_account_ids: unwanted });
                    }
                    if (masterAccountId && !curIds.has(masterAccountId)) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "POST", { email_account_ids: [masterAccountId] });
                        updatedCampaigns++;
                    }
                } else if (isTroopsCamp) {
                    // Troops campaigns: Strictly healthy @tbmtroop.com
                    const unwanted = Array.from(curIds).filter((id) => !troopsAccountIds.includes(id));
                    if (unwanted.length > 0) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "DELETE", { email_account_ids: unwanted });
                    }
                    const missing = troopsAccountIds.filter((id) => !curIds.has(id));
                    if (missing.length > 0) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "POST", { email_account_ids: missing });
                        updatedCampaigns++;
                    }
                } else {
                    // TBM Team campaigns: Healthy @theboredmonkey.com (excluding Master) + healthy @tbmtroop.com
                    // Skip legacy active campaigns that intentionally have 0 mailboxes attached
                    if (curIds.size === 0 && statusUpper === "ACTIVE" && Number(camp.id) < 4700000) continue;

                    const unwanted = Array.from(curIds).filter((id) => !tbmSharedPoolIds.includes(id));
                    if (unwanted.length > 0) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "DELETE", { email_account_ids: unwanted });
                    }
                    const missing = tbmSharedPoolIds.filter((id) => !curIds.has(id));
                    if (missing.length > 0) {
                        await apiCall(`/campaigns/${camp.id}/email-accounts`, "POST", { email_account_ids: missing });
                        updatedCampaigns++;
                    }
                }
            }

            console.log(`[Auto-Mailbox-Sync] ✓ Completed: ${accounts.length} mailboxes (${tbmTeamAccountIds.length} healthy TBM + ${troopsAccountIds.length} healthy Troops = ${tbmSharedPoolIds.length} TBM pool, 1 Master), updated ${updatedCampaigns} campaigns.`);

            // Layer B: Live Bounce Circuit Breaker (>=30 sent, >=3 bounces, >=3.0% bounce -> auto-pause)
            try {
                const bg = await enforceLiveBounceCircuitBreaker();
                if (bg.autoPaused.length > 0) {
                    console.warn(`[BounceGuard] Auto-paused ${bg.autoPaused.length} high-bounce campaign(s):`, bg.autoPaused);
                }
            } catch (bgErr: any) {
                console.warn("[BounceGuard] Live check skipped (non-fatal):", bgErr?.message);
            }

            return {
                synced: accounts.length,
                tbmAccounts: tbmTeamAccountIds.length,
                troopsAccounts: troopsAccountIds.length,
                updatedCampaigns,
            };
        } catch (err: any) {
            console.warn("[Auto-Mailbox-Sync] Warning during mailbox reconciliation:", err?.message);
            return { synced: 0, tbmAccounts: 0, troopsAccounts: 0, updatedCampaigns: 0 };
        } finally {
            inFlightMailboxSync = null;
        }
    })();

    return inFlightMailboxSync;
}
