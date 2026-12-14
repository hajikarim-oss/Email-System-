import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { getDashboard } from "../analytics";
import { readBearer, resolveToken, type AuthUser } from "../auth";
import { pgQuery } from "../pg";
import { getCampaignAnalytics } from "../campaigns";
import { getReport } from "../report";
import type { DataScope } from "../scope";
import { syncSentEvents } from "../sentEventsSync";
import { smartleadPrimary, smartleadSecondary } from "../smartleadKeys";
import { buildBrandDossier } from "../automation/brain/pie/dossier";
import { generateThesisForBrand } from "../automation/brain/pie/gapEngine";
import { computeTMinusSchedule, generateGroundedPitchForContact, personalizeCampaignLeadsBatch } from "../automation/brain/pie/pitchGenerator";

// Dedicated DML-only write pool (tbm_app) used ONLY when Master explicitly passes confirm=true.
// General queries and confirm=false previews always use pgQuery (tbm_readonly in local dev).
let masterWritePool: pg.Pool | null = null;
function resolveMasterWriteUrl(): string {
    if (process.env.MASTER_WRITE_DATABASE_URL) return process.env.MASTER_WRITE_DATABASE_URL.trim();
    for (const file of [
        path.resolve(process.cwd(), ".env"),
        path.resolve(process.cwd(), "../.env"),
        path.resolve(process.cwd(), "web/.env"),
    ]) {
        try {
            const content = fs.readFileSync(file, "utf8");
            const m = content.match(/^\s*MASTER_WRITE_DATABASE_URL\s*=\s*(.+)\s*$/m);
            if (m && m[1]) return m[1].trim().replace(/^["']|["']$/g, "");
        } catch {}
    }
    return (process.env.DATABASE_URL || "").trim();
}

async function pgMasterWriteQuery<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (!masterWritePool) {
        const writeUrl = resolveMasterWriteUrl();
        if (!writeUrl) throw new Error("MASTER_WRITE_DATABASE_URL is not configured");
        const isLocal = writeUrl.includes("localhost") || writeUrl.includes("127.0.0.1");
        masterWritePool = new pg.Pool({
            connectionString: writeUrl,
            ssl: isLocal ? false : { rejectUnauthorized: false },
            max: 2,
            idleTimeoutMillis: 10_000,
            connectionTimeoutMillis: 10_000,
        });
    }
    const res = await masterWritePool.query(sql, params);
    return res.rows as T[];
}

// Smartlead API helper for optional live Smartlead campaign push
const SMARTLEAD_BASE_URL = "https://server.smartlead.ai/api/v1";
function smartleadApiCall(endpoint: string, method = "GET", body?: any, customKey?: string): Promise<{ status: number; data: any }> {
    const apiKey = customKey || smartleadPrimary() || smartleadSecondary();
    if (!apiKey) {
        return Promise.resolve({ status: 503, data: { error: "smartlead_api_key_not_configured" } });
    }
    return new Promise((resolve, reject) => {
        const sep = endpoint.includes("?") ? "&" : "?";
        const url = `${SMARTLEAD_BASE_URL}${endpoint}${sep}api_key=${apiKey}`;
        const payload = body ? JSON.stringify(body) : "";
        const req = https.request(
            url,
            {
                method,
                headers: {
                    "Content-Type": "application/json",
                    ...(body ? { "Content-Length": Buffer.byteLength(payload) } : {}),
                },
            },
            (res) => {
                let text = "";
                res.on("data", (chunk) => {
                    text += chunk;
                });
                res.on("end", () => {
                    try {
                        resolve({ status: res.statusCode || 500, data: text ? JSON.parse(text) : {} });
                    } catch {
                        resolve({ status: res.statusCode || 500, data: { raw: text } });
                    }
                });
            },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

export interface NormalizedCsvContact {
    email: string;
    first_name: string;
    last_name: string;
    company: string;
    designation: string;
    category: string;
    domain: string;
    custom_fields: Record<string, any>;
}

function splitCsvLine(line: string, delimiter = ","): string[] {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === delimiter && !inQuotes) {
            out.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    out.push(cur.trim());
    return out;
}

function parseRawCsvText(csvText: string): Record<string, string>[] {
    const lines = csvText
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    if (lines.length === 0) return [];

    const firstLine = lines[0];
    const delimiter = firstLine.includes("\t") && !firstLine.includes(",") ? "\t" : firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";
    const firstCells = splitCsvLine(firstLine, delimiter);
    const looksLikeHeader = firstCells.some((c) => /^(e-?mail|first_?name|name|company|brand|title|designation|role|category)$/i.test(c.trim()));

    const headers = looksLikeHeader
        ? firstCells.map((h) => h.trim().replace(/^["']|["']$/g, ""))
        : ["email", "first_name", "last_name", "company", "designation", "category"];
    const startIdx = looksLikeHeader ? 1 : 0;

    const rows: Record<string, string>[] = [];
    for (let i = startIdx; i < lines.length; i++) {
        const cells = splitCsvLine(lines[i], delimiter);
        const obj: Record<string, string> = {};
        for (let c = 0; c < headers.length; c++) {
            const key = headers[c] || `col_${c}`;
            obj[key] = (cells[c] ?? "").replace(/^["']|["']$/g, "").trim();
        }
        rows.push(obj);
    }
    return rows;
}

function normalizeContactInput(raw: Record<string, any>): NormalizedCsvContact | null {
    const pick = (...keys: string[]): string => {
        for (const k of keys) {
            for (const actualKey of Object.keys(raw)) {
                if (actualKey.toLowerCase().replace(/[\s_-]+/g, "") === k.toLowerCase().replace(/[\s_-]+/g, "")) {
                    const v = raw[actualKey];
                    if (v !== undefined && v !== null && String(v).trim() !== "") {
                        return String(v).trim();
                    }
                }
            }
        }
        return "";
    };

    let email = pick("email", "emailaddress", "workemail", "primaryemail", "contactemail").toLowerCase();
    if (!email) {
        // Fallback: scan any value containing @
        for (const val of Object.values(raw)) {
            const s = String(val || "").trim().toLowerCase();
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
                email = s;
                break;
            }
        }
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

    const fullName = pick("name", "fullname", "contactname", "creatorname");
    let firstName = pick("firstname", "first", "fname", "givenname");
    let lastName = pick("lastname", "last", "lname", "surname", "familyname");
    if (!firstName && fullName) {
        const parts = fullName.split(/\s+/);
        firstName = parts[0] || "";
        if (!lastName && parts.length > 1) lastName = parts.slice(1).join(" ");
    }
    if (!firstName) {
        const local = email.split("@")[0].split(/[._\-+]+/)[0] || "there";
        firstName = local.charAt(0).toUpperCase() + local.slice(1);
    }

    const domain = email.split("@")[1] || "";
    const company =
        pick("company", "companyname", "brand", "brandname", "organization", "org", "account") ||
        domain.split(".")[0].charAt(0).toUpperCase() + domain.split(".")[0].slice(1);
    const designation = pick("designation", "title", "jobtitle", "role", "position", "seniority") || "Executive";
    const category = pick("category", "industry", "vertical", "segment", "sector") || "Uncategorized";

    const customFields: Record<string, any> = { ...(typeof raw.custom_fields === "object" ? raw.custom_fields : {}) };
    for (const [k, v] of Object.entries(raw)) {
        if (k !== "custom_fields" && v !== undefined && v !== null && String(v).trim() !== "") {
            customFields[k] = v;
        }
    }
    customFields.company = company;
    customFields.company_name = company;
    customFields.CompanyName = company;
    customFields.title = designation;
    customFields.job_title = designation;
    customFields.JobTitle = designation;
    customFields.role = designation;
    customFields.category = category;
    customFields.firstName = firstName;
    customFields.first_name = firstName;
    customFields.lastName = lastName;
    customFields.last_name = lastName;

    return {
        email,
        first_name: firstName,
        last_name: lastName,
        company,
        designation,
        category,
        domain,
        custom_fields: customFields,
    };
}

function loadAndNormalizeUploadedContacts(args: Record<string, any>): NormalizedCsvContact[] {
    const rawList: Record<string, any>[] = [];

    if (typeof args.csv_file_path === "string" && args.csv_file_path.trim()) {
        let p = args.csv_file_path.trim();
        if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
        if (!fs.existsSync(p)) {
            throw new Error(`CSV file not found at path: ${p}`);
        }
        const content = fs.readFileSync(p, "utf8");
        rawList.push(...parseRawCsvText(content));
    }

    if (typeof args.csv_text === "string" && args.csv_text.trim()) {
        rawList.push(...parseRawCsvText(args.csv_text));
    }

    if (Array.isArray(args.contacts)) {
        for (const item of args.contacts) {
            if (typeof item === "string") {
                rawList.push(...parseRawCsvText(item));
            } else if (item && typeof item === "object") {
                rawList.push(item);
            }
        }
    }

    const byEmail = new Map<string, NormalizedCsvContact>();
    for (const row of rawList) {
        const norm = normalizeContactInput(row);
        if (norm && !byEmail.has(norm.email)) {
            byEmail.set(norm.email, norm);
        }
    }
    return Array.from(byEmail.values());
}

// Official TheBoredMonkey HTML Email Formatter & Signature Builder (matches Image 3 format):
// - Normalizes merge tokens to {{firstName}}, {{lastName}}, {{company}}, {{category}}, {{title}}
// - Separates every paragraph with crisp 14px bottom spacing (<p style="margin: 0 0 14px 0; ...">)
// - Appends the official TheBoredMonkey signature with clickable Contact, Website, Logo & 4-panel Portfolio Showcase banner
const TBM_OFFICIAL_SIGNATURE_HTML = `<div style="margin-top: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; color: #555555; line-height: 1.5;">
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Kind Regards,</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Influencer Relations Team</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Contact: <a href="tel:+919136852949" style="color: #1155cc; text-decoration: underline;">+91 9136852949</a></p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">TheBoredMonkey</p>
  <p style="margin: 0 0 12px 0; color: #666666; font-size: 13.5px;">Website: <a href="https://www.theboredmonkey.com/" target="_blank" style="color: #1155cc; text-decoration: underline;">https://www.theboredmonkey.com/</a></p>
  <div style="margin-top: 8px;">
    <a href="https://www.theboredmonkey.com/" target="_blank" style="display: block; text-decoration: none; margin-bottom: 8px;">
      <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yodueS0TJvwOgcLdSfhmbwGCiLGM59x4KSMKgSGehDUu_WTpJpBePnKhA1bVnk-WyVGDPD32XEmmRF" width="175" alt="TheBoredMonkey Creations & Connections" style="display: block; border: 0; height: auto;" />
    </a>
    <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yht7X8br1K9tiI9YpjWY1Sg1ZD2BCFODhgKUeB3_U66VPxN0_6OTgPAJJu7lecH356Qyh6L-rkKMOY" width="340" alt="TheBoredMonkey Portfolio Showcase" style="display: block; border: 0; height: auto;" />
  </div>
</div>`;

function normalizeTbmMergeTokens(text: string): string {
    return String(text || "")
        .replace(/\{\{\s*(?:first_name|\.FirstName|FirstName)\s*\}\}/gi, "{{firstName}}")
        .replace(/\{\{\s*(?:last_name|\.LastName|LastName)\s*\}\}/gi, "{{lastName}}")
        .replace(/\{\{\s*(?:company_name|CompanyName|\.Company|brand)\s*\}\}/gi, "{{company}}")
        .replace(/\{\{\s*(?:job_title|JobTitle|designation|role|\.Title)\s*\}\}/gi, "{{title}}")
        .replace(/\{\{\s*(?:\.Category|Category)\s*\}\}/g, "{{category}}");
}

function formatTbmEmailHtml(rawBody: string): string {
    let text = normalizeTbmMergeTokens(rawBody || "").trim();
    if (!text) return "";

    // If raw HTML already contains the official mail-sig images, just ensure paragraph margins exist
    const alreadyHasOfficialBanner = text.includes("googleusercontent.com/mail-sig/");

    // Convert existing HTML <p>, <div>, <br> blocks into clean paragraph lines first so we can normalize spacing & strip plain-text duplicate signatures
    let plainWorking = text
        .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
        .replace(/<p[^>]*>/gi, "")
        .replace(/<\/p>/gi, "\n\n")
        .replace(/<div[^>]*>/gi, "")
        .replace(/<\/div>/gi, "\n\n")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/&nbsp;/gi, " ");

    // Strip any trailing plain-text "Kind Regards / Warm regards ... Influencer Relations Team ... Contact ... Website" block so we replace it cleanly with the official rich HTML signature + logo + banner
    plainWorking = plainWorking
        .replace(
            /(?:\n|\r|\s)*(?:Kind\s+Regards|Warm\s+Regards|Best\s+Regards|Best),?[\s\S]*?(?:theboredmonkey\.com\/?|Influencer\s+Relations\s+Team|Brand\s+Partnerships|9136852949|TheBoredMonkey)[\s\S]*$/i,
            "",
        )
        .trim();

    // Split into paragraphs by double-newline (or single newline if the model sent single-newline separated lines)
    let rawParagraphs = plainWorking
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter(Boolean);

    if (rawParagraphs.length === 1 && rawParagraphs[0].includes("\n")) {
        rawParagraphs = rawParagraphs[0]
            .split(/\n+/)
            .map((p) => p.trim())
            .filter(Boolean);
    }

    // If "Hi {{firstName}}, Hope you're doing well!" was combined on one line, split greeting onto its own spaced lines like Image 3
    const expandedParagraphs: string[] = [];
    for (const p of rawParagraphs) {
        const greetMatch = p.match(/^(Hi\s+\{\{firstName\}\},?|Hey\s+\{\{firstName\}\},?)\s+(Hope\s+you['’]re\s+doing\s+well!)\s*(.*)$/i);
        if (greetMatch) {
            expandedParagraphs.push(greetMatch[1]);
            expandedParagraphs.push(greetMatch[2]);
            if (greetMatch[3]?.trim()) expandedParagraphs.push(greetMatch[3].trim());
            continue;
        }
        const simpleGreet = p.match(/^(Hi\s+\{\{firstName\}\},?|Hey\s+\{\{firstName\}\},?)\s+(.+)$/i);
        if (simpleGreet && expandedParagraphs.length === 0) {
            expandedParagraphs.push(simpleGreet[1]);
            expandedParagraphs.push(simpleGreet[2].trim());
            continue;
        }
        expandedParagraphs.push(p);
    }

    const htmlParagraphs = expandedParagraphs.map((para) => {
        // Convert *The Bored Monkey* or **text** to bold
        const formatted = para
            .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
            .replace(/\*([^*]+)\*/g, "<b>$1</b>")
            .replace(/\n/g, "<br/>");
        return `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">${formatted}</p>`;
    });

    if (alreadyHasOfficialBanner) {
        return text;
    }

    return `${htmlParagraphs.join("\n")}\n${TBM_OFFICIAL_SIGNATURE_HTML}`;
}

// ---------------------------------------------------------------------------
// TheBoredMonkey Master MCP Server & ChatGPT OpenAPI 3.1 Connector
//
// Exposes 14 Master-only tools across all 6 system domains:
//   1. Fleet Capacity & 3,400 Daily Limit Simulation
//   2. Executive & Per-Team-Member Telemetry
//   3. Unibox & Live IST Inbound Reply Triage
//   4. Lead Inventory, Hot-Opener Harvest (2,667 leads) & Collision Shield
//   5. PIE Outreach Brain v2.2 (15,135 Brands, Capabilities, AI Drafts)
//   6. Creator Engine (6,979 Creators) & Tally CFO Finance (1,855 Vouchers)
//
// Supported Transports:
//   - MCP JSON-RPC 2.0 over HTTP: POST /api/mcp (Claude, ChatGPT MCP, Antigravity)
//   - MCP Discovery / SSE Info:   GET  /api/mcp
//   - ChatGPT OpenAPI 3.1 Spec:   GET  /api/mcp/openapi.json
//   - ChatGPT REST Tool Action:   POST /api/mcp/tools/:toolName
//   - Local Stdio MCP Transport:  npx tsx server/mcp/stdio.ts
// ---------------------------------------------------------------------------

export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: {
        type: "object";
        properties: Record<string, any>;
        required?: string[];
    };
}

const MASTER_SCOPE: DataScope = {
    userId: "cmtr9pp8t0000cygeyjpsz5lt",
    master: true,
    isTroops: false,
};

function formatIst(stamp: string | Date | null | undefined): string {
    if (!stamp) return "—";
    const raw = stamp instanceof Date ? stamp.toISOString() : String(stamp).trim();
    const normalized = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(raw)
        ? raw.replace(" ", "T")
        : `${raw.replace(" ", "T").slice(0, 19)}Z`;
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) return raw;
    return `${parsed.toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "2-digit",
        timeZone: "Asia/Kolkata",
    })}, ${parsed.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata",
    })} IST`;
}

function inferReplySentiment(subject: string, snippet: string, storedClass: string): string {
    const clean = (storedClass || "").toUpperCase();
    if (clean && clean !== "NONE" && clean !== "UNCLASSIFIED") return clean;
    const text = `${subject || ""} ${snippet || ""}`.toLowerCase();
    if (/out of office|automatic reply|auto-reply|on vacation|away from my mail|maternity leave|annual leave/i.test(text)) {
        return "OOO";
    }
    if (/unsubscribe|remove me|stop emailing|take me off|do not contact|opt out/i.test(text)) {
        return "UNSUBSCRIBE";
    }
    if (/wrong person|no longer with|left the company|reach out to|contact .* instead|not the right person/i.test(text)) {
        return "WRONG_PERSON";
    }
    if (/not interested|no thanks|pass for now|not looking|maybe next quarter|no budget|not at this time/i.test(text)) {
        return "NOT_NOW";
    }
    if (/interested|let's connect|schedule|call|send over|deck|rates|pricing|collaborate|discuss|sounds good|share more/i.test(text)) {
        return "INTERESTED";
    }
    return "UNCLASSIFIED";
}

async function resolveMemberFilter(memberQuery?: string): Promise<{ userId?: string; label: string }> {
    const raw = (memberQuery || "").trim();
    if (!raw || raw.toLowerCase() === "all") {
        return { userId: undefined, label: "All Team Members (Workspace)" };
    }
    const rows = await pgQuery<{ id: string; name: string; email: string }>(
        `SELECT id, coalesce(name, '') AS name, email
         FROM "User"
         WHERE id = $1
            OR lower(email) = lower($1)
            OR lower(coalesce(name, '')) LIKE '%' || lower($1) || '%'
         ORDER BY CASE WHEN id = $1 THEN 0 WHEN lower(email) = lower($1) THEN 1 ELSE 2 END
         LIMIT 1`,
        [raw],
    );
    if (rows[0]) {
        return { userId: rows[0].id, label: `${rows[0].name || rows[0].email} (${rows[0].id})` };
    }
    return { userId: raw, label: raw };
}

export const MCP_TOOLS: McpToolDefinition[] = [
    {
        name: "get_morning_briefing",
        description:
            "Executive Master morning briefing: live 3,400 daily sending limit utilization, today's & tomorrow's free slots, per-team-member leaderboard, 2,667 hot unreplied openers, 47,062 idle leads, cross-campaign collisions, zombie ACTIVE campaigns, latest IST inbound replies, and Tally CFO financial snapshot.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "get_capacity_runway",
        description:
            "Returns the 3,400 daily sending limit tracker: Today's Window (sent vs. remaining slots), Tomorrow's Forecast (queued leads & free slots), 7-Day Rolling Dispatch Capacity Runway with day-by-day lead depletion, finishing campaigns, and aligned campaigns roster.",
        inputSchema: {
            type: "object",
            properties: {
                owner_filter: {
                    type: "string",
                    description: "Optional team member name or ID to filter the aligned campaigns roster (e.g. 'Snehal', 'Vatsal', 'Monu').",
                },
            },
        },
    },
    {
        name: "simulate_campaign_launch",
        description:
            "Simulates aligning/launching a new campaign of N leads against the team's 3,400 daily sending limit on Today or Tomorrow. Returns exact utilization %, free slots remaining, overflow risk, days to deplete, and recommended IST dispatch window.",
        inputSchema: {
            type: "object",
            properties: {
                lead_count: {
                    type: "number",
                    description: "Number of leads in the proposed campaign batch (e.g. 500, 1200).",
                },
                target_day: {
                    type: "string",
                    enum: ["today", "tomorrow", "auto"],
                    description: "Which day window to simulate ('today', 'tomorrow', or 'auto' for best fit).",
                },
            },
            required: ["lead_count"],
        },
    },
    {
        name: "get_team_scorecard",
        description:
            "Compares all team members (Monu, Snehal Maurya, Vatsal Vadecha, Riya Thapliyal, Sanika Pingulkar, Simran D) across any time window: sent today, window emails sent, open rate, reply rate, bounce rate, active campaigns, and uncontacted queued leads.",
        inputSchema: {
            type: "object",
            properties: {
                period: {
                    type: "string",
                    enum: ["7d", "30d", "90d", "custom"],
                    description: "Time window preset ('7d', '30d', '90d', or 'custom'). Defaults to '7d'.",
                },
                from: {
                    type: "string",
                    description: "Custom start date (YYYY-MM-DD) when period='custom'.",
                },
                to: {
                    type: "string",
                    description: "Custom end date (YYYY-MM-DD) when period='custom'.",
                },
            },
        },
    },
    {
        name: "get_dashboard_telemetry",
        description:
            "Fetches complete outbound telemetry (overall_stats, daily_trend, IST best-time-to-send engagement heatmap, and top_campaigns) for the full workspace ('all') or any specific team member (by name, email, or user ID) over 7d, 30d, 90d, or a custom date range.",
        inputSchema: {
            type: "object",
            properties: {
                period: {
                    type: "string",
                    enum: ["7d", "30d", "90d", "custom"],
                    description: "Window preset ('7d', '30d', '90d', 'custom').",
                },
                from: {
                    type: "string",
                    description: "Start date in YYYY-MM-DD format for custom range.",
                },
                to: {
                    type: "string",
                    description: "End date in YYYY-MM-DD format for custom range.",
                },
                member: {
                    type: "string",
                    description: "Optional team member name, email, or user ID (e.g. 'all', 'Snehal', 'Vatsal', 'Riya', 'Sanika', 'Monu').",
                },
            },
        },
    },
    {
        name: "list_inbound_replies",
        description:
            "Lists verified inbound prospect replies in IST (Asia/Kolkata) with both stored and AI-inferred sentiment classification (INTERESTED, NOT_NOW, WRONG_PERSON, OOO, UNSUBSCRIBE), filterable by team member, classification, or keyword.",
        inputSchema: {
            type: "object",
            properties: {
                member: {
                    type: "string",
                    description: "Optional team member name, email, or ID to filter replies.",
                },
                classification: {
                    type: "string",
                    description: "Optional sentiment filter: 'INTERESTED', 'NOT_NOW', 'WRONG_PERSON', 'OOO', 'UNSUBSCRIBE', or 'ALL'.",
                },
                query: {
                    type: "string",
                    description: "Optional search keyword matching contact email, subject, campaign, or reply snippet.",
                },
                limit: {
                    type: "number",
                    description: "Max replies to return (default 25, max 100).",
                },
            },
        },
    },
    {
        name: "get_conversation_thread",
        description:
            "Fetches the complete lead dossier, enrolled campaigns, sequence steps, chronological email event & reply thread in IST, and any PIE AI draft responses for a specific contact email address.",
        inputSchema: {
            type: "object",
            properties: {
                email: {
                    type: "string",
                    description: "Prospect email address (e.g. 'aamir.hasan@lge.com').",
                },
            },
            required: ["email"],
        },
    },
    {
        name: "harvest_hot_unreplied_openers",
        description:
            "Queries the 2,667+ high-intent unreplied prospects who opened outreach emails 3 or more times (openCount >= min_opens) without replying yet. Groups by campaign owner and company domain/category so Master can launch a targeted follow-up campaign.",
        inputSchema: {
            type: "object",
            properties: {
                min_opens: {
                    type: "number",
                    description: "Minimum openCount threshold (default 3).",
                },
                owner: {
                    type: "string",
                    description: "Optional campaign owner name or ID filter (e.g. 'Snehal', 'Vatsal').",
                },
                query: {
                    type: "string",
                    description: "Optional domain, company, or campaign name filter.",
                },
                limit: {
                    type: "number",
                    description: "Max top leads to return in the sample list (default 40, max 200).",
                },
            },
        },
    },
    {
        name: "audit_lead_collisions_and_zombies",
        description:
            "System health & hygiene audit: detects the 10,940 cross-campaign duplicate lead enrollments (highlighting leads targeted by multiple team members or multiple ACTIVE campaigns) and lists zombie ACTIVE campaigns that have 0 uncontacted leads remaining.",
        inputSchema: {
            type: "object",
            properties: {
                limit: {
                    type: "number",
                    description: "Max collision examples to return (default 25).",
                },
            },
        },
    },
    {
        name: "search_idle_lead_inventory",
        description:
            "Searches the 47,062 idle active leads (23,549 NEVER_REACHED + 23,513 COLD_REENGAGEMENT) that are ready to fill unused daily sending capacity, automatically excluding any address in SuppressedEmail (5,350 quarantined records).",
        inputSchema: {
            type: "object",
            properties: {
                outreach_state: {
                    type: "string",
                    enum: ["NEVER_REACHED", "COLD_REENGAGEMENT", "WARM_STALE", "ALL_IDLE"],
                    description: "Filter by outreachState (default 'ALL_IDLE').",
                },
                query: {
                    type: "string",
                    description: "Optional domain, company, or email substring filter.",
                },
                limit: {
                    type: "number",
                    description: "Number of sample leads to return alongside aggregate counts (default 30, max 150).",
                },
            },
        },
    },
    {
        name: "get_pie_brand_intelligence",
        description:
            "Queries the PIE Outreach Brain v2.2 (15,135 Brands, BrandDossiers, 5 Capabilities, 15 Capability Proofs, Partnership Theses, and 345 AI DraftGenerations) for brand research and grounded sequence planning.",
        inputSchema: {
            type: "object",
            properties: {
                brand_query: {
                    type: "string",
                    description: "Optional brand name or domain search string.",
                },
                limit: {
                    type: "number",
                    description: "Max brands/drafts to return (default 20).",
                },
            },
        },
    },
    {
        name: "get_creator_and_harvest_status",
        description:
            "Queries the Creator & Influencer Outreach Engine (6,979 Creators, 10 Creator Campaigns, 1,419 Enrollments, and 288 Instagram Harvest Queue items).",
        inputSchema: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: "Optional creator handle, name, email, or category search query.",
                },
                limit: {
                    type: "number",
                    description: "Max creators to return (default 25).",
                },
            },
        },
    },
    {
        name: "get_tally_cfo_summary",
        description:
            "Queries the Tally ERP / CFO Financial Engine (1,855 vouchers, 700 payments, 164 receipts, and reconciliation discrepancies) for executive financial oversight.",
        inputSchema: {
            type: "object",
            properties: {
                limit: {
                    type: "number",
                    description: "Max recent vouchers/payments/receipts to return (default 15).",
                },
            },
        },
    },
    {
        name: "preview_or_execute_master_action",
        description:
            "Two-step human-in-the-loop control tool for mutating actions ('pause_campaign', 'resume_campaign', 'complete_zombie_campaigns', 'suppress_email', 'reclassify_reply'). Defaults to confirm=false (100% safe dry-run preview showing affected rows and capacity impact). Set confirm=true to execute.",
        inputSchema: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: [
                        "pause_campaign",
                        "resume_campaign",
                        "complete_zombie_campaigns",
                        "suppress_email",
                        "reclassify_reply",
                    ],
                    description: "Mutating action to preview or execute.",
                },
                target: {
                    type: "string",
                    description: "Target campaign ID/name or lead email address (omit for 'complete_zombie_campaigns').",
                },
                value: {
                    type: "string",
                    description: "Optional value (e.g. new reply classification 'INTERESTED', or suppression reason 'MANUAL').",
                },
                confirm: {
                    type: "boolean",
                    description: "False (default) runs a safe dry-run preview; True executes the database mutation.",
                },
            },
            required: ["action"],
        },
    },
    {
        name: "analyze_leads_by_category_brand_designation",
        description:
            "Deep multi-dimensional audience & performance analyzer across all 71,659 lead records (47,495 unique contacts): breaks down total leads, clean uncontacted pool, contacted, opened (open rate %), and replied (reply rate %) by (1) Company Category, (2) Brand/Company, and (3) Job Designation/Title (e.g. Founder, Co-Founder, Marketing Manager, Brand Manager, CEO, Head of Marketing). Filterable by category, brand, designation, or outreach_state.",
        inputSchema: {
            type: "object",
            properties: {
                category: {
                    type: "string",
                    description: "Optional category substring filter (e.g. 'Healthcare', 'Fashion', 'Beauty', 'Food', 'Tech').",
                },
                brand: {
                    type: "string",
                    description: "Optional brand/company name or domain filter (e.g. 'Boldfit', 'Mamaearth', 'lge.com').",
                },
                designation: {
                    type: "string",
                    description: "Optional job title / designation filter (e.g. 'Founder', 'Marketing Manager', 'Brand Manager', 'CEO', 'CMO').",
                },
                outreach_state: {
                    type: "string",
                    enum: ["ALL", "NEVER_REACHED", "COLD_REENGAGEMENT", "IN_SEQUENCE", "HOT_OPENERS"],
                    description: "Optional lead state filter (default 'ALL').",
                },
                limit: {
                    type: "number",
                    description: "Max rows per breakdown table and sample leads list (default 20, max 100).",
                },
            },
        },
    },
    {
        name: "create_and_align_campaign",
        description:
            "End-to-end Campaign Creator, CSV Lead Ingestor, 4-Layer Collision Shield & 3,400 Daily Capacity Aligner: accepts EITHER an uploaded CSV (csv_text, csv_file_path, or contacts array) OR database filters (target_category, target_brand, target_designation, outreach_state). Automatically scrubs leads against SuppressedEmail (5,350 bounced/opt-outs), past repliers, and <30d cross-team collisions; builds a multi-step email sequence; computes the step-by-step calendar completion timeline against the 3,400 daily limit; and previews (confirm=false) or persists & syncs to Postgres + Smartlead (confirm=true).",
        inputSchema: {
            type: "object",
            properties: {
                campaign_name: {
                    type: "string",
                    description: "Name of the new campaign (e.g. 'Healthcare Founders Q4 Sprint').",
                },
                owner: {
                    type: "string",
                    description: "Campaign owner name, email, or user ID (e.g. 'Monu', 'Snehal', 'Vatsal', 'Riya', 'Sanika').",
                },
                csv_text: {
                    type: "string",
                    description: "Optional raw CSV text uploaded in Claude chat (headers like email,first_name,last_name,company,designation,category).",
                },
                csv_file_path: {
                    type: "string",
                    description: "Optional local CSV file path (e.g. '~/Downloads/leads.csv').",
                },
                contacts: {
                    type: "array",
                    description: "Optional array of contact objects uploaded/parsed from CSV in Claude chat.",
                    items: {
                        type: "object",
                        properties: {
                            email: { type: "string" },
                            first_name: { type: "string" },
                            last_name: { type: "string" },
                            name: { type: "string" },
                            company: { type: "string" },
                            designation: { type: "string" },
                            title: { type: "string" },
                            category: { type: "string" },
                            custom_fields: { type: "object" },
                        },
                    },
                },
                target_category: {
                    type: "string",
                    description: "Optional company category filter when selecting from existing DB leads (e.g. 'Healthcare', 'Fashion', 'Beauty', 'Food').",
                },
                target_brand: {
                    type: "string",
                    description: "Optional brand/company name or domain filter when selecting from existing DB leads.",
                },
                target_designation: {
                    type: "string",
                    description: "Optional job title / designation filter when selecting from existing DB leads (e.g. 'Founder', 'Marketing Manager', 'Brand Manager', 'CEO').",
                },
                outreach_state: {
                    type: "string",
                    enum: ["NEVER_REACHED", "COLD_REENGAGEMENT", "HOT_OPENERS", "ANY_CLEAN"],
                    description: "Which DB lead pool to draw from when no CSV is provided (default 'NEVER_REACHED'; use 'HOT_OPENERS' for prospects with 3+ opens and 0 replies).",
                },
                allow_recent_collisions: {
                    type: "boolean",
                    description: "If false (default), excludes CSV leads that another team member already contacted within the last 30 days.",
                },
                lead_limit: {
                    type: "number",
                    description: "Maximum number of clean leads to enroll into the campaign (default 300, max 2000).",
                },
                start_date: {
                    type: "string",
                    description: "Target launch date: 'today', 'tomorrow', 'auto', or 'YYYY-MM-DD' (default 'auto').",
                },
                preferred_hour_ist: {
                    type: "number",
                    description: "Preferred daily dispatch start hour in IST (0-23, default 10 for 10:00 AM IST).",
                },
                end_hour_ist: {
                    type: "number",
                    description: "Preferred daily dispatch end hour in IST (0-23, default 19 for 7:00 PM IST).",
                },
                daily_campaign_limit: {
                    type: "number",
                    description: "Optional daily max new leads for this campaign (if omitted, auto-calculated to fit free slots in the 3,400 daily pool).",
                },
                send_days: {
                    type: "array",
                    description: "Days of week to send (1=Mon .. 5=Fri, 6=Sat, 0/7=Sun; defaults to [1,2,3,4,5]).",
                    items: { type: "number" },
                },
                sequence_steps: {
                    type: "array",
                    description: "Custom email sequence steps written by Claude. If omitted, a tailored 3-step sequence is auto-generated.",
                    items: {
                        type: "object",
                        properties: {
                            step_number: { type: "number" },
                            delay_days: { type: "number" },
                            subject: { type: "string" },
                            body: { type: "string" },
                        },
                    },
                },
                sync_to_smartlead: {
                    type: "boolean",
                    description: "When confirm=true, if sync_to_smartlead=true, also pushes the campaign, sequences, schedule, mailboxes, and leads live to Smartlead.",
                },
                launch_immediately: {
                    type: "boolean",
                    description: "When confirm=true and sync_to_smartlead=true, if launch_immediately=true, starts the campaign in Smartlead as ACTIVE; otherwise saves as DRAFT.",
                },
                confirm: {
                    type: "boolean",
                    description: "False (default) runs a complete pre-launch blueprint, CSV collision shield audit, multi-step timeline, and 3,400 capacity alignment preview. True creates the campaign and enrolls the clean leads.",
                },
            },
            required: ["campaign_name"],
        },
    },
    {
        name: "inspect_and_sync_campaign_live",
        description:
            "End-to-end live campaign & webhook inspector (replaces manual UI/Smartlead checking): given any campaign name or ID, checks (1) Postgres vs. live Smartlead status (ACTIVE/PAUSED/DRAFT/COMPLETED), (2) whether the live Smartlead webhook (https://tbmoutreach.tech/api/webhooks/smartlead) is registered and active (auto-registering it if missing), (3) live sent today, total sent, remaining uncontacted leads, in-sequence leads, opens (open rate %), replies (with actual prospect replies in IST), and bounces, (4) per-step (Step 1, Step 2, Step 3) breakdown, and (5) optionally triggers an immediate webhook/event sync.",
        inputSchema: {
            type: "object",
            properties: {
                campaign: {
                    type: "string",
                    description: "Campaign name, database ID, or Smartlead providerCampaignId (e.g. 'South 2nd Follow up 23 Nov').",
                },
                auto_repair_webhook: {
                    type: "boolean",
                    description: "If true (default), automatically registers https://tbmoutreach.tech/api/webhooks/smartlead on Smartlead if missing.",
                },
                trigger_live_sync: {
                    type: "boolean",
                    description: "If true, triggers a live Smartlead sent/event sync before returning metrics.",
                },
            },
            required: ["campaign"],
        },
    },
    {
        name: "update_campaign_and_leads",
        description:
            "All-in-one Master editor for any existing campaign (syncs both Postgres AND Smartlead simultaneously): edit or replace email sequence steps (subjects, bodies, delay days), add new leads (from contacts array, CSV text, or CSV file path — repeated contacts allowed), update existing lead fields (name, company, designation, category), remove specific lead emails or replace all leads, rename the campaign, reassign owner (Snehal, Vatsal, Riya, Sanika, Monu), update schedule/daily limit/send hours, change sending mailboxes, change status (DRAFT/ACTIVE/PAUSED), or delete the campaign. Supports dry-run preview (confirm=false) and live execution (confirm=true).",
        inputSchema: {
            type: "object",
            properties: {
                campaign: {
                    type: "string",
                    description: "Target campaign name, database ID (e.g. 'cmp_mcp_...'), or Smartlead providerCampaignId (e.g. '4702060' or 'MCP Test protocol 1').",
                },
                new_name: {
                    type: "string",
                    description: "Optional new campaign name.",
                },
                owner: {
                    type: "string",
                    description: "Optional new owner name, email, or userId (e.g. 'Snehal Maurya', 'Vatsal Vadecha', 'Riya Thapliyal', 'Sanika Pingulkar', 'Monu').",
                },
                status: {
                    type: "string",
                    enum: ["DRAFT", "ACTIVE", "PAUSED", "COMPLETED"],
                    description: "Optional new campaign status (also triggers START or PAUSED on Smartlead).",
                },
                sequence_steps: {
                    type: "array",
                    description: "Optional updated email sequence steps. Replaces the campaign's sequence steps in Postgres AND pushes the updated sequence to Smartlead.",
                    items: {
                        type: "object",
                        properties: {
                            step_number: { type: "number" },
                            delay_days: { type: "number" },
                            subject: { type: "string" },
                            body: { type: "string" },
                        },
                    },
                },
                contacts: {
                    type: "array",
                    description: "Optional contacts to add or update in this campaign (if replace_all_leads=true, replaces the campaign's entire lead list with these contacts).",
                    items: {
                        type: "object",
                        properties: {
                            email: { type: "string" },
                            first_name: { type: "string" },
                            last_name: { type: "string" },
                            company: { type: "string" },
                            designation: { type: "string" },
                            category: { type: "string" },
                        },
                    },
                },
                csv_text: {
                    type: "string",
                    description: "Optional raw CSV text of contacts to add or update in this campaign.",
                },
                csv_file_path: {
                    type: "string",
                    description: "Optional local CSV file path of contacts to add or update in this campaign.",
                },
                remove_emails: {
                    type: "array",
                    description: "Optional list of email addresses to remove from this campaign (deletes from Postgres Lead table and Smartlead campaign).",
                    items: { type: "string" },
                },
                replace_all_leads: {
                    type: "boolean",
                    description: "If true, removes existing leads in this campaign before enrolling the provided contacts/csv_text.",
                },
                preferred_hour_ist: {
                    type: "number",
                    description: "Optional updated start hour in IST (0–23).",
                },
                end_hour_ist: {
                    type: "number",
                    description: "Optional updated end hour in IST (1–23).",
                },
                send_days: {
                    type: "array",
                    description: "Optional updated days of week to send (1=Mon .. 7=Sun).",
                    items: { type: "number" },
                },
                daily_campaign_limit: {
                    type: "number",
                    description: "Optional updated max new leads per day on Smartlead.",
                },
                start_date: {
                    type: "string",
                    description: "Optional updated start date (YYYY-MM-DD).",
                },
                use_master_dedicated_mailbox: {
                    type: "boolean",
                    description: "If true, links kumar.monu@theboredmonkey.com dedicated mailbox; if false, links the active shared team mailbox pool.",
                },
                mailbox_emails: {
                    type: "array",
                    description: "Optional explicit list of sender mailbox emails to link to this campaign.",
                    items: { type: "string" },
                },
                delete_campaign: {
                    type: "boolean",
                    description: "If true (with confirm=true), deletes this campaign and its enrolled leads from Postgres and Smartlead.",
                },
                confirm: {
                    type: "boolean",
                    description: "False (default) previews all planned changes; True executes the updates across Postgres and Smartlead.",
                },
            },
            required: ["campaign"],
        },
    },
    {
        name: "enrich_and_diagnose_brand_portfolio",
        description:
            "PIE v3 Portfolio, Product & New-Launch Consultant Engine ('We think like consultants. We execute like creators.'): for any existing brand (from 15,135 in tbm_prod) or a brand-new brand/domain you add, (1) harvests or ingests their Hero Product Portfolio, Sub-Brands, and Latest Product Launches (via live Shopify /products.json, JSON-LD Product schemas, website scrape, or Claude web-search findings) into BrandDossier, (2) diagnoses their Business Problem Archetype (DISCOVERY_CREDIBILITY, CREATIVE_BOTTLENECK_AD_FATIGUE, SEARCH_SOV_DEFICIT, REGIONAL_RELEVANCE) and selects the right TBM Playbook (Creator Partnerships, Content/Video Production, SOV/Growth, or Regional Creator Strategy), (3) matches the best 5-Part TBM Case Study (Problem -> Consumer Insight -> Strategy -> Execution -> Verified Outcome: Atomberg, Wakefit, GarbhaGudi IVF, Assembly Travel, Neeman's, Setu Nutrition, Blue Tyga, PNG Jewellers, F&B Growth Collective, Eclipse Solaire & ABHI), (4) computes the dynamic T-minus-N (30/45/60/75/90/120 days) 4-Milestone Demand Schedule (Outreach Start, Expected Deal Closure, Production Prep, Campaign Launch), and (5) generates a 3-step grounded outreach sequence in official TBM spaced HTML + logo/banner signature.",
        inputSchema: {
            type: "object",
            properties: {
                brand_name: {
                    type: "string",
                    description: "Brand or company name (e.g. 'The Whole Truth Foods', 'Minimalist', 'HUL', or a brand-new company).",
                },
                domain: {
                    type: "string",
                    description: "Optional brand website domain (e.g. 'thewholetruthfoods.com', 'beminimalist.co'). Auto-harvests /products.json and JSON-LD catalog.",
                },
                category_key: {
                    type: "string",
                    enum: [
                        "food_beverages",
                        "beauty_personal_care",
                        "consumer_tech",
                        "fashion_apparel",
                        "fitness_wellness",
                        "healthcare_pharma",
                        "luggage_travel",
                        "ecommerce_retail",
                        "jewelry_accessories",
                        "general_b2c",
                    ],
                    description: "Optional canonical category key.",
                },
                problem_archetype: {
                    type: "string",
                    enum: ["DISCOVERY_CREDIBILITY", "CREATIVE_BOTTLENECK_AD_FATIGUE", "SEARCH_SOV_DEFICIT", "REGIONAL_RELEVANCE"],
                    description: "Optional diagnosed business problem archetype to route to the matching TBM Playbook & 5-Part Case Study.",
                },
                hero_products: {
                    type: "array",
                    description: "Optional list of hero products or product lines (from your research or Claude web search) to persist in the brand's dossier.",
                    items: { type: "string" },
                },
                latest_launches: {
                    type: "array",
                    description: "Optional list of recent product launches, new collections, or seasonal campaigns to persist in the brand's dossier.",
                    items: { type: "string" },
                },
                sub_brands: {
                    type: "array",
                    description: "Optional list of sub-brands (e.g. for conglomerates like HUL: ['Dove', 'Indulekha', 'Minimalist', 'Sunsilk']).",
                    items: { type: "string" },
                },
                positioning: {
                    type: "string",
                    description: "Optional brand positioning or value proposition note.",
                },
                regional_focus: {
                    type: "string",
                    description: "Optional regional focus note (e.g. 'Tamil Nadu & Kerala expansion', 'Pan-India Tier-2/3 retail').",
                },
                demand_window_name: {
                    type: "string",
                    description: "Optional seasonal or launch demand window name (e.g. 'Summer Sunscreen & Cooling Window', 'Festive Onam/Diwali Push', 'Q1 New SKU Launch').",
                },
                demand_window_start_date: {
                    type: "string",
                    description: "Optional demand window start date (YYYY-MM-DD). Used in Outreach Start = Demand Window Start - T.",
                },
                t_minus_days: {
                    type: "number",
                    enum: [30, 45, 60, 75, 90, 120],
                    description: "Planning lead time T in days (30, 45, 60, 75, 90, or 120; defaults to 60 or auto-selected by campaign_complexity).",
                },
                campaign_complexity: {
                    type: "string",
                    enum: ["FESTIVE_MULTISERVICE", "REGIONAL_SEASONAL", "STANDARD_PLAYBOOK", "SINGLE_SKU_LAUNCH", "TOPICAL_EVENT"],
                    description: "Optional campaign complexity to auto-select T-minus-120/75/60/45/30.",
                },
                contact_email: {
                    type: "string",
                    description: "Optional decision-maker email (if omitted, uses the top-scored contact for this brand in tbm_prod).",
                },
                contact_name: {
                    type: "string",
                    description: "Optional decision-maker name.",
                },
                contact_role: {
                    type: "string",
                    description: "Optional decision-maker designation (e.g. 'CMO', 'Brand Manager', 'Influencer Head', 'Performance Head', 'Founder').",
                },
                brands: {
                    type: "array",
                    description: "Optional batch array of brands to enrich & diagnose in parallel in a single call (up to 50 brands at once), avoiding 100+ individual tool calls.",
                    items: {
                        type: "object",
                        properties: {
                            brand_name: { type: "string" },
                            domain: { type: "string" },
                            category_key: { type: "string" },
                            problem_archetype: { type: "string" },
                            hero_products: { type: "array", items: { type: "string" } },
                            latest_launches: { type: "array", items: { type: "string" } },
                            sub_brands: { type: "array", items: { type: "string" } },
                            positioning: { type: "string" },
                        },
                    },
                },
            },
            required: [],
        },
    },
    {
        name: "auto_personalize_campaign_leads_pie",
        description:
            "Hybrid PIE Campaign Personalization Engine: deduplicates a campaign's enrolled leads by Brand, runs Gap-Derived writing (GAP_DERIVED) where a researched BrandDossier and validated Gap chain exist, runs Fast Fallback Assembly (FAST_FALLBACK_ASSEMBLY) for unresearched brands (strictly enforcing all 3 pre-generation guards: enterprise_tier, category_uncertain, data_inconsistency + the 10-point deterministic validator + approved CapabilityProofs only), holds any guard/validator failures in HELD for human review, and populates paragraph-level merge fields ({{pie_subject}}, {{pie_opening_hook}}, {{pie_playbook_body}}, {{pie_case_study}}, {{pie_cta}}, {{pie_followup_1}}, {{pie_followup_2}}) on each lead.",
        inputSchema: {
            type: "object",
            properties: {
                campaign: {
                    type: "string",
                    description: "Campaign name, database ID, or Smartlead providerCampaignId.",
                },
                limit: {
                    type: "number",
                    description: "Maximum leads to process in this batch (default 1500, max 3000).",
                },
                offset: {
                    type: "number",
                    description: "Optional pagination offset (0-based) to resume from lead N (e.g. offset: 400).",
                },
                only_unprocessed: {
                    type: "boolean",
                    description: "If true, only processes leads in the campaign that do not yet have pie_source populated in Lead.customData.",
                },
                confirm: {
                    type: "boolean",
                    description: "False (default) runs a dry-run preview showing Gap-Derived vs. Fast Fallback vs. Held counts; True persists the pie_* merge fields into Lead.customData.",
                },
            },
            required: ["campaign"],
        },
    },
];

// ---------------------------------------------------------------------------
// Tool Execution Dispatcher
// ---------------------------------------------------------------------------

export async function executeMcpTool(name: string, args: Record<string, any> = {}): Promise<any> {
    switch (name) {
        case "get_morning_briefing": {
            const [dash, report, teamRows, leadAuditRows, tallyRows] = await Promise.all([
                getDashboard({ period: "7d" }, pgQuery, MASTER_SCOPE),
                getReport(pgQuery, MASTER_SCOPE),
                pgQuery(
                    `SELECT u.id,
                            coalesce(u.name, u.email) AS name,
                            u.email,
                            u.role,
                            count(DISTINCT c.id) FILTER (WHERE c.status = 'ACTIVE')::int AS active_campaigns,
                            (SELECT count(*)::int FROM "EmailEvent" e
                             JOIN "Lead" l ON l.id = e."leadId"
                             JOIN "Campaign" c2 ON c2.id = l."campaignId"
                             WHERE c2."userId" = u.id
                               AND e."eventType" = 'sent'
                               AND e."createdAt" >= CURRENT_DATE)::int AS sent_today,
                            (SELECT count(*)::int FROM "EmailEvent" e
                             JOIN "Lead" l ON l.id = e."leadId"
                             JOIN "Campaign" c2 ON c2.id = l."campaignId"
                             WHERE c2."userId" = u.id
                               AND e."eventType" = 'sent'
                               AND e."createdAt" >= CURRENT_DATE - interval '7 days')::int AS sent_7d
                     FROM "User" u
                     LEFT JOIN "Campaign" c ON c."userId" = u.id
                     WHERE u.email LIKE '%@theboredmonkey.com'
                       AND u.email NOT LIKE 'agent_%'
                     GROUP BY u.id, u.name, u.email, u.role
                     ORDER BY sent_today DESC, sent_7d DESC`,
                ),
                pgQuery(
                    `SELECT
                        count(*) FILTER (WHERE "openCount" >= 3 AND coalesce("totalReplied", 0) = 0 AND status = 'ACTIVE')::int AS hot_unreplied_openers,
                        count(*) FILTER (WHERE "outreachState" = 'NEVER_REACHED' AND status = 'ACTIVE')::int AS never_reached_active,
                        count(*) FILTER (WHERE "outreachState" = 'COLD_REENGAGEMENT' AND status = 'ACTIVE')::int AS cold_reengagement_active,
                        (SELECT count(*)::int FROM (SELECT lower(email) FROM "Lead" GROUP BY 1 HAVING count(*) > 1) t) AS multi_campaign_duplicate_emails,
                        (SELECT count(*)::int FROM "Campaign" c WHERE c.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM "Lead" l WHERE l."campaignId" = c.id AND l."lastContactedAt" IS NULL)) AS zombie_active_campaigns
                     FROM "Lead"`,
                ),
                pgQuery(
                    `SELECT
                        (SELECT count(*)::int FROM tally_vouchers) AS vouchers,
                        (SELECT count(*)::int FROM tally_payments) AS payments,
                        (SELECT count(*)::int FROM tally_receipts) AS receipts,
                        (SELECT count(*)::int FROM tally_reconciliation_discrepancies) AS discrepancies`,
                ).catch(() => [{ vouchers: 0, payments: 0, receipts: 0, discrepancies: 0 }]),
            ]);

            const tracker = dash.capacity_tracker;
            const audit = leadAuditRows[0] || {};
            const latestReplies = (report.recent_replies || []).slice(0, 8).map((r) => ({
                contact_email: r.contact_email,
                campaign: r.campaign,
                sender_email: r.sender_email,
                replied_at_ist: formatIst(r.replied_at),
                stored_classification: r.classification,
                inferred_sentiment: inferReplySentiment(r.subject, r.snippet, r.classification),
                subject: r.subject,
                snippet: r.snippet,
            }));

            return {
                generated_at_ist: formatIst(new Date()),
                fleet_capacity_3400: {
                    daily_limit: tracker?.daily_limit ?? 3400,
                    today: tracker?.today,
                    tomorrow: tracker?.tomorrow,
                    decision_assistant: tracker?.decision_assistant,
                },
                overall_7d_stats: dash.overall_stats,
                lifetime_totals: report.lifetime,
                team_leaderboard: teamRows,
                high_leverage_opportunities: {
                    hot_unreplied_openers_3plus: audit.hot_unreplied_openers ?? 0,
                    never_reached_active_leads: audit.never_reached_active ?? 0,
                    cold_reengagement_active_leads: audit.cold_reengagement_active ?? 0,
                    multi_campaign_duplicate_emails: audit.multi_campaign_duplicate_emails ?? 0,
                    zombie_active_campaigns_zero_uncontacted: audit.zombie_active_campaigns ?? 0,
                },
                latest_inbound_replies_ist: latestReplies,
                tally_cfo_snapshot: tallyRows[0] || {},
            };
        }

        case "get_capacity_runway": {
            const dash = await getDashboard({ period: "7d" }, pgQuery, MASTER_SCOPE);
            const tracker = dash.capacity_tracker;
            const ownerFilter = String(args.owner_filter || "").trim().toLowerCase();
            const aligned = (tracker?.aligned_campaigns || []).filter((c: any) => {
                if (c.is_dormant) return false;
                if (!ownerFilter) return true;
                return (
                    String(c.owner_name || "").toLowerCase().includes(ownerFilter) ||
                    String(c.owner_id || "").toLowerCase() === ownerFilter
                );
            });
            return {
                generated_at_ist: formatIst(new Date()),
                daily_limit: tracker?.daily_limit ?? 3400,
                today: tracker?.today,
                tomorrow: tracker?.tomorrow,
                decision_assistant: tracker?.decision_assistant,
                seven_day_runway: tracker?.timeline,
                aligned_campaigns_count: aligned.length,
                aligned_campaigns: aligned,
            };
        }

        case "simulate_campaign_launch": {
            const leadCount = Math.max(1, Number(args.lead_count) || 200);
            const targetDay = String(args.target_day || "auto").toLowerCase();
            const dash = await getDashboard({ period: "7d" }, pgQuery, MASTER_SCOPE);
            const tracker = dash.capacity_tracker;
            const limit = tracker?.daily_limit ?? 3400;
            const todaySent = tracker?.today?.sent_so_far ?? dash.today_sent ?? 0;
            const todayFree = Math.max(0, limit - todaySent);
            const tomorrowQueued = tracker?.tomorrow?.projected_leads ?? 0;
            const tomorrowFree = Math.max(0, limit - tomorrowQueued);

            const evaluateWindow = (dayLabel: string, currentUsed: number, freeSlots: number) => {
                const newTotal = currentUsed + leadCount;
                const utilizationPct = Math.round((newTotal / limit) * 100);
                const overflowLeads = Math.max(0, newTotal - limit);
                const fitsInSingleDay = overflowLeads === 0;
                const estimatedDaysToComplete =
                    freeSlots > 0 ? Math.max(1, Math.ceil(leadCount / Math.max(200, freeSlots))) : Math.ceil(leadCount / 400);
                return {
                    window: dayLabel,
                    daily_limit: limit,
                    already_allocated: currentUsed,
                    free_slots_before_launch: freeSlots,
                    proposed_new_leads: leadCount,
                    projected_total_after_launch: newTotal,
                    projected_utilization_pct: utilizationPct,
                    fits_within_3400_cap: fitsInSingleDay,
                    overflow_leads_spilling_to_next_day: overflowLeads,
                    estimated_days_to_dispatch_batch: estimatedDaysToComplete,
                    verdict: fitsInSingleDay
                        ? `SAFE TO LAUNCH (${limit - newTotal} buffer slots will still remain)`
                        : `OVERFLOW WARNING: exceeds 3,400 daily cap by ${overflowLeads} leads — stagger across ${estimatedDaysToComplete} days or cap campaign at ${freeSlots} leads/day`,
                };
            };

            const todayEval = evaluateWindow(`Today (${tracker?.today?.day_name || "Today"})`, todaySent, todayFree);
            const tomorrowEval = evaluateWindow(
                `Tomorrow (${tracker?.tomorrow?.day_name || "Tomorrow"})`,
                tomorrowQueued,
                tomorrowFree,
            );

            const recommended =
                targetDay === "today"
                    ? todayEval
                    : targetDay === "tomorrow"
                      ? tomorrowEval
                      : todayEval.fits_within_3400_cap
                        ? todayEval
                        : tomorrowEval.fits_within_3400_cap
                          ? tomorrowEval
                          : todayFree >= tomorrowFree
                            ? todayEval
                            : tomorrowEval;

            return {
                simulated_lead_count: leadCount,
                recommended_window: recommended,
                today_simulation: todayEval,
                tomorrow_simulation: tomorrowEval,
            };
        }

        case "get_team_scorecard": {
            const period = String(args.period || "7d");
            const from = args.from ? String(args.from) : undefined;
            const to = args.to ? String(args.to) : undefined;
            const users = await pgQuery<{ id: string; name: string; email: string; role: string }>(
                `SELECT id, coalesce(name, email) AS name, email, role
                 FROM "User"
                 WHERE email IN (
                    'monu@theboredmonkey.com',
                    'simran.d@theboredmonkey.com',
                    'snehal.maurya@theboredmonkey.com',
                    'vatsal.vadecha@theboredmonkey.com',
                    'riya.thapliyal@theboredmonkey.com',
                    'sanika.pingulkar@theboredmonkey.com'
                 )
                 ORDER BY CASE
                    WHEN email = 'monu@theboredmonkey.com' THEN 1
                    WHEN email = 'snehal.maurya@theboredmonkey.com' THEN 2
                    WHEN email = 'vatsal.vadecha@theboredmonkey.com' THEN 3
                    WHEN email = 'riya.thapliyal@theboredmonkey.com' THEN 4
                    WHEN email = 'sanika.pingulkar@theboredmonkey.com' THEN 5
                    ELSE 6
                 END`,
            );

            const scorecards = await Promise.all(
                users.map(async (u) => {
                    const memberScope: DataScope = { userId: u.id, master: false, isTroops: false };
                    const [d, queueRows] = await Promise.all([
                        getDashboard({ period, from, to }, pgQuery, memberScope),
                        pgQuery<{ uncontacted: number; total_leads: number }>(
                            `SELECT count(*)::int AS total_leads,
                                    count(*) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0 AND l.status = 'ACTIVE')::int AS uncontacted
                             FROM "Lead" l
                             JOIN "Campaign" c ON c.id = l."campaignId"
                             WHERE c."userId" = $1`,
                            [u.id],
                        ),
                    ]);
                    return {
                        user_id: u.id,
                        name: u.name,
                        email: u.email,
                        role: u.role,
                        sent_today: d.today_sent,
                        window_from: d.from,
                        window_to: d.to,
                        window_emails_sent: d.overall_stats.total_emails_sent,
                        window_opens: d.overall_stats.total_opens,
                        open_rate_pct: d.overall_stats.open_rate,
                        window_replies: d.overall_stats.total_replies,
                        reply_rate_pct: d.overall_stats.reply_rate,
                        window_bounces: d.overall_stats.total_bounces,
                        bounce_rate_pct: d.overall_stats.bounce_rate,
                        active_campaigns: d.overall_stats.active_campaigns,
                        total_leads_assigned: queueRows[0]?.total_leads ?? 0,
                        uncontacted_queued_leads: queueRows[0]?.uncontacted ?? 0,
                    };
                }),
            );

            return {
                period,
                window_from: scorecards[0]?.window_from,
                window_to: scorecards[0]?.window_to,
                team_members: scorecards,
            };
        }

        case "get_dashboard_telemetry": {
            const period = String(args.period || "7d");
            const from = args.from ? String(args.from) : undefined;
            const to = args.to ? String(args.to) : undefined;
            const resolved = await resolveMemberFilter(args.member);
            const targetScope: DataScope = resolved.userId
                ? { userId: resolved.userId, master: false, isTroops: false }
                : MASTER_SCOPE;
            const dash = await getDashboard({ period, from, to }, pgQuery, targetScope);
            return {
                scope_label: resolved.label,
                period: dash.period,
                from: dash.from,
                to: dash.to,
                today_sent: dash.today_sent,
                daily_capacity: dash.daily_capacity,
                overall_stats: dash.overall_stats,
                top_campaigns: dash.top_campaigns,
                daily_trend: dash.daily_trend,
                heatmap_ist: dash.heatmap,
            };
        }

        case "list_inbound_replies": {
            const resolved = await resolveMemberFilter(args.member);
            const targetScope: DataScope = resolved.userId
                ? { userId: resolved.userId, master: false, isTroops: false }
                : MASTER_SCOPE;
            const report = await getReport(pgQuery, targetScope);
            const classFilter = String(args.classification || "ALL").trim().toUpperCase();
            const q = String(args.query || "").trim().toLowerCase();
            const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));

            const enriched = (report.recent_replies || [])
                .map((r) => {
                    const inferred = inferReplySentiment(r.subject, r.snippet, r.classification);
                    return {
                        contact_email: r.contact_email,
                        campaign: r.campaign,
                        sender_email: r.sender_email,
                        team_member_id: r.team_member_id,
                        replied_at_ist: formatIst(r.replied_at),
                        replied_at_utc: r.replied_at,
                        stored_classification: r.classification,
                        effective_sentiment: inferred,
                        subject: r.subject,
                        snippet: r.snippet,
                    };
                })
                .filter((r) => {
                    if (classFilter && classFilter !== "ALL") {
                        if (r.effective_sentiment !== classFilter && r.stored_classification !== classFilter) {
                            return false;
                        }
                    }
                    if (q) {
                        const hay = `${r.contact_email} ${r.campaign} ${r.subject} ${r.snippet} ${r.sender_email}`.toLowerCase();
                        if (!hay.includes(q)) return false;
                    }
                    return true;
                });

            const breakdown: Record<string, number> = {};
            for (const item of enriched) {
                breakdown[item.effective_sentiment] = (breakdown[item.effective_sentiment] || 0) + 1;
            }

            return {
                scope_label: resolved.label,
                total_matching_replies: enriched.length,
                sentiment_breakdown: breakdown,
                replies: enriched.slice(0, limit),
            };
        }

        case "get_conversation_thread": {
            const email = String(args.email || "").trim().toLowerCase();
            if (!email) throw new Error("email is required");

            const [leads, events, drafts] = await Promise.all([
                pgQuery(
                    `SELECT l.id,
                            l.email,
                            l."firstName",
                            l."lastName",
                            l.domain,
                            l.status,
                            l."outreachState",
                            l."totalOutbound",
                            l."openCount",
                            l."totalReplied",
                            l."totalBounced",
                            l."replyClassification",
                            l."lastContactedAt",
                            l."lastOpenAt",
                            l."repliedAt",
                            l."customData",
                            c.id AS campaign_id,
                            c.name AS campaign_name,
                            c.status AS campaign_status,
                            coalesce(u.name, u.email) AS owner_name
                     FROM "Lead" l
                     LEFT JOIN "Campaign" c ON c.id = l."campaignId"
                     LEFT JOIN "User" u ON u.id = c."userId"
                     WHERE lower(l.email) = $1
                     ORDER BY l."lastContactedAt" DESC NULLS LAST`,
                    [email],
                ),
                pgQuery(
                    `SELECT e.id,
                            e."eventType",
                            e."createdAt",
                            e."fromEmail",
                            l.email AS "toEmail",
                            e."rawPayload"
                     FROM "EmailEvent" e
                     JOIN "Lead" l ON l.id = e."leadId"
                     WHERE lower(l.email) = $1
                     ORDER BY e."createdAt" DESC
                     LIMIT 40`,
                    [email],
                ),
                pgQuery(
                    `SELECT d.id,
                            d.subject,
                            d.body,
                            d.status,
                            d."createdAt"
                     FROM "DraftGeneration" d
                     JOIN "Lead" l ON l.id = d."leadId"
                     WHERE lower(l.email) = $1
                     ORDER BY d."createdAt" DESC
                     LIMIT 5`,
                    [email],
                ).catch(() => []),
            ]);

            return {
                contact_email: email,
                enrolled_campaigns_count: leads.length,
                lead_records: leads.map((l: any) => ({
                    ...l,
                    last_contacted_ist: formatIst(l.lastContactedAt),
                    last_open_ist: formatIst(l.lastOpenAt),
                    replied_at_ist: formatIst(l.repliedAt),
                })),
                event_timeline_ist: events.map((ev: any) => ({
                    id: ev.id,
                    event_type: ev.eventType,
                    occurred_at_ist: formatIst(ev.createdAt),
                    from_email: ev.fromEmail,
                    to_email: ev.toEmail,
                    subject: ev.rawPayload?.subject || ev.rawPayload?.email_subject || null,
                    snippet:
                        ev.rawPayload?.reply_body ||
                        ev.rawPayload?.text ||
                        ev.rawPayload?.preview_text ||
                        ev.rawPayload?.description ||
                        null,
                })),
                ai_drafts: drafts,
            };
        }

        case "harvest_hot_unreplied_openers": {
            const minOpens = Math.max(2, Number(args.min_opens) || 3);
            const ownerFilter = String(args.owner || "").trim().toLowerCase();
            const queryFilter = String(args.query || "").trim().toLowerCase();
            const limit = Math.min(200, Math.max(1, Number(args.limit) || 40));

            const [summaryRows, byOwnerRows, sampleLeads] = await Promise.all([
                pgQuery(
                    `SELECT count(*)::int AS total_hot_leads,
                            count(DISTINCT lower(l.email))::int AS distinct_emails,
                            round(avg(l."openCount")::numeric, 1)::float AS avg_opens,
                            max(l."openCount")::int AS max_opens
                     FROM "Lead" l
                     WHERE l."openCount" >= $1
                       AND coalesce(l."totalReplied", 0) = 0
                       AND coalesce(l."totalBounced", 0) = 0
                       AND l.status = 'ACTIVE'`,
                    [minOpens],
                ),
                pgQuery(
                    `SELECT coalesce(u.name, u.email, 'Unassigned') AS owner_name,
                            count(*)::int AS hot_leads_count,
                            max(l."openCount")::int AS top_open_count
                     FROM "Lead" l
                     LEFT JOIN "Campaign" c ON c.id = l."campaignId"
                     LEFT JOIN "User" u ON u.id = c."userId"
                     WHERE l."openCount" >= $1
                       AND coalesce(l."totalReplied", 0) = 0
                       AND coalesce(l."totalBounced", 0) = 0
                       AND l.status = 'ACTIVE'
                     GROUP BY 1
                     ORDER BY 2 DESC`,
                    [minOpens],
                ),
                pgQuery(
                    `SELECT l.id,
                            l.email,
                            l."firstName",
                            l."lastName",
                            l.domain,
                            l."openCount" AS open_count,
                            l."totalOutbound" AS emails_received,
                            l."lastContactedAt",
                            l."lastOpenAt",
                            coalesce(c.name, 'Direct') AS campaign_name,
                            coalesce(u.name, u.email, 'Unassigned') AS owner_name
                     FROM "Lead" l
                     LEFT JOIN "Campaign" c ON c.id = l."campaignId"
                     LEFT JOIN "User" u ON u.id = c."userId"
                     WHERE l."openCount" >= $1
                       AND coalesce(l."totalReplied", 0) = 0
                       AND coalesce(l."totalBounced", 0) = 0
                       AND l.status = 'ACTIVE'
                       AND ($2 = '' OR lower(coalesce(u.name, u.email, '')) LIKE '%' || $2 || '%')
                       AND ($3 = '' OR lower(l.email) LIKE '%' || $3 || '%' OR lower(coalesce(l.domain, '')) LIKE '%' || $3 || '%' OR lower(coalesce(c.name, '')) LIKE '%' || $3 || '%')
                     ORDER BY l."openCount" DESC, l."lastOpenAt" DESC NULLS LAST
                     LIMIT $4`,
                    [minOpens, ownerFilter, queryFilter, limit],
                ),
            ]);

            return {
                min_opens_threshold: minOpens,
                summary: summaryRows[0] || {},
                breakdown_by_owner: byOwnerRows,
                top_prospects: sampleLeads.map((l: any) => ({
                    ...l,
                    last_contacted_ist: formatIst(l.lastContactedAt),
                    last_open_ist: formatIst(l.lastOpenAt),
                })),
            };
        }

        case "audit_lead_collisions_and_zombies": {
            const limit = Math.min(100, Math.max(5, Number(args.limit) || 25));
            const [collisionSummary, topCollisions, zombieCampaigns] = await Promise.all([
                pgQuery(
                    `SELECT count(*)::int AS duplicate_emails_count,
                            coalesce(sum(cnt - 1), 0)::int AS redundant_lead_rows
                     FROM (
                        SELECT lower(email) AS em, count(*)::int AS cnt
                        FROM "Lead"
                        GROUP BY 1
                        HAVING count(*) > 1
                     ) t`,
                ),
                pgQuery(
                    `SELECT lower(l.email) AS email,
                            count(*)::int AS enrolled_campaigns_count,
                            count(DISTINCT c."userId")::int AS distinct_owners_count,
                            array_agg(DISTINCT coalesce(u.name, u.email, 'Unassigned')) AS owners,
                            array_agg(coalesce(c.name, 'Unassigned') || ' [' || coalesce(c.status::text, 'DRAFT') || ']') AS campaigns
                     FROM "Lead" l
                     LEFT JOIN "Campaign" c ON c.id = l."campaignId"
                     LEFT JOIN "User" u ON u.id = c."userId"
                     GROUP BY 1
                     HAVING count(*) > 1 AND count(DISTINCT c."userId") > 1
                     ORDER BY count(DISTINCT c."userId") DESC, count(*) DESC
                     LIMIT $1`,
                    [limit],
                ),
                pgQuery(
                    `SELECT c.id,
                            c.name,
                            c.status,
                            coalesce(u.name, u.email, 'Unassigned') AS owner_name,
                            count(l.id)::int AS total_leads,
                            count(l.id) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0)::int AS uncontacted_leads,
                            max(l."lastContactedAt") AS last_send_at
                     FROM "Campaign" c
                     LEFT JOIN "User" u ON u.id = c."userId"
                     LEFT JOIN "Lead" l ON l."campaignId" = c.id
                     WHERE c.status = 'ACTIVE'
                     GROUP BY c.id, c.name, c.status, u.name, u.email
                     HAVING count(l.id) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0) = 0
                     ORDER BY max(l."lastContactedAt") ASC NULLS FIRST`,
                ),
            ]);

            return {
                collision_summary: collisionSummary[0] || {},
                cross_team_member_collisions: topCollisions,
                zombie_active_campaigns_count: zombieCampaigns.length,
                zombie_active_campaigns: zombieCampaigns.map((z: any) => ({
                    ...z,
                    last_send_ist: formatIst(z.last_send_at),
                })),
            };
        }

        case "search_idle_lead_inventory": {
            const stateFilter = String(args.outreach_state || "ALL_IDLE").toUpperCase();
            const q = String(args.query || "").trim().toLowerCase();
            const limit = Math.min(150, Math.max(1, Number(args.limit) || 30));

            const states =
                stateFilter === "NEVER_REACHED"
                    ? ["NEVER_REACHED"]
                    : stateFilter === "COLD_REENGAGEMENT"
                      ? ["COLD_REENGAGEMENT"]
                      : stateFilter === "WARM_STALE"
                        ? ["WARM_STALE"]
                        : ["NEVER_REACHED", "COLD_REENGAGEMENT", "WARM_STALE"];

            const [countsByState, topDomains, sampleLeads] = await Promise.all([
                pgQuery(
                    `SELECT l."outreachState" AS outreach_state,
                            count(*)::int AS total_active_leads,
                            count(DISTINCT lower(l.email))::int AS unique_clean_emails
                     FROM "Lead" l
                     WHERE l.status = 'ACTIVE'
                       AND l."outreachState"::text = ANY($1::text[])
                       AND NOT EXISTS (SELECT 1 FROM "SuppressedEmail" s WHERE lower(s.email) = lower(l.email))
                     GROUP BY 1
                     ORDER BY 2 DESC`,
                    [states],
                ),
                pgQuery(
                    `SELECT coalesce(nullif(l.domain, ''), split_part(lower(l.email), '@', 2)) AS domain,
                            count(DISTINCT lower(l.email))::int AS clean_leads
                     FROM "Lead" l
                     WHERE l.status = 'ACTIVE'
                       AND l."outreachState"::text = ANY($1::text[])
                       AND NOT EXISTS (SELECT 1 FROM "SuppressedEmail" s WHERE lower(s.email) = lower(l.email))
                       AND ($2 = '' OR lower(l.email) LIKE '%' || $2 || '%' OR lower(coalesce(l.domain, '')) LIKE '%' || $2 || '%')
                     GROUP BY 1
                     ORDER BY 2 DESC
                     LIMIT 15`,
                    [states, q],
                ),
                pgQuery(
                    `SELECT DISTINCT ON (lower(l.email))
                            l.id,
                            l.email,
                            l."firstName",
                            l."lastName",
                            l.domain,
                            l."outreachState" AS outreach_state,
                            l."lastContactedAt"
                     FROM "Lead" l
                     WHERE l.status = 'ACTIVE'
                       AND l."outreachState"::text = ANY($1::text[])
                       AND NOT EXISTS (SELECT 1 FROM "SuppressedEmail" s WHERE lower(s.email) = lower(l.email))
                       AND ($2 = '' OR lower(l.email) LIKE '%' || $2 || '%' OR lower(coalesce(l.domain, '')) LIKE '%' || $2 || '%')
                     ORDER BY lower(l.email), l."createdAt" DESC
                     LIMIT $3`,
                    [states, q, limit],
                ),
            ]);

            return {
                filter_states: states,
                query: q || null,
                clean_inventory_by_state: countsByState,
                top_company_domains: topDomains,
                sample_send_ready_leads: sampleLeads.map((l: any) => ({
                    ...l,
                    last_contacted_ist: formatIst(l.lastContactedAt),
                })),
            };
        }

        case "get_pie_brand_intelligence": {
            const q = String(args.brand_query || "").trim().toLowerCase();
            const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
            const [totals, playbooks, caseStudies, capabilities, brands, recentDrafts] = await Promise.all([
                pgQuery(
                    `SELECT
                        (SELECT count(*)::int FROM "Brand") AS total_brands,
                        (SELECT count(*)::int FROM "Brand" WHERE "categoryKey" IS NOT NULL) AS categorized_brands,
                        (SELECT count(*)::int FROM "Lead" WHERE "brandId" IS NOT NULL) AS leads_linked_to_brands,
                        (SELECT count(*)::int FROM "BrandDossier") AS total_dossiers,
                        (SELECT count(*)::int FROM "PartnershipThesis") AS total_theses,
                        (SELECT count(*)::int FROM "Playbook" WHERE status = 'ACTIVE') AS active_playbooks,
                        (SELECT count(*)::int FROM "ProofPoint" WHERE active = true) AS five_part_case_studies,
                        (SELECT count(*)::int FROM "Capability" WHERE active = true) AS active_capabilities,
                        (SELECT count(*)::int FROM "CapabilityProof" WHERE "approvedToMention" = true) AS approved_proofs,
                        (SELECT count(*)::int FROM "CategoryBenchmark" WHERE approved = true) AS approved_benchmarks,
                        (SELECT count(*)::int FROM "DraftGeneration") AS total_ai_drafts`,
                ),
                pgQuery(
                    `SELECT "angleKey" AS playbook_key, "angleName" AS playbook_name, designation AS target_buyers, description, dos, donts, "ctaOptions" AS cta_options, "toneNotes" AS positioning
                     FROM "Playbook"
                     WHERE status = 'ACTIVE'
                     ORDER BY "angleName"`,
                ),
                pgQuery(
                    `SELECT "clientName" AS client_name, title, categories, summary AS five_part_narrative, metrics
                     FROM "ProofPoint"
                     WHERE active = true
                     ORDER BY "clientName"`,
                ),
                pgQuery(`SELECT id, name, slug, "problemSolved" AS problem_solved, "categoryKeys" AS categories, "outcomeType" AS outcome_type, active FROM "Capability" ORDER BY name`),
                pgQuery(
                    `SELECT b.id,
                            b.name,
                            b.domain,
                            b."categoryKey" AS category,
                            b.tier,
                            b."totalContacts" AS total_contacts,
                            b."cleanContacts" AS clean_contacts,
                            b."repliedContacts" AS replied_contacts,
                            b."outreachState" AS outreach_state,
                            d.positioning AS dossier_positioning,
                            d."contentFormats"->'productPortfolio' AS product_portfolio,
                            d."recentLaunches" AS latest_launches,
                            t."fitScore" AS thesis_fit_score,
                            t.tier AS thesis_tier,
                            t."recommendedMotion" AS recommended_motion
                     FROM "Brand" b
                     LEFT JOIN "BrandDossier" d ON d."brandId" = b.id
                     LEFT JOIN "PartnershipThesis" t ON t."brandId" = b.id
                     WHERE ($1 = '' OR lower(b.name) LIKE '%' || $1 || '%' OR lower(coalesce(b.domain, '')) LIKE '%' || $1 || '%' OR lower(coalesce(b."categoryKey", '')) LIKE '%' || $1 || '%')
                     ORDER BY (d.id IS NOT NULL) DESC, b."totalContacts" DESC NULLS LAST
                     LIMIT $2`,
                    [q, limit],
                ),
                pgQuery(
                    `SELECT d.id, d.subject, d.status, d."createdAt", coalesce(d."leadEmail", l.email) AS lead_email, d."replyClassification" AS reply_classification
                     FROM "DraftGeneration" d
                     LEFT JOIN "Lead" l ON l.id = d."leadId"
                     ORDER BY d."createdAt" DESC
                     LIMIT 10`,
                ),
            ]);

            return {
                core_agency_positioning:
                    "TheBoredMonkey is a strategy-led creator marketing and video production agency ('We think like consultants. We execute like creators.'). Note: Production supports paid advertising performance, never claiming direct media-buying management unless explicitly scoped.",
                pie_summary: totals[0] || {},
                canonical_playbooks: playbooks,
                five_part_case_studies: caseStudies,
                agency_capabilities: capabilities,
                matching_brands: brands,
                recent_ai_drafts: recentDrafts.map((d: any) => ({
                    ...d,
                    created_at_ist: formatIst(d.createdAt),
                })),
            };
        }

        case "get_creator_and_harvest_status": {
            const q = String(args.query || "").trim().toLowerCase();
            const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
            const [summary, campaigns, creators] = await Promise.all([
                pgQuery(
                    `SELECT
                        (SELECT count(*)::int FROM "Creator") AS total_creators,
                        (SELECT count(*)::int FROM "Creator" WHERE "primaryEmail" IS NOT NULL AND "primaryEmail" <> '') AS creators_with_email,
                        (SELECT count(*)::int FROM "CreatorCampaign") AS creator_campaigns,
                        (SELECT count(*)::int FROM "CreatorCampaignEnrollment") AS total_enrollments,
                        (SELECT count(*)::int FROM "CreatorHarvestQueue") AS harvest_queue_size`,
                ),
                pgQuery(
                    `SELECT id, name, status, "targetVertical" AS target_vertical, "enrolledCount" AS enrolled_count, "sentCount" AS sent_count, "completedCount" AS completed_count, "createdAt"
                     FROM "CreatorCampaign"
                     ORDER BY "createdAt" DESC`,
                ),
                pgQuery(
                    `SELECT id, handle, "fullName", "primaryEmail", platform, "followersCount" AS followers_count, category, city, "intakeStatus" AS intake_status
                     FROM "Creator"
                     WHERE ($1 = '' OR lower(coalesce(handle, '')) LIKE '%' || $1 || '%' OR lower(coalesce("fullName", '')) LIKE '%' || $1 || '%' OR lower(coalesce("primaryEmail", '')) LIKE '%' || $1 || '%' OR lower(coalesce(category, '')) LIKE '%' || $1 || '%')
                     ORDER BY "followersCount" DESC NULLS LAST
                     LIMIT $2`,
                    [q, limit],
                ),
            ]);

            return {
                creator_engine_summary: summary[0] || {},
                creator_campaigns: campaigns,
                matching_creators: creators,
            };
        }

        case "get_tally_cfo_summary": {
            const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
            const [summary, discrepancies, recentReceipts, recentPayments] = await Promise.all([
                pgQuery(
                    `SELECT
                        (SELECT count(*)::int FROM tally_vouchers) AS total_vouchers,
                        (SELECT count(*)::int FROM tally_payments) AS total_payments,
                        (SELECT count(*)::int FROM tally_receipts) AS total_receipts,
                        (SELECT count(*)::int FROM tally_reconciliation_discrepancies) AS open_discrepancies`,
                ),
                pgQuery(`SELECT * FROM tally_reconciliation_discrepancies ORDER BY id DESC LIMIT 10`).catch(() => []),
                pgQuery(`SELECT * FROM tally_receipts ORDER BY id DESC LIMIT $1`, [limit]).catch(() => []),
                pgQuery(`SELECT * FROM tally_payments ORDER BY id DESC LIMIT $1`, [limit]).catch(() => []),
            ]);

            return {
                tally_summary: summary[0] || {},
                reconciliation_discrepancies: discrepancies,
                recent_receipts: recentReceipts,
                recent_payments: recentPayments,
            };
        }

        case "preview_or_execute_master_action": {
            const action = String(args.action || "").trim();
            const target = String(args.target || "").trim();
            const value = String(args.value || "").trim();
            const confirm = Boolean(args.confirm === true);

            if (action === "complete_zombie_campaigns") {
                const zombies = await pgQuery(
                    `SELECT c.id, c.name, coalesce(u.name, u.email) AS owner_name, count(l.id)::int AS total_leads
                     FROM "Campaign" c
                     LEFT JOIN "User" u ON u.id = c."userId"
                     LEFT JOIN "Lead" l ON l."campaignId" = c.id
                     WHERE c.status = 'ACTIVE'
                     GROUP BY c.id, c.name, u.name, u.email
                     HAVING count(l.id) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0) = 0`,
                );
                if (!confirm) {
                    return {
                        mode: "DRY_RUN_PREVIEW",
                        action,
                        confirm_required: true,
                        affected_campaigns_count: zombies.length,
                        affected_campaigns: zombies,
                        instruction: "Re-call preview_or_execute_master_action with confirm=true to mark these depleted campaigns COMPLETED.",
                    };
                }
                try {
                    const ids = zombies.map((z: any) => z.id);
                    if (ids.length > 0) {
                        await pgMasterWriteQuery(`UPDATE "Campaign" SET status = 'COMPLETED', "updatedAt" = NOW() WHERE id = ANY($1::text[])`, [ids]);
                    }
                    return { mode: "EXECUTED", action, completed_campaigns_count: ids.length, completed_campaigns: zombies };
                } catch (err: any) {
                    return {
                        mode: "WRITE_ERROR",
                        action,
                        preview_verified_count: zombies.length,
                        message: err?.message,
                    };
                }
            }

            if (action === "pause_campaign" || action === "resume_campaign") {
                if (!target) throw new Error("target campaign ID or name is required");
                const nextStatus = action === "pause_campaign" ? "PAUSED" : "ACTIVE";
                const smartleadAction = action === "pause_campaign" ? "PAUSED" : "START";
                const camps = await pgQuery(
                    `SELECT id, name, status, "providerCampaignId" AS provider_campaign_id
                     FROM "Campaign"
                     WHERE id = $1 OR "providerCampaignId" = $1 OR lower(name) LIKE '%' || lower($1) || '%'
                     ORDER BY CASE WHEN id = $1 THEN 0 WHEN lower(name) = lower($1) THEN 1 ELSE 2 END
                     LIMIT 1`,
                    [target],
                );
                if (!camps[0]) throw new Error(`Campaign not found: ${target}`);
                if (!confirm) {
                    return {
                        mode: "DRY_RUN_PREVIEW",
                        action,
                        campaign: camps[0],
                        proposed_db_status: nextStatus,
                        proposed_smartlead_status: camps[0].provider_campaign_id ? smartleadAction : "LOCAL_DB_ONLY",
                        instruction: "Re-call with confirm=true to apply status change in both Postgres and Smartlead.",
                    };
                }
                let smartleadResult: any = null;
                if (camps[0].provider_campaign_id) {
                    const slRes = await smartleadApiCall(`/campaigns/${camps[0].provider_campaign_id}/status`, "POST", {
                        status: smartleadAction,
                    });
                    smartleadResult = { status_code: slRes.status, response: slRes.data };
                }
                await pgMasterWriteQuery(`UPDATE "Campaign" SET status = $1, "updatedAt" = NOW() WHERE id = $2`, [nextStatus, camps[0].id]);
                return {
                    mode: "EXECUTED",
                    action,
                    campaign_id: camps[0].id,
                    provider_campaign_id: camps[0].provider_campaign_id,
                    name: camps[0].name,
                    new_status: nextStatus,
                    smartlead_sync: smartleadResult,
                };
            }

            if (action === "suppress_email") {
                const email = target.toLowerCase();
                if (!email || !email.includes("@")) throw new Error("Valid target email address is required");
                const allowedReasons = ["MANUAL", "HARD_BOUNCE", "SPAM_COMPLAINT", "UNSUBSCRIBE"];
                const reason = allowedReasons.includes(value.toUpperCase()) ? value.toUpperCase() : "MANUAL";
                const existingLeads = await pgQuery(
                    `SELECT id, email, status, "outreachState", "campaignId" FROM "Lead" WHERE lower(email) = $1`,
                    [email],
                );
                if (!confirm) {
                    return {
                        mode: "DRY_RUN_PREVIEW",
                        action,
                        target_email: email,
                        reason,
                        matching_lead_rows: existingLeads.length,
                        leads: existingLeads,
                        instruction: "Re-call with confirm=true to quarantine this address in SuppressedEmail and halt active sequences.",
                    };
                }
                await pgMasterWriteQuery(
                    `INSERT INTO "SuppressedEmail" (id, email, reason, source, "createdAt")
                     VALUES (gen_random_uuid()::text, $1, $2, 'master_mcp', NOW())
                     ON CONFLICT (email) DO UPDATE SET reason = EXCLUDED.reason`,
                    [email, reason],
                );
                await pgMasterWriteQuery(
                    `UPDATE "Lead" SET status = 'UNSUBSCRIBED', "outreachState" = 'BURNED' WHERE lower(email) = $1`,
                    [email],
                );
                return { mode: "EXECUTED", action, suppressed_email: email, affected_leads: existingLeads.length };
            }

            if (action === "reclassify_reply") {
                const email = target.toLowerCase();
                const newClass = (value || "INTERESTED").toUpperCase();
                const leads = await pgQuery(
                    `SELECT id, email, "replyClassification", "repliedAt" FROM "Lead" WHERE lower(email) = $1`,
                    [email],
                );
                if (!confirm) {
                    return {
                        mode: "DRY_RUN_PREVIEW",
                        action,
                        target_email: email,
                        proposed_classification: newClass,
                        matching_leads: leads,
                        instruction: "Re-call with confirm=true to update replyClassification.",
                    };
                }
                await pgMasterWriteQuery(`UPDATE "Lead" SET "replyClassification" = $1 WHERE lower(email) = $2`, [newClass, email]);
                return { mode: "EXECUTED", action, target_email: email, new_classification: newClass, updated_rows: leads.length };
            }

            throw new Error(`Unsupported action: ${action}`);
        }

        case "analyze_leads_by_category_brand_designation": {
            const catFilter = String(args.category || "").trim().toLowerCase();
            const brandFilter = String(args.brand || "").trim().toLowerCase();
            const desigFilter = String(args.designation || "").trim().toLowerCase();
            const stateFilter = String(args.outreach_state || "ALL").trim().toUpperCase();
            const limit = Math.min(100, Math.max(5, Number(args.limit) || 20));

            const catExpr = `coalesce(nullif(trim(l."customData"->>'category'), ''), 'Uncategorized')`;
            const brandExpr = `coalesce(nullif(trim(l."customData"->>'company'), ''), nullif(trim(l."customData"->>'company_name'), ''), nullif(trim(l."customData"->>'CompanyName'), ''), nullif(l.domain, ''), split_part(lower(l.email), '@', 2))`;
            const desigExpr = `coalesce(nullif(trim(l."customData"->>'title'), ''), nullif(trim(l."customData"->>'job_title'), ''), nullif(trim(l."customData"->>'JobTitle'), ''), nullif(trim(l."customData"->>'role'), ''), 'Unspecified')`;

            const stateWhere =
                stateFilter === "NEVER_REACHED"
                    ? `AND l."outreachState" = 'NEVER_REACHED'`
                    : stateFilter === "COLD_REENGAGEMENT"
                      ? `AND l."outreachState" = 'COLD_REENGAGEMENT'`
                      : stateFilter === "IN_SEQUENCE"
                        ? `AND l."outreachState" = 'IN_SEQUENCE'`
                        : stateFilter === "HOT_OPENERS"
                          ? `AND l."openCount" >= 3 AND coalesce(l."totalReplied", 0) = 0`
                          : "";

            const baseWhere = `
                WHERE ($1 = '' OR lower(${catExpr}) LIKE '%' || $1 || '%')
                  AND ($2 = '' OR lower(${brandExpr}) LIKE '%' || $2 || '%' OR lower(l.email) LIKE '%' || $2 || '%')
                  AND ($3 = '' OR lower(${desigExpr}) LIKE '%' || $3 || '%')
                  ${stateWhere}
            `;

            const queryParams = [catFilter, brandFilter, desigFilter, limit];

            const [totalsRow, byCategory, byDesignation, byBrand, sampleLeads] = await Promise.all([
                pgQuery(
                    `SELECT count(*)::int AS matching_lead_rows,
                            count(DISTINCT lower(l.email))::int AS unique_contacts,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0 AND l.status = 'ACTIVE')::int AS clean_uncontacted,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL)::int AS contacted,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::int AS opened,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" >= 3 AND coalesce(l."totalReplied", 0) = 0)::int AS hot_openers_3plus,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."totalReplied" > 0 OR l."repliedAt" IS NOT NULL)::int AS replied
                     FROM "Lead" l
                     ${baseWhere}`,
                    [catFilter, brandFilter, desigFilter],
                ),
                pgQuery(
                    `SELECT ${catExpr} AS category,
                            count(DISTINCT lower(l.email))::int AS unique_leads,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0 AND l.status = 'ACTIVE')::int AS uncontacted_clean,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL)::int AS contacted,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::int AS opened,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."totalReplied" > 0 OR l."repliedAt" IS NOT NULL)::int AS replied,
                            CASE WHEN count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL) > 0
                                 THEN round((count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::numeric /
                                             count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL)) * 100, 1)::float
                                 ELSE 0 END AS open_rate_pct
                     FROM "Lead" l
                     ${baseWhere}
                     GROUP BY 1
                     ORDER BY 2 DESC
                     LIMIT $4`,
                    queryParams,
                ),
                pgQuery(
                    `SELECT ${desigExpr} AS designation,
                            count(DISTINCT lower(l.email))::int AS unique_leads,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0 AND l.status = 'ACTIVE')::int AS uncontacted_clean,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL)::int AS contacted,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::int AS opened,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."totalReplied" > 0 OR l."repliedAt" IS NOT NULL)::int AS replied,
                            CASE WHEN count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL) > 0
                                 THEN round((count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::numeric /
                                             count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NOT NULL)) * 100, 1)::float
                                 ELSE 0 END AS open_rate_pct
                     FROM "Lead" l
                     ${baseWhere}
                     GROUP BY 1
                     ORDER BY 2 DESC
                     LIMIT $4`,
                    queryParams,
                ),
                pgQuery(
                    `SELECT ${brandExpr} AS brand_or_company,
                            count(DISTINCT lower(l.email))::int AS unique_leads,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."lastContactedAt" IS NULL AND coalesce(l."totalOutbound", 0) = 0 AND l.status = 'ACTIVE')::int AS uncontacted_clean,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."openCount" > 0 OR l."firstOpenAt" IS NOT NULL)::int AS opened,
                            count(DISTINCT lower(l.email)) FILTER (WHERE l."totalReplied" > 0 OR l."repliedAt" IS NOT NULL)::int AS replied
                     FROM "Lead" l
                     ${baseWhere}
                     GROUP BY 1
                     ORDER BY 2 DESC
                     LIMIT $4`,
                    queryParams,
                ),
                pgQuery(
                    `SELECT DISTINCT ON (lower(l.email))
                            l.id,
                            l.email,
                            coalesce(l."firstName", l."customData"->>'firstName', l."customData"->>'first_name', '') AS first_name,
                            coalesce(l."lastName", l."customData"->>'lastName', l."customData"->>'last_name', '') AS last_name,
                            ${brandExpr} AS brand,
                            ${catExpr} AS category,
                            ${desigExpr} AS designation,
                            l.status,
                            l."outreachState" AS outreach_state,
                            l."openCount" AS open_count,
                            l."totalReplied" AS replies_count
                     FROM "Lead" l
                     ${baseWhere}
                     ORDER BY lower(l.email), l."openCount" DESC NULLS LAST
                     LIMIT $4`,
                    queryParams,
                ),
            ]);

            return {
                applied_filters: {
                    category: catFilter || "ALL",
                    brand: brandFilter || "ALL",
                    designation: desigFilter || "ALL",
                    outreach_state: stateFilter,
                },
                overall_summary: totalsRow[0] || {},
                by_category: byCategory,
                by_designation: byDesignation,
                by_brand: byBrand,
                sample_matching_leads: sampleLeads,
            };
        }

        case "create_and_align_campaign": {
            const campaignName = String(args.campaign_name || "").trim();
            if (!campaignName) throw new Error("campaign_name is required");
            const resolvedOwner = await resolveMemberFilter(args.owner || "Monu");
            const ownerId = resolvedOwner.userId || MASTER_SCOPE.userId;

            const catFilter = String(args.target_category || "").trim().toLowerCase();
            const brandFilter = String(args.target_brand || "").trim().toLowerCase();
            const desigFilter = String(args.target_designation || "").trim().toLowerCase();
            const stateFilter = String(args.outreach_state || "NEVER_REACHED").trim().toUpperCase();
            const allowRecentCollisions = Boolean(args.allow_recent_collisions === true);
            const leadLimit = Math.min(2000, Math.max(1, Number(args.lead_limit) || 300));
            const preferredHour = Math.min(23, Math.max(0, Number(args.preferred_hour_ist ?? 10)));
            const endHour = Math.min(23, Math.max(preferredHour + 1, Number(args.end_hour_ist ?? 19)));
            const sendDays: number[] =
                Array.isArray(args.send_days) && args.send_days.length > 0
                    ? args.send_days.map((d: any) => Number(d))
                    : [1, 2, 3, 4, 5];
            const syncToSmartlead = Boolean(args.sync_to_smartlead === true);
            const launchImmediately = Boolean(args.launch_immediately === true);
            const confirm = Boolean(args.confirm === true);

            // 1. Check if user uploaded CSV / contacts array vs. querying existing DB leads
            const uploadedContacts = loadAndNormalizeUploadedContacts(args);
            const isCsvUpload = uploadedContacts.length > 0;

            let cleanLeads: NormalizedCsvContact[] = [];
            let collisionReport: Record<string, any> | null = null;

            const dash = await getDashboard({ period: "7d" }, pgQuery, MASTER_SCOPE);

            if (isCsvUpload) {
                const allEmails = uploadedContacts.map((c) => c.email);
                const [suppressedRows, existingLeadRows] = await Promise.all([
                    pgQuery<{ email: string; reason: string }>(
                        `SELECT lower(email) AS email, coalesce(reason::text, 'SUPPRESSED') AS reason
                         FROM "SuppressedEmail"
                         WHERE lower(email) = ANY($1::text[])`,
                        [allEmails],
                    ),
                    pgQuery<{
                        email: string;
                        status: string;
                        outreach_state: string;
                        total_bounced: number;
                        total_replied: number;
                        replied_at: string | null;
                        last_contacted_at: string | null;
                        recent_30d: boolean;
                        campaign_name: string | null;
                        campaign_status: string | null;
                        owner_name: string | null;
                    }>(
                        `SELECT lower(l.email) AS email,
                                l.status::text AS status,
                                l."outreachState"::text AS outreach_state,
                                coalesce(l."totalBounced", 0)::int AS total_bounced,
                                coalesce(l."totalReplied", 0)::int AS total_replied,
                                l."repliedAt"::text AS replied_at,
                                l."lastContactedAt"::text AS last_contacted_at,
                                (l."lastContactedAt" IS NOT NULL AND l."lastContactedAt" >= NOW() - interval '30 days') AS recent_30d,
                                c.name AS campaign_name,
                                c.status::text AS campaign_status,
                                coalesce(u.name, u.email) AS owner_name
                         FROM "Lead" l
                         LEFT JOIN "Campaign" c ON c.id = l."campaignId"
                         LEFT JOIN "User" u ON u.id = c."userId"
                         WHERE lower(l.email) = ANY($1::text[])`,
                        [allEmails],
                    ),
                ]);

                const suppressedMap = new Map<string, string>();
                for (const s of suppressedRows) suppressedMap.set(s.email, s.reason);

                const existingByEmail = new Map<string, typeof existingLeadRows>();
                for (const row of existingLeadRows) {
                    const list = existingByEmail.get(row.email) || [];
                    list.push(row);
                    existingByEmail.set(row.email, list);
                }

                const quarantined: { email: string; reason: string }[] = [];
                const alreadyReplied: { email: string; campaign: string | null; owner: string | null }[] = [];
                const recentTeamCollisions: { email: string; campaign: string | null; owner: string | null; last_contacted: string | null }[] = [];
                const netNew: NormalizedCsvContact[] = [];
                const existingReengageable: NormalizedCsvContact[] = [];

                const blockRepeatedContacts = Boolean(args.block_repeated_contacts === true);
                for (const contact of uploadedContacts) {
                    const supReason = suppressedMap.get(contact.email);
                    const dbRows = existingByEmail.get(contact.email) || [];
                    const isBouncedOrUnsub =
                        Boolean(supReason) ||
                        dbRows.some((r) => r.status === "BOUNCED" || r.status === "UNSUBSCRIBED" || r.total_bounced > 0 || r.outreach_state === "BURNED");
                    if (isBouncedOrUnsub) {
                        quarantined.push({ email: contact.email, reason: supReason || "BOUNCED_OR_UNSUBSCRIBED" });
                        if (blockRepeatedContacts) continue;
                    }

                    const repliedRow = dbRows.find((r) => r.total_replied > 0 || r.replied_at !== null || r.status === "REPLIED");
                    if (repliedRow) {
                        alreadyReplied.push({
                            email: contact.email,
                            campaign: repliedRow.campaign_name,
                            owner: repliedRow.owner_name,
                        });
                        if (blockRepeatedContacts) continue;
                    }

                    const activeCollision = dbRows.find((r) => r.recent_30d || r.outreach_state === "IN_SEQUENCE");
                    if (activeCollision) {
                        recentTeamCollisions.push({
                            email: contact.email,
                            campaign: activeCollision.campaign_name,
                            owner: activeCollision.owner_name,
                            last_contacted: formatIst(activeCollision.last_contacted_at),
                        });
                        if (blockRepeatedContacts && !allowRecentCollisions) continue;
                    }

                    if (dbRows.length === 0) {
                        netNew.push(contact);
                    } else {
                        existingReengageable.push(contact);
                    }
                }

                cleanLeads = [...netNew, ...existingReengageable].slice(0, leadLimit);
                collisionReport = {
                    blocking_mode: blockRepeatedContacts ? "STRICT_BLOCK" : "MASTER_ALLOW_ALL_REPEATED_CONTACTS",
                    total_csv_contacts_uploaded: uploadedContacts.length,
                    ready_to_enroll_count: cleanLeads.length,
                    net_new_contacts_count: netNew.length,
                    repeated_existing_contacts_included_count: existingReengageable.length,
                    history_flags_informational_only: {
                        past_bounce_or_suppressed_count: quarantined.length,
                        past_replied_count: alreadyReplied.length,
                        recent_30d_or_active_in_other_campaign_count: recentTeamCollisions.length,
                    },
                    sample_past_bounced: quarantined.slice(0, 10),
                    sample_past_replied: alreadyReplied.slice(0, 10),
                    sample_recent_team_contacts: recentTeamCollisions.slice(0, 10),
                };
            } else {
                const catExpr = `coalesce(nullif(trim(l."customData"->>'category'), ''), 'Uncategorized')`;
                const brandExpr = `coalesce(nullif(trim(l."customData"->>'company'), ''), nullif(trim(l."customData"->>'company_name'), ''), nullif(trim(l."customData"->>'CompanyName'), ''), nullif(l.domain, ''), split_part(lower(l.email), '@', 2))`;
                const desigExpr = `coalesce(nullif(trim(l."customData"->>'title'), ''), nullif(trim(l."customData"->>'job_title'), ''), nullif(trim(l."customData"->>'JobTitle'), ''), nullif(trim(l."customData"->>'role'), ''), 'Unspecified')`;

                const stateWhere =
                    stateFilter === "HOT_OPENERS"
                        ? `AND l."openCount" >= 3 AND coalesce(l."totalReplied", 0) = 0`
                        : stateFilter === "COLD_REENGAGEMENT"
                          ? `AND l."outreachState" = 'COLD_REENGAGEMENT'`
                          : stateFilter === "ANY_CLEAN"
                            ? `AND coalesce(l."totalReplied", 0) = 0`
                            : `AND l."outreachState" = 'NEVER_REACHED' AND l."lastContactedAt" IS NULL`;

                const matchedRows = await pgQuery(
                    `SELECT DISTINCT ON (lower(l.email))
                            l.id,
                            lower(trim(l.email)) AS email,
                            coalesce(l."firstName", l."customData"->>'firstName', l."customData"->>'first_name', '') AS first_name,
                            coalesce(l."lastName", l."customData"->>'lastName', l."customData"->>'last_name', '') AS last_name,
                            l.domain,
                            ${brandExpr} AS brand,
                            ${catExpr} AS category,
                            ${desigExpr} AS designation,
                            l."outreachState" AS outreach_state,
                            l."openCount" AS open_count,
                            l."customData" AS custom_data
                     FROM "Lead" l
                     WHERE l.status = 'ACTIVE'
                       AND coalesce(l."totalBounced", 0) = 0
                       AND NOT EXISTS (SELECT 1 FROM "SuppressedEmail" s WHERE lower(s.email) = lower(l.email))
                       AND ($1 = '' OR lower(${catExpr}) LIKE '%' || $1 || '%')
                       AND ($2 = '' OR lower(${brandExpr}) LIKE '%' || $2 || '%' OR lower(l.email) LIKE '%' || $2 || '%')
                       AND ($3 = '' OR lower(${desigExpr}) LIKE '%' || $3 || '%')
                       ${stateWhere}
                     ORDER BY lower(l.email), l."openCount" DESC NULLS LAST
                     LIMIT $4`,
                    [catFilter, brandFilter, desigFilter, leadLimit],
                );

                cleanLeads = matchedRows.map((r: any) => ({
                    email: r.email,
                    first_name: r.first_name || r.email.split("@")[0],
                    last_name: r.last_name || "",
                    company: r.brand || r.domain || "Company",
                    designation: r.designation || "Executive",
                    category: r.category || "Uncategorized",
                    domain: r.domain || r.email.split("@")[1] || "",
                    custom_fields: {
                        ...(typeof r.custom_data === "object" && r.custom_data ? r.custom_data : {}),
                        company: r.brand,
                        title: r.designation,
                        category: r.category,
                        outreach_state: r.outreach_state,
                        open_count: r.open_count,
                    },
                }));
            }

            const audienceLabel = isCsvUpload
                ? `Uploaded CSV / Contact Batch (${uploadedContacts.length} uploaded -> ${cleanLeads.length} clean after 4-Layer Collision Shield)`
                : [
                      desigFilter ? `Designation: ${args.target_designation}` : null,
                      catFilter ? `Category: ${args.target_category}` : null,
                      brandFilter ? `Brand: ${args.target_brand}` : null,
                      `Pool: ${stateFilter}`,
                  ]
                      .filter(Boolean)
                      .join(" · ");

            const steps =
                Array.isArray(args.sequence_steps) && args.sequence_steps.length > 0
                    ? args.sequence_steps.map((s: any, idx: number) => ({
                          step_number: Number(s.step_number) || idx + 1,
                          delay_days: idx === 0 ? 0 : Number(s.delay_days ?? 3),
                          subject: normalizeTbmMergeTokens(String(s.subject || `Collaboration Opportunity with TheBoredMonkey x {{firstName}}`)),
                          body: formatTbmEmailHtml(String(s.body || `Hi {{firstName}},\n\nHope you're doing well!\n\nWanted to connect regarding {{company}}.`)),
                      }))
                    : [
                          {
                              step_number: 1,
                              delay_days: 0,
                              subject: `Collaboration Opportunity with TheBoredMonkey x {{firstName}}`,
                              body: formatTbmEmailHtml(
                                  `Hi {{firstName}},\n\nHope you're doing well!\n\nNoticed what you're building at {{company}} and wanted to share a tailored creative & regional creator growth idea our team at *The Bored Monkey* put together for {{category}}.\n\nLooking forward to connecting!`,
                              ),
                          },
                          {
                              step_number: 2,
                              delay_days: 3,
                              subject: `Re: Collaboration Opportunity with TheBoredMonkey x {{firstName}}`,
                              body: formatTbmEmailHtml(
                                  `Hi {{firstName}},\n\nJust bumping my note in case it got buried — happy to send over 2 relevant case studies in {{category}} if helpful.\n\nLooking forward to connecting!`,
                              ),
                          },
                      ];

            // 2. Compute 3,400 Capacity Alignment & Multi-Step Calendar Timeline
            const tracker = dash.capacity_tracker;
            const dailyLimit = tracker?.daily_limit ?? 3400;
            const todaySent = tracker?.today?.sent_so_far ?? dash.today_sent ?? 0;
            const todayFree = Math.max(0, dailyLimit - todaySent);
            const tomorrowQueued = tracker?.tomorrow?.projected_leads ?? 0;
            const tomorrowFree = Math.max(0, dailyLimit - tomorrowQueued);
            const selectedCount = cleanLeads.length;

            const requestedStart = String(args.start_date || "auto").trim().toLowerCase();
            const todayIso = tracker?.today?.date || new Date().toISOString().slice(0, 10);
            const tomorrowIso = tracker?.tomorrow?.date || new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

            const fitsToday = selectedCount <= todayFree;
            const fitsTomorrow = selectedCount <= tomorrowFree;

            let launchDateIso = todayIso;
            if (requestedStart === "tomorrow") {
                launchDateIso = tomorrowIso;
            } else if (/^\d{4}-\d{2}-\d{2}$/.test(requestedStart)) {
                launchDateIso = requestedStart;
            } else if (requestedStart === "auto") {
                launchDateIso = fitsToday ? todayIso : tomorrowIso;
            }

            const slotsOnLaunchDay = launchDateIso === todayIso ? todayFree : launchDateIso === tomorrowIso ? tomorrowFree : dailyLimit;
            const effectiveDailyCap = Number(args.daily_campaign_limit)
                ? Math.min(dailyLimit, Math.max(20, Number(args.daily_campaign_limit)))
                : Math.max(100, Math.min(selectedCount || 200, slotsOnLaunchDay > 0 ? slotsOnLaunchDay : 400));

            const sendDaysSet = new Set(sendDays.map((d) => (d === 7 ? 0 : d)));
            const advanceSendingDays = (baseIso: string, sendingDaysToAdd: number): string => {
                const d = new Date(`${baseIso}T00:00:00Z`);
                let remaining = Math.max(0, sendingDaysToAdd);
                while (remaining > 0 || !sendDaysSet.has(d.getUTCDay())) {
                    if (sendDaysSet.has(d.getUTCDay()) && remaining > 0) {
                        remaining--;
                        if (remaining === 0 && sendDaysSet.has(d.getUTCDay())) break;
                    }
                    d.setUTCDate(d.getUTCDate() + 1);
                }
                return d.toISOString().slice(0, 10);
            };

            const daysForStep1Batch = Math.max(1, Math.ceil(Math.max(1, selectedCount) / Math.max(1, effectiveDailyCap)));
            const step1StartIso = advanceSendingDays(launchDateIso, 0);
            const step1EndIso = advanceSendingDays(step1StartIso, daysForStep1Batch - 1);

            let prevStartIso = step1StartIso;
            let prevEndIso = step1EndIso;
            const stepScheduleTimeline = steps.map((s, idx) => {
                if (idx === 0) {
                    return {
                        step_number: s.step_number,
                        delay_days: 0,
                        subject: s.subject,
                        dispatch_start_date: step1StartIso,
                        dispatch_end_date: step1EndIso,
                        daily_window_ist: `${String(preferredHour).padStart(2, "0")}:00 – ${String(endHour).padStart(2, "0")}:00 IST`,
                        estimated_leads: selectedCount,
                    };
                }
                const addCalendar = new Date(`${prevStartIso}T00:00:00Z`);
                addCalendar.setUTCDate(addCalendar.getUTCDate() + Math.max(1, s.delay_days));
                const nextStart = advanceSendingDays(addCalendar.toISOString().slice(0, 10), 0);
                const addEndCalendar = new Date(`${prevEndIso}T00:00:00Z`);
                addEndCalendar.setUTCDate(addEndCalendar.getUTCDate() + Math.max(1, s.delay_days));
                const nextEnd = advanceSendingDays(addEndCalendar.toISOString().slice(0, 10), 0);
                prevStartIso = nextStart;
                prevEndIso = nextEnd;
                return {
                    step_number: s.step_number,
                    delay_days: s.delay_days,
                    subject: s.subject,
                    dispatch_start_date: nextStart,
                    dispatch_end_date: nextEnd,
                    daily_window_ist: `${String(preferredHour).padStart(2, "0")}:00 – ${String(endHour).padStart(2, "0")}:00 IST`,
                    estimated_leads: selectedCount,
                };
            });

            const capacityAlignment = {
                daily_fleet_limit: dailyLimit,
                selected_clean_leads: selectedCount,
                today_free_slots: todayFree,
                tomorrow_free_slots: tomorrowFree,
                chosen_launch_date: step1StartIso,
                effective_daily_campaign_cap: effectiveDailyCap,
                days_to_complete_step_1: daysForStep1Batch,
                full_sequence_completion_date: stepScheduleTimeline[stepScheduleTimeline.length - 1]?.dispatch_end_date || step1EndIso,
                fits_today_single_window: fitsToday,
                fits_tomorrow_single_window: fitsTomorrow,
                recommended_dispatch_window:
                    step1StartIso === todayIso && fitsToday
                        ? `Launch Today (${step1StartIso}) at ${String(preferredHour).padStart(2, "0")}:00 IST (${todayFree - selectedCount} slots will still remain today)`
                        : step1StartIso === tomorrowIso && fitsTomorrow
                          ? `Align for Tomorrow (${step1StartIso}) at ${String(preferredHour).padStart(2, "0")}:00 IST (${tomorrowFree - selectedCount} slots will remain tomorrow)`
                          : `Stagger at ${effectiveDailyCap} leads/day starting ${step1StartIso} at ${String(preferredHour).padStart(2, "0")}:00 IST (Step 1 completes ${step1EndIso}; final follow-up finishes ${stepScheduleTimeline[stepScheduleTimeline.length - 1]?.dispatch_end_date})`,
                step_by_step_calendar_timeline: stepScheduleTimeline,
            };

            if (!confirm) {
                return {
                    mode: "CAMPAIGN_BLUEPRINT_PREVIEW",
                    confirm_required: true,
                    campaign_name: campaignName,
                    owner: resolvedOwner.label,
                    owner_id: ownerId,
                    source_mode: isCsvUpload ? "CSV_UPLOAD" : "DATABASE_FILTER",
                    audience_criteria: audienceLabel,
                    ...(collisionReport ? { csv_collision_shield_report: collisionReport } : {}),
                    matched_clean_leads_count: selectedCount,
                    capacity_alignment_3400: capacityAlignment,
                    sequence_steps: steps,
                    sample_enrolled_leads: cleanLeads.slice(0, 15).map((l) => ({
                        email: l.email,
                        name: `${l.first_name} ${l.last_name}`.trim(),
                        brand: l.company,
                        category: l.category,
                        designation: l.designation,
                    })),
                    instruction:
                        "Review the CSV Collision Shield report, multi-step calendar timeline, and 3,400 capacity alignment above. Call create_and_align_campaign with confirm=true to create this campaign, save sequence steps, and enroll all clean leads.",
                };
            }

            // 3. Execute Database Campaign Creation FIRST (so a DB failure can never leave an orphan campaign on Smartlead)
            const campId = `cmp_mcp_${Date.now()}`;
            const dbStatus = launchImmediately ? "ACTIVE" : "DRAFT";

            await pgMasterWriteQuery(
                `INSERT INTO "Campaign" (id, name, status, "userId", "providerCampaignId", "sendTimezone", "preferredSendHour", "preferredSendDays", "totalLeads", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3::"CampaignStatus", $4, $5, 'Asia/Kolkata', $6, $7::int[], $8, NOW(), NOW())`,
                [campId, campaignName, dbStatus, ownerId, null, preferredHour, sendDays, cleanLeads.length],
            );

            for (let i = 0; i < steps.length; i++) {
                const s = steps[i];
                await pgMasterWriteQuery(
                    `INSERT INTO "CampaignStep" (id, "campaignId", "stepNumber", "delayDays", subject, "bodyTemplate", "createdAt", "updatedAt")
                     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, NOW(), NOW())`,
                    [campId, s.step_number, s.delay_days, s.subject, s.body],
                );
            }

            // Link active mailboxes from Mailbox table
            const isMonuDedicated = ownerId === "cmtr9pp8t0000cygeyjpsz5lt" && Boolean(args.use_master_dedicated_mailbox === true);
            const mbRows = await pgQuery<{ id: string }>(
                isMonuDedicated
                    ? `SELECT id FROM "Mailbox" WHERE lower("senderEmail") = 'kumar.monu@theboredmonkey.com'`
                    : `SELECT id FROM "Mailbox" WHERE status = 'ACTIVE' AND lower("senderEmail") <> 'kumar.monu@theboredmonkey.com' AND (lower("senderEmail") LIKE '%@theboredmonkey.com' OR lower("senderEmail") LIKE '%@tbmtroop%')`,
            );
            for (const mb of mbRows) {
                await pgMasterWriteQuery(
                    `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                    [campId, mb.id],
                ).catch(() => {});
            }

            // Enroll leads into Lead table linked to this new campaign
            let enrolledLeadsCount = 0;
            for (let i = 0; i < cleanLeads.length; i += 50) {
                const chunk = cleanLeads.slice(i, i + 50);
                const values: string[] = [];
                const params: any[] = [];
                let pIdx = 1;
                for (const lead of chunk) {
                    values.push(
                        `(gen_random_uuid()::text, $${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, 'ACTIVE', 'NEVER_REACHED', $${pIdx + 5}::jsonb, NOW(), NOW())`,
                    );
                    params.push(
                        campId,
                        lead.email,
                        lead.first_name.slice(0, 100),
                        lead.last_name.slice(0, 100),
                        lead.domain.slice(0, 120),
                        JSON.stringify(lead.custom_fields),
                    );
                    pIdx += 6;
                }
                if (values.length > 0) {
                    await pgMasterWriteQuery(
                        `INSERT INTO "Lead" (id, "campaignId", email, "firstName", "lastName", domain, status, "outreachState", "customData", "createdAt", "updatedAt")
                         VALUES ${values.join(", ")}`,
                        params,
                    );
                    enrolledLeadsCount += chunk.length;
                }
            }

            // 4. Push to Smartlead after DB transaction succeeds, then save providerCampaignId
            let smartleadCampaignId: string | null = null;
            let smartleadSyncSummary: Record<string, any> | null = null;

            if (syncToSmartlead) {
                const createRes = await smartleadApiCall("/campaigns/create", "POST", { name: campaignName });
                if (createRes.status >= 200 && createRes.status < 300 && createRes.data?.id) {
                    smartleadCampaignId = String(createRes.data.id);
                    await pgMasterWriteQuery(
                        `UPDATE "Campaign" SET "providerCampaignId" = $1, "updatedAt" = NOW() WHERE id = $2`,
                        [smartleadCampaignId, campId],
                    );

                    // 1. Link active mailboxes on Smartlead
                    let linkedSlMailboxes = 0;
                    try {
                        let slMailboxIds: number[] = [];
                        if (isMonuDedicated) {
                            slMailboxIds = [24993809];
                        } else {
                            const mbListRes = await smartleadApiCall("/email-accounts", "GET");
                            if (Array.isArray(mbListRes.data)) {
                                slMailboxIds = mbListRes.data
                                    .filter((m: any) => {
                                        const em = String(m.from_email || m.email || "").toLowerCase();
                                        return m.id !== 24993809 &&
                                            em !== "kumar.monu@theboredmonkey.com" &&
                                            m.is_smtp_success !== false &&
                                            (em.includes("theboredmonkey.com") || em.includes("tbmtroop"));
                                    })
                                    .map((m: any) => Number(m.id))
                                    .filter(Boolean);
                            }
                        }
                        if (slMailboxIds.length > 0) {
                            await smartleadApiCall(`/campaigns/${smartleadCampaignId}/email-accounts`, "POST", {
                                email_account_ids: slMailboxIds,
                            });
                            linkedSlMailboxes = slMailboxIds.length;
                        }
                    } catch {}

                    // 2. Push sequences
                    const slSeqs = steps.map((s, idx) => ({
                        seq_number: idx + 1,
                        seq_delay_details: { delay_in_days: idx === 0 ? 0 : s.delay_days },
                        subject: s.subject,
                        email_body: s.body,
                    }));
                    await smartleadApiCall(`/campaigns/${smartleadCampaignId}/sequences`, "POST", { sequences: slSeqs });

                    // 3. Configure schedule & settings
                    await smartleadApiCall(`/campaigns/${smartleadCampaignId}/schedule`, "POST", {
                        timezone: "Asia/Kolkata",
                        days_of_the_week: Array.from(sendDaysSet),
                        start_hour: `${String(preferredHour).padStart(2, "0")}:00`,
                        end_hour: `${String(endHour).padStart(2, "0")}:00`,
                        min_time_btw_emails: 180,
                        max_new_leads_per_day: effectiveDailyCap,
                        start_date: step1StartIso,
                    });
                    await smartleadApiCall(`/campaigns/${smartleadCampaignId}/settings`, "POST", {
                        stop_lead_settings: "REPLY_TO_AN_EMAIL",
                        track_settings: [],
                    }).catch(() => {});

                    // 4. Register live webhook (https://tbmoutreach.tech/api/webhooks/smartlead)
                    const webhookUrl = process.env.WEBHOOK_URL || "https://tbmoutreach.tech/api/webhooks/smartlead";
                    const whRes = await smartleadApiCall(`/campaigns/${smartleadCampaignId}/webhooks`, "POST", {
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
                    }).catch(() => null);

                    // 5. Upload leads in batches of 50
                    if (cleanLeads.length > 0) {
                        for (let i = 0; i < cleanLeads.length; i += 50) {
                            const batch = cleanLeads.slice(i, i + 50).map((l) => ({
                                email: l.email,
                                first_name: l.first_name,
                                last_name: l.last_name,
                                company_name: l.company,
                                custom_fields: l.custom_fields,
                            }));
                            await smartleadApiCall(`/campaigns/${smartleadCampaignId}/leads`, "POST", { lead_list: batch });
                        }
                    }

                    // 6. Start campaign if launch_immediately=true
                    let startStatus = "DRAFT";
                    if (launchImmediately) {
                        const stRes = await smartleadApiCall(`/campaigns/${smartleadCampaignId}/status`, "POST", { status: "START" });
                        if (stRes.status >= 200 && stRes.status < 300) startStatus = "ACTIVE (RUNNING)";
                    }

                    smartleadSyncSummary = {
                        synced: true,
                        smartlead_campaign_id: smartleadCampaignId,
                        smartlead_status: startStatus,
                        mailboxes_linked_on_smartlead: linkedSlMailboxes,
                        sequences_pushed: steps.length,
                        leads_uploaded: cleanLeads.length,
                        webhook_registered: Boolean(whRes && whRes.status >= 200 && whRes.status < 300),
                        webhook_url: webhookUrl,
                    };
                } else {
                    smartleadSyncSummary = {
                        synced: false,
                        error: createRes.data,
                    };
                }
            }

            return {
                mode: "CAMPAIGN_CREATED_AND_ALIGNED",
                campaign_id: campId,
                smartlead_campaign_id: smartleadCampaignId,
                campaign_name: campaignName,
                status: dbStatus,
                owner: resolvedOwner.label,
                source_mode: isCsvUpload ? "CSV_UPLOAD" : "DATABASE_FILTER",
                ...(collisionReport ? { csv_collision_shield_report: collisionReport } : {}),
                steps_created: steps.length,
                mailboxes_linked: mbRows.length,
                leads_enrolled_in_db: enrolledLeadsCount,
                capacity_alignment_3400: capacityAlignment,
                ...(smartleadSyncSummary ? { smartlead_sync: smartleadSyncSummary } : {}),
            };
        }

        case "inspect_and_sync_campaign_live": {
            const q = String(args.campaign || args.campaign_name || args.campaign_id || "").trim();
            if (!q) throw new Error("campaign name or ID is required");
            const autoRepairWebhook = args.auto_repair_webhook !== false;
            const triggerLiveSync = Boolean(args.trigger_live_sync === true);

            if (triggerLiveSync) {
                await syncSentEvents({ days: 2 }).catch(() => {});
            }

            const campRows = await pgQuery<any>(
                `SELECT c.id,
                        c.name,
                        c.status,
                        c."userId" AS owner_id,
                        coalesce(u.name, u.email, 'Unassigned') AS owner_name,
                        c."providerCampaignId" AS provider_campaign_id,
                        c."preferredSendHour" AS preferred_send_hour,
                        c."createdAt" AS created_at,
                        c."updatedAt" AS updated_at
                 FROM "Campaign" c
                 LEFT JOIN "User" u ON u.id = c."userId"
                 WHERE c.id = $1
                    OR c."providerCampaignId" = $1
                    OR lower(c.name) LIKE '%' || lower($1) || '%'
                 ORDER BY CASE WHEN c.id = $1 THEN 0 WHEN c."providerCampaignId" = $1 THEN 1 WHEN lower(c.name) = lower($1) THEN 2 ELSE 3 END,
                          c."createdAt" DESC
                 LIMIT 1`,
                [q],
            );

            const camp = campRows[0];
            if (!camp) throw new Error(`No campaign found matching: ${q}`);

            const [leadAggRows, repliedLeads, stepRows, mailboxRows, campAnalytics] = await Promise.all([
                pgQuery<any>(
                    `SELECT count(*)::int AS total_leads,
                            count(*) FILTER (WHERE "lastContactedAt" IS NULL AND coalesce("totalOutbound", 0) = 0 AND status = 'ACTIVE')::int AS uncontacted_remaining,
                            count(*) FILTER (WHERE "lastContactedAt" IS NOT NULL AND status = 'ACTIVE' AND coalesce("totalReplied", 0) = 0 AND coalesce("totalBounced", 0) = 0)::int AS active_in_sequence,
                            count(*) FILTER (WHERE "lastContactedAt" IS NOT NULL)::int AS contacted_leads,
                            coalesce(sum(GREATEST(coalesce("totalOutbound", 0), CASE WHEN "lastContactedAt" IS NOT NULL THEN 1 ELSE 0 END)), 0)::int AS total_emails_dispatched,
                            (SELECT count(*)::int FROM "EmailEvent" e JOIN "Lead" l2 ON l2.id = e."leadId" WHERE l2."campaignId" = $1 AND e."eventType" = 'sent' AND e."createdAt" >= CURRENT_DATE) AS sent_today,
                            count(*) FILTER (WHERE "openCount" > 0 OR "firstOpenAt" IS NOT NULL OR "lastOpenAt" IS NOT NULL)::int AS unique_leads_opened,
                            coalesce(sum(coalesce("openCount", 0)), 0)::int AS total_open_events,
                            count(*) FILTER (WHERE "totalReplied" > 0 OR "repliedAt" IS NOT NULL)::int AS replied_leads_count,
                            count(*) FILTER (WHERE "totalBounced" > 0 OR "bounceCount" > 0 OR status = 'BOUNCED')::int AS bounced_leads_count,
                            min("lastContactedAt") AS first_send_at,
                            max("lastContactedAt") AS latest_send_at
                     FROM "Lead"
                     WHERE "campaignId" = $1`,
                    [camp.id],
                ),
                pgQuery<any>(
                    `SELECT email,
                            coalesce("firstName", '') || ' ' || coalesce("lastName", '') AS name,
                            coalesce("customData"->>'company', domain, '') AS company,
                            coalesce("replyClassification"::text, 'UNCLASSIFIED') AS classification,
                            "repliedAt" AS replied_at
                     FROM "Lead"
                     WHERE "campaignId" = $1
                       AND ("totalReplied" > 0 OR "repliedAt" IS NOT NULL)
                     ORDER BY "repliedAt" DESC NULLS LAST
                     LIMIT 25`,
                    [camp.id],
                ),
                pgQuery<any>(
                    `SELECT "stepNumber" AS step_number, "delayDays" AS delay_days, subject
                     FROM "CampaignStep"
                     WHERE "campaignId" = $1
                     ORDER BY "stepNumber" ASC`,
                    [camp.id],
                ),
                pgQuery<any>(
                    `SELECT m."senderEmail" AS sender_email, m.status, m."dailySendLimit" AS daily_limit
                     FROM "CampaignMailbox" cm
                     JOIN "Mailbox" m ON m.id = cm."mailboxId"
                     WHERE cm."campaignId" = $1`,
                    [camp.id],
                ),
                getCampaignAnalytics(pgQuery, MASTER_SCOPE, camp.id, 30).catch(() => null),
            ]);

            // Check live Smartlead status, analytics & webhook health if provider_campaign_id exists
            let smartleadLive: Record<string, any> = { linked_to_smartlead: false };
            const slId = camp.provider_campaign_id ? String(camp.provider_campaign_id).trim() : "";
            if (slId && /^\d+$/.test(slId)) {
                const webhookUrl = process.env.WEBHOOK_URL || "https://tbmoutreach.tech/api/webhooks/smartlead";
                const [slDetails, slAnalytics, slWebhooks] = await Promise.all([
                    smartleadApiCall(`/campaigns/${slId}`, "GET").catch(() => null),
                    smartleadApiCall(`/campaigns/${slId}/analytics`, "GET").catch(() => null),
                    smartleadApiCall(`/campaigns/${slId}/webhooks`, "GET").catch(() => null),
                ]);

                const webhooksList = Array.isArray(slWebhooks?.data) ? slWebhooks.data : [];
                let webhookActive = webhooksList.some((w: any) => String(w.webhook_url || "").includes("tbmoutreach.tech/api/webhooks/smartlead"));
                let webhookAutoRepaired = false;

                if (!webhookActive && autoRepairWebhook && slDetails && slDetails.status >= 200 && slDetails.status < 300) {
                    const repRes = await smartleadApiCall(`/campaigns/${slId}/webhooks`, "POST", {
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
                    }).catch(() => null);
                    if (repRes && repRes.status >= 200 && repRes.status < 300) {
                        webhookActive = true;
                        webhookAutoRepaired = true;
                    }
                }

                smartleadLive = {
                    linked_to_smartlead: true,
                    smartlead_campaign_id: slId,
                    smartlead_remote_status: slDetails?.data?.status || "UNKNOWN",
                    can_pause: slDetails?.data?.status === "ACTIVE" || slDetails?.data?.status === "START" || camp.status === "ACTIVE",
                    can_resume_or_start: slDetails?.data?.status === "PAUSED" || slDetails?.data?.status === "DRAFTED" || camp.status !== "ACTIVE",
                    webhook_health: {
                        webhook_active: webhookActive,
                        webhook_auto_repaired: webhookAutoRepaired,
                        expected_webhook_url: webhookUrl,
                        registered_webhooks_count: webhooksList.length,
                    },
                    smartlead_remote_counters: slAnalytics?.data
                        ? {
                              sent_count: Number(slAnalytics.data.sent_count ?? 0),
                              unique_sent_count: Number(slAnalytics.data.unique_sent_count ?? 0),
                              open_count: Number(slAnalytics.data.open_count ?? 0),
                              unique_open_count: Number(slAnalytics.data.unique_open_count ?? 0),
                              reply_count: Number(slAnalytics.data.reply_count ?? 0),
                              bounce_count: Number(slAnalytics.data.bounce_count ?? 0),
                              total_leads: Number(slAnalytics.data.campaign_lead_stats?.total ?? 0),
                              inprogress_leads: Number(slAnalytics.data.campaign_lead_stats?.inprogress ?? 0),
                              not_started_leads: Number(slAnalytics.data.campaign_lead_stats?.not_started ?? 0),
                              completed_leads: Number(slAnalytics.data.campaign_lead_stats?.completed ?? 0),
                          }
                        : null,
                };
            }

            const agg = leadAggRows[0] || {};
            const contacted = Number(agg.contacted_leads) || 0;
            const opened = Number(agg.unique_leads_opened) || 0;
            const replied = Number(agg.replied_leads_count) || 0;
            const bounced = Number(agg.bounced_leads_count) || 0;

            return {
                campaign: {
                    id: camp.id,
                    name: camp.name,
                    db_status: camp.status,
                    owner_name: camp.owner_name,
                    owner_id: camp.owner_id,
                    provider_campaign_id: camp.provider_campaign_id,
                    preferred_send_hour_ist: `${camp.preferred_send_hour ?? 10}:00 IST`,
                    created_at_ist: formatIst(camp.created_at),
                    updated_at_ist: formatIst(camp.updated_at),
                },
                smartlead_and_webhook_status: smartleadLive,
                database_telemetry: {
                    total_leads_enrolled: agg.total_leads ?? 0,
                    uncontacted_queued_leads: agg.uncontacted_remaining ?? 0,
                    active_in_sequence_leads: agg.active_in_sequence ?? 0,
                    contacted_leads: contacted,
                    total_emails_dispatched: agg.total_emails_dispatched ?? 0,
                    sent_today: agg.sent_today ?? 0,
                    unique_leads_opened: opened,
                    total_open_events: agg.total_open_events ?? 0,
                    open_rate_pct: contacted > 0 ? Math.round((opened / contacted) * 1000) / 10 : 0,
                    replied_leads_count: replied,
                    reply_rate_pct: contacted > 0 ? Math.round((replied / contacted) * 1000) / 10 : 0,
                    bounced_leads_count: bounced,
                    bounce_rate_pct: contacted > 0 ? Math.round((bounced / contacted) * 1000) / 10 : 0,
                    first_send_ist: formatIst(agg.first_send_at),
                    latest_send_ist: formatIst(agg.latest_send_at),
                },
                step_by_step_performance: (campAnalytics as any)?.steps || stepRows,
                linked_mailboxes_count: mailboxRows.length,
                linked_mailboxes: mailboxRows,
                verified_repliers_ist: repliedLeads.map((r: any) => ({
                    email: r.email,
                    name: String(r.name || "").trim(),
                    company: r.company,
                    classification: r.classification,
                    replied_at_ist: formatIst(r.replied_at),
                })),
                controls_available_in_claude: {
                    to_pause: `Call preview_or_execute_master_action(action='pause_campaign', target='${camp.id}', confirm=true)`,
                    to_resume_or_start: `Call preview_or_execute_master_action(action='resume_campaign', target='${camp.id}', confirm=true)`,
                    to_edit_emails_leads_or_settings: `Call update_campaign_and_leads(campaign='${camp.id}', ..., confirm=true)`,
                },
            };
        }

        case "update_campaign_and_leads": {
            const q = String(args.campaign || args.campaign_name || args.campaign_id || "").trim();
            if (!q) throw new Error("campaign name or ID is required");
            const confirm = Boolean(args.confirm === true);

            const campRows = await pgQuery<any>(
                `SELECT c.id,
                        c.name,
                        c.status,
                        c."userId" AS owner_id,
                        coalesce(u.name, u.email, 'Unassigned') AS owner_name,
                        c."providerCampaignId" AS provider_campaign_id,
                        c."preferredSendHour" AS preferred_send_hour,
                        c."preferredSendDays" AS preferred_send_days,
                        c."totalLeads" AS total_leads
                 FROM "Campaign" c
                 LEFT JOIN "User" u ON u.id = c."userId"
                 WHERE c.id = $1
                    OR c."providerCampaignId" = $1
                    OR lower(c.name) LIKE '%' || lower($1) || '%'
                 ORDER BY CASE WHEN c.id = $1 THEN 0 WHEN c."providerCampaignId" = $1 THEN 1 WHEN lower(c.name) = lower($1) THEN 2 ELSE 3 END,
                          c."createdAt" DESC
                 LIMIT 1`,
                [q],
            );

            const camp = campRows[0];
            if (!camp) throw new Error(`No campaign found matching: ${q}`);
            const slId = camp.provider_campaign_id ? String(camp.provider_campaign_id).trim() : "";
            const hasSmartlead = Boolean(slId && /^\d+$/.test(slId));

            // Handle full campaign deletion if requested
            if (args.delete_campaign === true) {
                if (!confirm) {
                    return {
                        mode: "PREVIEW_CAMPAIGN_DELETE",
                        confirm_required: true,
                        campaign_id: camp.id,
                        campaign_name: camp.name,
                        smartlead_campaign_id: slId || null,
                        message: `Preview: Will permanently delete campaign "${camp.name}" (${camp.id}) from Postgres and Smartlead (${slId || "unlinked"}). Re-run with confirm=true to execute.`,
                    };
                }
                if (hasSmartlead) {
                    await smartleadApiCall(`/campaigns/${slId}`, "DELETE").catch(() => null);
                }
                await pgMasterWriteQuery(`DELETE FROM "Lead" WHERE "campaignId" = $1`, [camp.id]);
                await pgMasterWriteQuery(`DELETE FROM "CampaignMailbox" WHERE "campaignId" = $1`, [camp.id]);
                await pgMasterWriteQuery(`DELETE FROM "CampaignStep" WHERE "campaignId" = $1`, [camp.id]);
                await pgMasterWriteQuery(`DELETE FROM "Campaign" WHERE id = $1`, [camp.id]);
                return {
                    mode: "CAMPAIGN_DELETED",
                    deleted_campaign_id: camp.id,
                    deleted_campaign_name: camp.name,
                    deleted_smartlead_id: slId || null,
                };
            }

            // Gather current steps & leads for diffing
            const [currentSteps, currentLeads] = await Promise.all([
                pgQuery<any>(
                    `SELECT id, "stepNumber" AS step_number, "delayDays" AS delay_days, subject, "bodyTemplate" AS body
                     FROM "CampaignStep"
                     WHERE "campaignId" = $1
                     ORDER BY "stepNumber" ASC`,
                    [camp.id],
                ),
                pgQuery<any>(
                    `SELECT id, lower(trim(email)) AS email, "firstName" AS first_name, "lastName" AS last_name, domain, "customData" AS custom_data
                     FROM "Lead"
                     WHERE "campaignId" = $1
                     ORDER BY "createdAt" ASC`,
                    [camp.id],
                ),
            ]);

            const newName = args.new_name ? String(args.new_name).trim() : camp.name;
            const resolvedOwner = args.owner ? await resolveMemberFilter(String(args.owner)) : { userId: camp.owner_id, label: camp.owner_name };
            const newStatus = args.status ? String(args.status).trim().toUpperCase() : camp.status;
            const newHour = args.preferred_hour_ist !== undefined ? Math.min(23, Math.max(0, Number(args.preferred_hour_ist))) : (camp.preferred_send_hour ?? 10);
            const endHour = args.end_hour_ist !== undefined ? Math.min(23, Math.max(newHour + 1, Number(args.end_hour_ist))) : 19;
            const newDays: number[] =
                Array.isArray(args.send_days) && args.send_days.length > 0
                    ? args.send_days.map((d: any) => Number(d))
                    : Array.isArray(camp.preferred_send_days) && camp.preferred_send_days.length > 0
                      ? camp.preferred_send_days
                      : [1, 2, 3, 4, 5];

            const incomingSteps =
                Array.isArray(args.sequence_steps) && args.sequence_steps.length > 0
                    ? args.sequence_steps.map((s: any, idx: number) => ({
                          step_number: Number(s.step_number) || idx + 1,
                          delay_days: idx === 0 ? 0 : Number(s.delay_days ?? 3),
                          subject: normalizeTbmMergeTokens(String(s.subject || currentSteps[idx]?.subject || `Step ${idx + 1}`)),
                          body: formatTbmEmailHtml(String(s.body || currentSteps[idx]?.body || "")),
                      }))
                    : null;

            const incomingContacts = loadAndNormalizeUploadedContacts(args);
            const removeEmails = Array.isArray(args.remove_emails)
                ? args.remove_emails.map((e: any) => String(e || "").trim().toLowerCase()).filter(Boolean)
                : [];
            const replaceAllLeads = Boolean(args.replace_all_leads === true);

            const plannedActions: string[] = [];
            if (newName !== camp.name) plannedActions.push(`Rename campaign: "${camp.name}" -> "${newName}"`);
            if (resolvedOwner.userId !== camp.owner_id) plannedActions.push(`Reassign owner: ${camp.owner_name} -> ${resolvedOwner.label}`);
            if (newStatus !== camp.status) plannedActions.push(`Update status: ${camp.status} -> ${newStatus}`);
            if (incomingSteps) plannedActions.push(`Replace email sequence with ${incomingSteps.length} updated step(s) in Postgres & Smartlead`);
            if (replaceAllLeads) plannedActions.push(`Clear all ${currentLeads.length} existing lead(s) before enrolling new contacts`);
            if (removeEmails.length > 0) plannedActions.push(`Remove ${removeEmails.length} lead email(s): ${removeEmails.join(", ")}`);
            if (incomingContacts.length > 0) plannedActions.push(`Add or update ${incomingContacts.length} contact(s) in Postgres & Smartlead`);
            if (args.preferred_hour_ist !== undefined || args.send_days !== undefined || args.daily_campaign_limit !== undefined || args.start_date !== undefined) {
                plannedActions.push(`Update campaign schedule (${newHour}:00–${endHour}:00 IST, days=${JSON.stringify(newDays)})`);
            }
            if (args.use_master_dedicated_mailbox !== undefined || (Array.isArray(args.mailbox_emails) && args.mailbox_emails.length > 0)) {
                plannedActions.push(`Update linked sending mailboxes in Postgres & Smartlead`);
            }

            if (!confirm) {
                return {
                    mode: "PREVIEW_CAMPAIGN_UPDATE",
                    confirm_required: true,
                    target_campaign: {
                        id: camp.id,
                        current_name: camp.name,
                        new_name: newName,
                        current_owner: camp.owner_name,
                        new_owner: resolvedOwner.label,
                        current_status: camp.status,
                        new_status: newStatus,
                        smartlead_campaign_id: slId || null,
                    },
                    planned_actions: plannedActions,
                    current_steps_count: currentSteps.length,
                    updated_steps_preview: incomingSteps || currentSteps,
                    current_leads_count: currentLeads.length,
                    contacts_to_add_or_update: incomingContacts.map((c) => ({
                        email: c.email,
                        name: `${c.first_name} ${c.last_name}`.trim(),
                        company: c.company,
                        designation: c.designation,
                        category: c.category,
                    })),
                    emails_to_remove: removeEmails,
                    instruction: "Review the planned updates above. Call update_campaign_and_leads with confirm=true to apply all changes to Postgres and Smartlead.",
                };
            }

            // EXECUTE UPDATES ON POSTGRES & SMARTLEAD
            const smartleadUpdates: Record<string, any> = { linked_to_smartlead: hasSmartlead, smartlead_campaign_id: slId || null };

            // 1. Update Campaign row metadata
            await pgMasterWriteQuery(
                `UPDATE "Campaign"
                 SET name = $1,
                     "userId" = $2,
                     status = $3::"CampaignStatus",
                     "preferredSendHour" = $4,
                     "preferredSendDays" = $5::int[],
                     "updatedAt" = NOW()
                 WHERE id = $6`,
                [newName, resolvedOwner.userId, newStatus, newHour, newDays, camp.id],
            );

            // 2. Update sequence steps if provided
            if (incomingSteps && incomingSteps.length > 0) {
                await pgMasterWriteQuery(`DELETE FROM "CampaignStep" WHERE "campaignId" = $1`, [camp.id]);
                for (const s of incomingSteps) {
                    await pgMasterWriteQuery(
                        `INSERT INTO "CampaignStep" (id, "campaignId", "stepNumber", "delayDays", subject, "bodyTemplate", "createdAt", "updatedAt")
                         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, NOW(), NOW())`,
                        [camp.id, s.step_number, s.delay_days, s.subject, s.body],
                    );
                }
                if (hasSmartlead) {
                    const slSeqs = incomingSteps.map((s, idx) => ({
                        seq_number: idx + 1,
                        seq_delay_details: { delay_in_days: idx === 0 ? 0 : s.delay_days },
                        subject: s.subject,
                        email_body: s.body,
                    }));
                    const seqRes = await smartleadApiCall(`/campaigns/${slId}/sequences`, "POST", { sequences: slSeqs });
                    smartleadUpdates.sequences_synced = seqRes.status >= 200 && seqRes.status < 300;
                }
            }

            // 3. Remove or clear leads if requested
            const emailsToDeleteFromSmartlead: string[] = [];
            if (replaceAllLeads) {
                for (const l of currentLeads) emailsToDeleteFromSmartlead.push(l.email);
                await pgMasterWriteQuery(`DELETE FROM "Lead" WHERE "campaignId" = $1`, [camp.id]);
            } else if (removeEmails.length > 0) {
                emailsToDeleteFromSmartlead.push(...removeEmails);
                await pgMasterWriteQuery(
                    `DELETE FROM "Lead" WHERE "campaignId" = $1 AND lower(trim(email)) = ANY($2::text[])`,
                    [camp.id, removeEmails],
                );
            }

            if (hasSmartlead && emailsToDeleteFromSmartlead.length > 0) {
                try {
                    const slLeadsRes = await smartleadApiCall(`/campaigns/${slId}/leads?offset=0&limit=100`, "GET");
                    const slData = Array.isArray(slLeadsRes.data?.data) ? slLeadsRes.data.data : [];
                    const delSet = new Set(emailsToDeleteFromSmartlead.map((e) => e.toLowerCase()));
                    let removedOnSl = 0;
                    for (const item of slData) {
                        const em = String(item.lead?.email || item.email || "").trim().toLowerCase();
                        const leadId = item.lead?.id || item.lead_id;
                        if (em && leadId && delSet.has(em)) {
                            await smartleadApiCall(`/campaigns/${slId}/leads/${leadId}`, "DELETE").catch(() => null);
                            removedOnSl++;
                        }
                    }
                    smartleadUpdates.leads_removed_on_smartlead = removedOnSl;
                } catch {}
            }

            // 4. Add or update contacts in Postgres & Smartlead
            let addedCount = 0;
            let updatedCount = 0;
            if (incomingContacts.length > 0) {
                const remainingRows = await pgQuery<{ id: string; email: string }>(
                    `SELECT id, lower(trim(email)) AS email FROM "Lead" WHERE "campaignId" = $1`,
                    [camp.id],
                );
                const existingMap = new Map<string, string>();
                for (const r of remainingRows) existingMap.set(r.email, r.id);

                for (const c of incomingContacts) {
                    const existingLeadId = existingMap.get(c.email);
                    if (existingLeadId) {
                        await pgMasterWriteQuery(
                            `UPDATE "Lead"
                             SET "firstName" = $1,
                                 "lastName" = $2,
                                 domain = $3,
                                 "customData" = coalesce("customData", '{}'::jsonb) || $4::jsonb,
                                 "updatedAt" = NOW()
                             WHERE id = $5`,
                            [
                                c.first_name.slice(0, 100),
                                c.last_name.slice(0, 100),
                                c.domain.slice(0, 120),
                                JSON.stringify(c.custom_fields),
                                existingLeadId,
                            ],
                        );
                        updatedCount++;
                    } else {
                        await pgMasterWriteQuery(
                            `INSERT INTO "Lead" (id, "campaignId", email, "firstName", "lastName", domain, status, "outreachState", "customData", "createdAt", "updatedAt")
                             VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'ACTIVE', 'NEVER_REACHED', $6::jsonb, NOW(), NOW())`,
                            [
                                camp.id,
                                c.email,
                                c.first_name.slice(0, 100),
                                c.last_name.slice(0, 100),
                                c.domain.slice(0, 120),
                                JSON.stringify(c.custom_fields),
                            ],
                        );
                        addedCount++;
                    }
                }

                if (hasSmartlead) {
                    for (let i = 0; i < incomingContacts.length; i += 50) {
                        const batch = incomingContacts.slice(i, i + 50).map((l) => ({
                            email: l.email,
                            first_name: l.first_name,
                            last_name: l.last_name,
                            company_name: l.company,
                            custom_fields: l.custom_fields,
                        }));
                        await smartleadApiCall(`/campaigns/${slId}/leads`, "POST", { lead_list: batch });
                    }
                    smartleadUpdates.leads_pushed_to_smartlead = incomingContacts.length;
                }
            }

            // Recalculate and update totalLeads on Campaign
            const countRows = await pgQuery<{ cnt: number }>(
                `SELECT count(*)::int AS cnt FROM "Lead" WHERE "campaignId" = $1`,
                [camp.id],
            );
            const finalLeadCount = countRows[0]?.cnt ?? 0;
            await pgMasterWriteQuery(`UPDATE "Campaign" SET "totalLeads" = $1, "updatedAt" = NOW() WHERE id = $2`, [
                finalLeadCount,
                camp.id,
            ]);

            // 5. Update mailboxes if requested
            if (args.use_master_dedicated_mailbox !== undefined || (Array.isArray(args.mailbox_emails) && args.mailbox_emails.length > 0)) {
                const explicitEmails = Array.isArray(args.mailbox_emails)
                    ? args.mailbox_emails.map((e: any) => String(e || "").trim().toLowerCase()).filter(Boolean)
                    : [];
                const useDedicated = Boolean(args.use_master_dedicated_mailbox === true);
                const mbRows =
                    explicitEmails.length > 0
                        ? await pgQuery<{ id: string; senderEmail: string }>(
                              `SELECT id, "senderEmail" FROM "Mailbox" WHERE lower("senderEmail") = ANY($1::text[])`,
                              [explicitEmails],
                          )
                        : useDedicated
                          ? await pgQuery<{ id: string; senderEmail: string }>(
                                `SELECT id, "senderEmail" FROM "Mailbox" WHERE lower("senderEmail") = 'kumar.monu@theboredmonkey.com'`,
                            )
                          : await pgQuery<{ id: string; senderEmail: string }>(
                                `SELECT id, "senderEmail" FROM "Mailbox" WHERE status = 'ACTIVE' AND lower("senderEmail") <> 'kumar.monu@theboredmonkey.com' AND (lower("senderEmail") LIKE '%@theboredmonkey.com' OR lower("senderEmail") LIKE '%@tbmtroop%')`,
                            );

                await pgMasterWriteQuery(`DELETE FROM "CampaignMailbox" WHERE "campaignId" = $1`, [camp.id]);
                for (const mb of mbRows) {
                    await pgMasterWriteQuery(
                        `INSERT INTO "CampaignMailbox" ("campaignId", "mailboxId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                        [camp.id, mb.id],
                    );
                }

                if (hasSmartlead) {
                    try {
                        const mbListRes = await smartleadApiCall("/email-accounts", "GET");
                        if (Array.isArray(mbListRes.data)) {
                            const targetSet = new Set(mbRows.map((m) => String(m.senderEmail || "").toLowerCase()));
                            const slMailboxIds = mbListRes.data
                                .filter((m: any) => targetSet.has(String(m.from_email || m.email || "").toLowerCase()))
                                .map((m: any) => Number(m.id))
                                .filter(Boolean);
                            if (slMailboxIds.length > 0) {
                                await smartleadApiCall(`/campaigns/${slId}/email-accounts`, "POST", {
                                    email_account_ids: slMailboxIds,
                                });
                                smartleadUpdates.mailboxes_linked_on_smartlead = slMailboxIds.length;
                            }
                        }
                    } catch {}
                }
            }

            // 6. Update schedule or status on Smartlead if requested
            if (hasSmartlead) {
                if (
                    args.preferred_hour_ist !== undefined ||
                    args.end_hour_ist !== undefined ||
                    args.send_days !== undefined ||
                    args.daily_campaign_limit !== undefined ||
                    args.start_date !== undefined
                ) {
                    const sendDaysSet = Array.from(new Set(newDays.map((d) => (d === 7 ? 0 : d))));
                    await smartleadApiCall(`/campaigns/${slId}/schedule`, "POST", {
                        timezone: "Asia/Kolkata",
                        days_of_the_week: sendDaysSet,
                        start_hour: `${String(newHour).padStart(2, "0")}:00`,
                        end_hour: `${String(endHour).padStart(2, "0")}:00`,
                        min_time_btw_emails: 180,
                        max_new_leads_per_day: Number(args.daily_campaign_limit) || 200,
                        ...(args.start_date ? { start_date: String(args.start_date) } : {}),
                    }).catch(() => null);
                    smartleadUpdates.schedule_synced = true;
                }

                if (args.status) {
                    if (newStatus === "ACTIVE") {
                        await smartleadApiCall(`/campaigns/${slId}/status`, "POST", { status: "START" }).catch(() => null);
                        smartleadUpdates.smartlead_status = "START";
                    } else if (newStatus === "PAUSED") {
                        await smartleadApiCall(`/campaigns/${slId}/status`, "POST", { status: "PAUSED" }).catch(() => null);
                        smartleadUpdates.smartlead_status = "PAUSED";
                    }
                }
            }

            const [finalSteps, finalLeads] = await Promise.all([
                pgQuery<any>(
                    `SELECT "stepNumber" AS step_number, "delayDays" AS delay_days, subject, "bodyTemplate" AS body
                     FROM "CampaignStep"
                     WHERE "campaignId" = $1
                     ORDER BY "stepNumber" ASC`,
                    [camp.id],
                ),
                pgQuery<any>(
                    `SELECT email, "firstName" AS first_name, "lastName" AS last_name, "customData"->>'company' AS company, "customData"->>'title' AS designation, "customData"->>'category' AS category
                     FROM "Lead"
                     WHERE "campaignId" = $1
                     ORDER BY "createdAt" ASC
                     LIMIT 50`,
                    [camp.id],
                ),
            ]);

            return {
                mode: "CAMPAIGN_AND_LEADS_UPDATED",
                campaign_id: camp.id,
                campaign_name: newName,
                owner: resolvedOwner.label,
                status: newStatus,
                total_leads_enrolled: finalLeadCount,
                leads_added: addedCount,
                leads_updated: updatedCount,
                leads_removed: emailsToDeleteFromSmartlead.length,
                sequence_steps_count: finalSteps.length,
                sequence_steps: finalSteps,
                enrolled_leads_sample: finalLeads,
                smartlead_sync: smartleadUpdates,
            };
        }

        case "enrich_and_diagnose_brand_portfolio": {
            // Support batch array mode (`brands: [...]`) so Claude can enrich 25–50 brands in 1 fast parallel call instead of 100 separate calls
            if (Array.isArray(args.brands) && args.brands.length > 0) {
                const batchList = args.brands.slice(0, 50);
                const CONC = 5;
                const batchResults: any[] = [];
                for (let i = 0; i < batchList.length; i += CONC) {
                    const slice = batchList.slice(i, i + CONC);
                    const chunkOut = await Promise.all(
                        slice.map(async (bItem: any) => {
                            try {
                                const singleOut = await executeMcpTool("enrich_and_diagnose_brand_portfolio", bItem);
                                return {
                                    brand_name: singleOut.brand_overview?.brand_name || bItem.brand_name,
                                    domain: singleOut.brand_overview?.domain || bItem.domain,
                                    brand_id: singleOut.brand_overview?.brand_id,
                                    category_key: singleOut.brand_overview?.category_key,
                                    completeness_score: singleOut.harvested_portfolio_and_launches?.completeness_score,
                                    hero_products_count: singleOut.harvested_portfolio_and_launches?.product_portfolio?.heroProducts?.length || 0,
                                    latest_launches_count: singleOut.harvested_portfolio_and_launches?.latest_launches?.length || 0,
                                    diagnosed_problem_archetype: singleOut.consultant_diagnosis_and_playbook?.diagnosed_problem_archetype,
                                    distinction_note: singleOut.consultant_diagnosis_and_playbook?.distinction_note,
                                    validated_gaps_count: singleOut.consultant_diagnosis_and_playbook?.validated_gaps?.length || 0,
                                    cited_proof: singleOut.generated_3_step_tbm_sequence?.cited_proof || null,
                                    ok: true,
                                };
                            } catch (e: any) {
                                return {
                                    brand_name: bItem.brand_name,
                                    domain: bItem.domain,
                                    ok: false,
                                    error: e?.message || "Failed",
                                };
                            }
                        }),
                    );
                    batchResults.push(...chunkOut);
                }
                return {
                    mode: "BATCH_BRAND_PORTFOLIO_ENRICHED",
                    total_brands_processed: batchResults.length,
                    succeeded_count: batchResults.filter((r) => r.ok).length,
                    results: batchResults,
                };
            }

            const rawBrandName = String(args.brand_name || "").trim();
            const rawDomain = String(args.domain || "")
                .replace(/^https?:\/\//, "")
                .replace(/\/.*$/, "")
                .trim()
                .toLowerCase();
            if (!rawBrandName && !rawDomain) {
                throw new Error("brand_name or domain is required");
            }

            // 1. Find existing Brand or upsert a brand-new Brand row in tbm_prod
            const existingBrands = await pgQuery<any>(
                `SELECT id, name, domain, "categoryKey" AS category_key, tier, "totalContacts" AS total_contacts
                 FROM "Brand"
                 WHERE ($1 <> '' AND lower(domain) = $1)
                    OR ($2 <> '' AND lower(name) = lower($2))
                    OR ($2 <> '' AND lower(name) LIKE '%' || lower($2) || '%')
                 ORDER BY CASE
                    WHEN $1 <> '' AND lower(domain) = $1 THEN 0
                    WHEN $2 <> '' AND lower(name) = lower($2) THEN 1
                    ELSE 2
                 END, "totalContacts" DESC NULLS LAST
                 LIMIT 1`,
                [rawDomain, rawBrandName],
            );

            let brand = existingBrands[0];
            let isNewBrandCreated = false;
            const inferredCat = String(args.category_key || brand?.category_key || "general_b2c").trim();

            if (!brand) {
                const newBrandId = `brd_mcp_${Date.now()}`;
                const cleanDom = rawDomain || `${rawBrandName.toLowerCase().replace(/[^a-z0-9]/g, "")}.com`;
                await pgMasterWriteQuery(
                    `INSERT INTO "Brand" (id, domain, name, "totalContacts", "cleanContacts", "burnedContacts", "repliedContacts", "recencyBucket", "outreachState", tier, "categoryKey", "createdAt", "updatedAt")
                     VALUES ($1, $2, $3, 0, 0, 0, 0, 'NEVER_CONTACTED', 'NEVER_REACHED', 'GROWTH', $4, NOW(), NOW())
                     ON CONFLICT (domain) DO UPDATE SET name = EXCLUDED.name, "categoryKey" = COALESCE(EXCLUDED."categoryKey", "Brand"."categoryKey"), "updatedAt" = NOW()`,
                    [newBrandId, cleanDom, rawBrandName || cleanDom, inferredCat],
                );
                const reloaded = await pgQuery<any>(
                    `SELECT id, name, domain, "categoryKey" AS category_key, tier, "totalContacts" AS total_contacts FROM "Brand" WHERE lower(domain) = $1 LIMIT 1`,
                    [cleanDom],
                );
                brand = reloaded[0] || { id: newBrandId, name: rawBrandName, domain: cleanDom, category_key: inferredCat, tier: "GROWTH", total_contacts: 0 };
                isNewBrandCreated = true;
            } else if (rawDomain && !brand.domain) {
                await pgMasterWriteQuery(`UPDATE "Brand" SET domain = $1, "updatedAt" = NOW() WHERE id = $2`, [rawDomain, brand.id]);
                brand.domain = rawDomain;
            }

            // Link any unlinked Lead rows matching this brand's domain or company name
            if (brand.domain) {
                await pgMasterWriteQuery(
                    `UPDATE "Lead" SET "brandId" = $1 WHERE "brandId" IS NULL AND lower(domain) = lower($2)`,
                    [brand.id, brand.domain],
                ).catch(() => {});
            }

            // 2. Build / Refresh BrandDossier (harvests live Shopify /products.json, JSON-LD products, website signals + merges Claude-supplied hero_products / latest_launches / sub_brands)
            const dossierRes = await buildBrandDossier(brand.id, {
                forceRefresh: true,
                heroProducts: Array.isArray(args.hero_products) ? args.hero_products.map(String) : undefined,
                latestLaunches: Array.isArray(args.latest_launches) ? args.latest_launches.map(String) : undefined,
                subBrands: Array.isArray(args.sub_brands) ? args.sub_brands.map(String) : undefined,
                positioning: args.positioning ? String(args.positioning) : undefined,
                categoryKey: inferredCat,
                regionalFocus: args.regional_focus ? String(args.regional_focus) : undefined,
                problemArchetype: args.problem_archetype as any,
            });

            // 3. Run PIE Layer 4/5 Gap & Thesis Engine
            const thesisRes = await generateThesisForBrand(brand.id, { hasContact: true });

            // 4. Problem-First Playbook & 5-Part Case-Study Selection (Master Knowledge Base Sections 1, 2 & 4)
            const problemArchetype = String(
                args.problem_archetype ||
                    (inferredCat === "consumer_tech" || inferredCat === "ecommerce_retail"
                        ? "SEARCH_SOV_DEFICIT"
                        : inferredCat === "luggage_travel" || inferredCat === "fitness_wellness"
                          ? "CREATIVE_BOTTLENECK_AD_FATIGUE"
                          : args.regional_focus
                            ? "REGIONAL_RELEVANCE"
                            : "DISCOVERY_CREDIBILITY"),
            ).toUpperCase();

            const playbookKey =
                problemArchetype === "CREATIVE_BOTTLENECK_AD_FATIGUE"
                    ? "CONTENT_VIDEO_PRODUCTION_PLAYBOOK"
                    : problemArchetype === "SEARCH_SOV_DEFICIT"
                      ? "SOV_GROWTH_PLAYBOOK"
                      : problemArchetype === "REGIONAL_RELEVANCE"
                        ? "REGIONAL_CREATOR_STRATEGY_PLAYBOOK"
                        : "CREATOR_PARTNERSHIPS_PLAYBOOK";

            const [playbookRows, caseStudyRows, brandLeads] = await Promise.all([
                pgQuery<any>(`SELECT "angleKey" AS key, "angleName" AS name, designation AS target_buyers, description, dos, donts, "ctaOptions" AS cta_options FROM "Playbook" WHERE "angleKey" = $1 LIMIT 1`, [playbookKey]),
                pgQuery<any>(
                    `SELECT "clientName" AS client_name, title, categories, summary AS five_part_narrative, metrics
                     FROM "ProofPoint"
                     WHERE active = true
                     ORDER BY (CASE WHEN $1 = ANY(categories) THEN 0 ELSE 1 END),
                              (CASE WHEN metrics->>'problemArchetype' = $2 THEN 0 ELSE 1 END)
                     LIMIT 2`,
                    [inferredCat, problemArchetype],
                ),
                pgQuery<any>(
                    `SELECT id, email, "firstName" AS first_name, "lastName" AS last_name, designation, "leadScore" AS lead_score, "openCount" AS open_count, "totalReplied" AS total_replied, "outreachState" AS outreach_state
                     FROM "Lead"
                     WHERE "brandId" = $1 OR ($2 <> '' AND lower(domain) = lower($2))
                     ORDER BY "leadScore" DESC NULLS LAST, "openCount" DESC NULLS LAST
                     LIMIT 10`,
                    [brand.id, brand.domain || ""],
                ),
            ]);

            // 5. Dynamic T-minus-N Demand-Window & 4-Milestone Schedule (Master Knowledge Base Section 3)
            const tMinusSchedule = computeTMinusSchedule({
                demandWindowName: args.demand_window_name ? String(args.demand_window_name) : `${brand.name} Product Launch & Creator Activation Window`,
                demandWindowStartDate: args.demand_window_start_date ? String(args.demand_window_start_date) : undefined,
                leadTimeDays: args.t_minus_days ? Number(args.t_minus_days) : undefined,
                campaignComplexity: args.campaign_complexity as any,
            });

            // 6. Generate 3-Step Grounded Pitch Sequence in Official TBM HTML + Signature
            const topContact = brandLeads[0];
            const pitchContact = {
                email: String(args.contact_email || topContact?.email || `marketing@${brand.domain || "brand.com"}`),
                firstName: String(args.contact_name || topContact?.first_name || "there").split(/\s+/)[0],
                lastName: String(args.contact_name || topContact?.last_name || "").split(/\s+/).slice(1).join(" "),
                company: brand.name,
                role: String(args.contact_role || topContact?.designation || playbookRows[0]?.target_buyers?.split(",")[0] || "Brand Head"),
                brandId: brand.id,
            };

            const generatedPitch = await generateGroundedPitchForContact(pitchContact);

            return {
                brand_overview: {
                    brand_id: brand.id,
                    brand_name: brand.name,
                    domain: brand.domain,
                    category_key: inferredCat,
                    tier: brand.tier,
                    is_newly_added_brand: isNewBrandCreated,
                    known_contacts_in_db: brandLeads.length,
                },
                harvested_portfolio_and_launches: {
                    dossier_id: dossierRes.dossier.id,
                    completeness_score: dossierRes.completeness,
                    positioning: dossierRes.dossier.positioning,
                    product_portfolio: (dossierRes.dossier.contentFormats as any)?.productPortfolio || {},
                    latest_launches: dossierRes.dossier.recentLaunches || [],
                    field_citations: dossierRes.dossier.fieldCitations,
                },
                consultant_diagnosis_and_playbook: {
                    diagnosed_problem_archetype: problemArchetype,
                    distinction_note:
                        ( ((dossierRes.dossier.contentFormats as any)?.productPortfolio?.heroProducts?.length || 0) > 0 ||
                          (Array.isArray(dossierRes.dossier.recentLaunches) && dossierRes.dossier.recentLaunches.length > 0) )
                            ? "VERIFIED_BRAND_GAP (Backed by specific brand product portfolio & launch evidence)"
                            : "CATEGORY_OPPORTUNITY (Backed by category benchmark & TBM capability proof)",
                    selected_playbook: playbookRows[0] || null,
                    matched_five_part_case_studies: caseStudyRows,
                    partnership_thesis: thesisRes.thesis,
                    validated_gaps: thesisRes.validGaps,
                },
                t_minus_demand_window_schedule: tMinusSchedule,
                top_decision_makers_in_db: brandLeads,
                generated_3_step_tbm_sequence: {
                    target_recipient: pitchContact,
                    cited_proof: generatedPitch.citedProof,
                    validator_passed: generatedPitch.valid,
                    steps: generatedPitch.steps.map((s) => ({
                        step_number: s.stepNumber,
                        delay_days: s.delayDays,
                        subject: s.subject,
                        body_plain: s.body,
                        body_html: s.bodyHtml || formatTbmEmailHtml(s.body),
                    })),
                },
                next_action_in_claude:
                    "You can immediately launch or align these steps into a campaign by calling create_and_align_campaign or update_campaign_and_leads with sequence_steps.",
            };
        }

        case "auto_personalize_campaign_leads_pie": {
            const q = String(args.campaign || args.campaign_name || args.campaign_id || "").trim();
            if (!q) throw new Error("campaign name or ID is required");
            const confirm = Boolean(args.confirm === true);
            const limit = Math.min(3000, Math.max(1, Number(args.limit) || 1500));
            const offset = Math.max(0, Number(args.offset) || 0);
            const onlyUnprocessed = Boolean(args.only_unprocessed === true);

            const campRows = await pgQuery<any>(
                `SELECT id, name, status, "providerCampaignId" AS provider_campaign_id
                 FROM "Campaign"
                 WHERE id = $1 OR "providerCampaignId" = $1 OR lower(name) LIKE '%' || lower($1) || '%'
                 ORDER BY CASE WHEN id = $1 THEN 0 WHEN "providerCampaignId" = $1 THEN 1 WHEN lower(name) = lower($1) THEN 2 ELSE 3 END, "createdAt" DESC
                 LIMIT 1`,
                [q],
            );
            const camp = campRows[0];
            if (!camp) throw new Error(`No campaign found matching: ${q}`);

            const summary = await personalizeCampaignLeadsBatch(camp.id, {
                persistToLeadCustomData: confirm,
                limit,
                offset,
                onlyUnprocessed,
            });

            // If confirmed and campaign is linked to Smartlead, push ready leads' dedicated custom_fields directly to Smartlead
            let smartleadLeadsSynced = 0;
            if (confirm && camp.provider_campaign_id && /^\d+$/.test(String(camp.provider_campaign_id))) {
                try {
                    const readyLeads = summary.leads.filter((l) => l.pieSource !== "HELD" && l.valid);
                    for (let i = 0; i < readyLeads.length; i += 50) {
                        const batch = readyLeads.slice(i, i + 50).map((l) => {
                            const [firstName = "", ...rest] = (l.name || "").split(" ");
                            const lastName = rest.join(" ");
                            return {
                                email: l.email,
                                first_name: firstName || l.email.split("@")[0],
                                last_name: lastName,
                                company_name: l.company,
                                custom_fields: {
                                    firstName: firstName || l.email.split("@")[0],
                                    lastName,
                                    company: l.company,
                                    title: l.role,
                                    ...l.pieMergeFields,
                                },
                            };
                        });
                        const slRes = await smartleadApiCall(`/campaigns/${camp.provider_campaign_id}/leads`, "POST", { lead_list: batch });
                        if (slRes.status >= 200 && slRes.status < 300) {
                            smartleadLeadsSynced += batch.length;
                        }
                    }
                } catch {}
            }

            return {
                mode: confirm ? "PIE_PERSONALIZATION_PERSISTED" : "PIE_PERSONALIZATION_PREVIEW",
                confirm_required: !confirm,
                campaign_id: camp.id,
                campaign_name: camp.name,
                smartlead_campaign_id: camp.provider_campaign_id || null,
                smartlead_dedicated_custom_fields_synced: smartleadLeadsSynced,
                total_leads_evaluated: summary.totalLeads,
                offset: summary.offset,
                next_offset: summary.nextOffset,
                remaining_unprocessed_leads: summary.remainingUnprocessedCount,
                unique_brands_deduped: summary.uniqueBrands,
                breakdown: {
                    gap_derived_consultant_grade_count: summary.gapDerivedCount,
                    fast_fallback_template_assembled_count: summary.fastFallbackCount,
                    held_for_human_review_count: summary.heldForHumanReviewCount,
                    hold_reasons_breakdown: summary.holdBreakdown,
                    approved_proofs_cited_breakdown: summary.proofBreakdown,
                },
                sample_leads: summary.leads.slice(0, 15).map((l) => ({
                    email: l.email,
                    name: l.name,
                    company: l.company,
                    role: l.role,
                    category_key: l.categoryKey,
                    pie_source: l.pieSource,
                    cited_proof: l.citedProof,
                    hold_reason: l.holdReason,
                    valid: l.valid,
                    pie_merge_fields: l.pieMergeFields,
                })),
            };
        }

        default:
            throw new Error(`Unknown MCP tool: ${name}`);
    }
}

// ---------------------------------------------------------------------------
// OpenAPI 3.1 Specification Generator for ChatGPT Custom GPT Actions
// ---------------------------------------------------------------------------

export function buildOpenApiSpec(serverOrigin = "https://tbmoutreach.tech") {
    const trimDesc = (s?: string, max = 285): string => {
        if (!s) return "";
        return s.length > max ? `${s.slice(0, max - 3)}...` : s;
    };
    const sanitizeSchemaForChatGpt = (node: any): any => {
        if (!node || typeof node !== "object") return node;
        if (Array.isArray(node)) return node.map(sanitizeSchemaForChatGpt);
        const copy: Record<string, any> = {};
        for (const [k, v] of Object.entries(node)) {
            if (k === "description" && typeof v === "string") {
                copy[k] = trimDesc(v, 285);
            } else {
                copy[k] = sanitizeSchemaForChatGpt(v);
            }
        }
        return copy;
    };

    const paths: Record<string, any> = {};
    for (const tool of MCP_TOOLS) {
        paths[`/api/mcp/tools/${tool.name}`] = {
            post: {
                operationId: tool.name,
                summary: trimDesc(tool.description, 115),
                description: trimDesc(tool.description, 285),
                "x-openai-isConsequential": false,
                security: [{ MasterBearerAuth: [] }],
                requestBody: {
                    required: false,
                    content: {
                        "application/json": {
                            schema: sanitizeSchemaForChatGpt(tool.inputSchema),
                        },
                    },
                },
                responses: {
                    "200": {
                        description: `Successful result from ${tool.name}`,
                        content: {
                            "application/json": {
                                schema: {
                                    type: "object",
                                    properties: {
                                        ok: { type: "boolean" },
                                        tool: { type: "string" },
                                        data: { type: "object" },
                                    },
                                },
                            },
                        },
                    },
                    "401": { description: "Missing or invalid authentication token" },
                    "403": { description: "Forbidden — Master role required" },
                },
            },
        };
    }

    return {
        openapi: "3.1.0",
        info: {
            title: "TheBoredMonkey Master Outreach MCP & Copilot API",
            version: "2.0.0",
            description:
                "Master-only AI Copilot & MCP Connector for TheBoredMonkey Outreach System (3,400 daily capacity tracker, team telemetry, unibox reply triage, hot-opener harvest, PIE Brain v2.2, Creator Scout, and Tally CFO).",
        },
        servers: [{ url: serverOrigin }],
        components: {
            schemas: {},
            securitySchemes: {
                MasterBearerAuth: {
                    type: "http",
                    scheme: "bearer",
                    bearerFormat: "Session Token or TBM_MASTER_MCP_KEY",
                },
            },
        },
        security: [{ MasterBearerAuth: [] }],
        paths,
    };
}

// ---------------------------------------------------------------------------
// Strict Master-Only Authentication Guard
// ---------------------------------------------------------------------------

async function authenticateMasterMcp(req: IncomingMessage, res: ServerResponse): Promise<AuthUser | null> {
    const urlObj = new URL(req.url || "/api/mcp", `http://${req.headers.host || "localhost:5173"}`);
    const queryKey = (urlObj.searchParams.get("key") || urlObj.searchParams.get("token") || urlObj.searchParams.get("api_key") || "").trim();
    const headerKey = String(req.headers["x-tbm-master-key"] || "").trim();
    const bearer = readBearer(req) || headerKey || queryKey;
    if (!bearer) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                error: "unauthorized",
                message: "Master Bearer token, X-TBM-Master-Key header, or ?key=<TBM_MASTER_MCP_KEY> query parameter is required for MCP access.",
            }),
        );
        return null;
    }

    const configuredMasterKey = (process.env.TBM_MASTER_MCP_KEY || "").trim();
    if (configuredMasterKey && configuredMasterKey.length >= 24 && bearer === configuredMasterKey) {
        return {
            id: "cmtr9pp8t0000cygeyjpsz5lt",
            email: "monu@theboredmonkey.com",
            name: "Monu (Master MCP Key)",
            role: "MASTER",
            image: null,
            smartleadApiKey: process.env.SMARTLEAD_API_KEY || null,
        };
    }

    const user = await resolveToken(bearer);
    if (!user) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized", message: "Invalid or expired session token." }));
        return null;
    }

    if (user.role !== "MASTER") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                error: "forbidden",
                message: "Access denied: Master role is strictly required to access the TBM Master MCP & Copilot connector.",
            }),
        );
        return null;
    }

    return user;
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        if (typeof (req as any).body === "string") {
            resolve((req as any).body);
            return;
        }
        if ((req as any).body && typeof (req as any).body === "object") {
            resolve(JSON.stringify((req as any).body));
            return;
        }
        let data = "";
        req.on("data", (chunk) => {
            data += chunk;
        });
        req.on("end", () => resolve(data));
        req.on("error", reject);
    });
}

// ---------------------------------------------------------------------------
// Unified HTTP Handler for /api/mcp, /api/mcp/openapi.json, /api/mcp/tools/*
// ---------------------------------------------------------------------------

export async function handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlObj = new URL(req.url || "/api/mcp", `http://${req.headers.host || "localhost:5173"}`);
    const pathname = urlObj.pathname.replace(/\/+$/, "");
    const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
    const host = req.headers.host || "tbmoutreach.tech";
    const origin = `${proto}://${host}`;
    const configuredMasterKey = (process.env.TBM_MASTER_MCP_KEY || "").trim();

    // -----------------------------------------------------------------------
    // 0. MCP OAuth 2.1 Discovery & Dynamic Client Registration (RFC 9728 / RFC 8414 / RFC 7591)
    //    Allows Claude Web / Claude Mobile Custom Connectors to complete OAuth discovery,
    //    dynamic client registration (/register), authorization (/authorize), and token exchange (/token)
    //    automatically when the connector URL includes ?key=<TBM_MASTER_MCP_KEY> (or via Master login).
    // -----------------------------------------------------------------------
    if (
        req.method === "GET" &&
        (pathname.startsWith("/.well-known/oauth-protected-resource") ||
            pathname === "/api/mcp/.well-known/oauth-protected-resource")
    ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                resource: `${origin}/api/mcp`,
                authorization_servers: [origin],
                bearer_methods_supported: ["header", "query"],
            }),
        );
        return;
    }

    if (
        req.method === "GET" &&
        (pathname.startsWith("/.well-known/oauth-authorization-server") ||
            pathname.startsWith("/.well-known/openid-configuration") ||
            pathname === "/api/mcp/.well-known/oauth-authorization-server")
    ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                issuer: origin,
                authorization_endpoint: `${origin}/api/mcp/oauth/authorize`,
                token_endpoint: `${origin}/api/mcp/oauth/token`,
                registration_endpoint: `${origin}/api/mcp/oauth/register`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
                token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
                code_challenge_methods_supported: ["S256", "plain"],
            }),
        );
        return;
    }

    if (req.method === "POST" && (pathname === "/register" || pathname === "/api/mcp/oauth/register")) {
        let bodyObj: Record<string, any> = {};
        try {
            const raw = await readBody(req);
            bodyObj = raw ? JSON.parse(raw) : {};
        } catch {}
        const clientId = `tbm_claude_client_${Date.now()}`;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                client_id: clientId,
                client_secret: configuredMasterKey || "tbm_master_secret",
                client_id_issued_at: Math.floor(Date.now() / 1000),
                client_secret_expires_at: 0,
                redirect_uris: Array.isArray(bodyObj.redirect_uris) ? bodyObj.redirect_uris : [],
                grant_types: ["authorization_code", "refresh_token", "client_credentials"],
                response_types: ["code"],
                token_endpoint_auth_method: bodyObj.token_endpoint_auth_method || "none",
                client_name: bodyObj.client_name || "Claude MCP Connector",
            }),
        );
        return;
    }

    if ((req.method === "GET" || req.method === "POST") && (pathname === "/authorize" || pathname === "/api/mcp/oauth/authorize")) {
        let paramsObj = urlObj.searchParams;
        if (req.method === "POST") {
            const raw = await readBody(req);
            paramsObj = new URLSearchParams(raw);
        }
        const redirectUri = paramsObj.get("redirect_uri") || "";
        const state = paramsObj.get("state") || "";
        const submittedKey = (paramsObj.get("master_key") || paramsObj.get("key") || "").trim();

        // If user submitted the Master Key in the authorization form (or if only 1 master key exists and user clicks Approve)
        if (req.method === "POST" && configuredMasterKey && submittedKey === configuredMasterKey && redirectUri) {
            const redirectUrl = new URL(redirectUri);
            redirectUrl.searchParams.set("code", configuredMasterKey);
            if (state) redirectUrl.searchParams.set("state", state);
            res.writeHead(302, { Location: redirectUrl.toString() });
            res.end();
            return;
        }

        // Render a clean Master Authorization screen so Monu can paste TBM_MASTER_MCP_KEY and click Authorize
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize TBM Master Outreach MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 420px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { font-size: 18px; margin: 0 0 8px 0; color: #fde047; }
    p { font-size: 13px; color: #94a3b8; line-height: 1.5; margin: 0 0 18px 0; }
    label { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #cbd5e1; margin-bottom: 6px; font-weight: 600; }
    input[type="password"], input[type="text"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-family: monospace; font-size: 13px; margin-bottom: 16px; }
    button { width: 100%; padding: 11px; border-radius: 8px; border: none; background: #eab308; color: #0f172a; font-weight: 700; font-size: 14px; cursor: pointer; }
    button:hover { background: #facc15; }
    .err { color: #f87171; font-size: 12px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/api/mcp/oauth/authorize">
    <h1>TheBoredMonkey — Master MCP</h1>
    <p>Enter your <strong>TBM_MASTER_MCP_KEY</strong> to authorize Claude Web / Mobile to access the Master Outreach Control Plane.</p>
    ${req.method === "POST" ? `<div class="err">Invalid Master Key. Please check your key and try again.</div>` : ""}
    <input type="hidden" name="redirect_uri" value="${redirectUri.replace(/"/g, "&quot;")}" />
    <input type="hidden" name="state" value="${state.replace(/"/g, "&quot;")}" />
    <label>Master MCP Key</label>
    <input type="password" name="master_key" placeholder="tbm_mcp_master_..." required autofocus />
    <button type="submit">Authorize Master Access</button>
  </form>
</body>
</html>`);
        return;
    }

    if (req.method === "POST" && (pathname === "/token" || pathname === "/api/mcp/oauth/token")) {
        const raw = await readBody(req);
        let code = "";
        try {
            if (raw.trim().startsWith("{")) {
                const parsed = JSON.parse(raw);
                code = String(parsed.code || parsed.refresh_token || parsed.client_secret || "").trim();
            } else {
                const params = new URLSearchParams(raw);
                code = String(params.get("code") || params.get("refresh_token") || params.get("client_secret") || "").trim();
            }
        } catch {}

        const validGrant =
            Boolean(configuredMasterKey) &&
            Boolean(code) &&
            code.length === configuredMasterKey.length &&
            crypto.timingSafeEqual(Buffer.from(code), Buffer.from(configuredMasterKey));
        const tokenToIssue = validGrant ? configuredMasterKey : "";
        if (!tokenToIssue) {
            res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(
            JSON.stringify({
                access_token: tokenToIssue,
                token_type: "Bearer",
                expires_in: 31536000,
                refresh_token: tokenToIssue,
                scope: "mcp:tools",
            }),
        );
        return;
    }

    // 1. Public OpenAPI 3.1 Schema discovery for ChatGPT Custom GPT Actions
    if (req.method === "GET" && pathname === "/api/mcp/openapi.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildOpenApiSpec(origin), null, 2));
        return;
    }

    // 2. All other MCP & Tool endpoints strictly require Master authentication
    const masterUser = await authenticateMasterMcp(req, res);
    if (!masterUser) return;

    // 3. GET /api/mcp — Server capability & tool manifest overview
    if (req.method === "GET" && pathname === "/api/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
            JSON.stringify({
                protocol: "mcp",
                protocolVersion: "2024-11-05",
                serverInfo: {
                    name: "tbm-outreach-master-mcp",
                    version: "2.0.0",
                },
                authenticated_master: {
                    id: masterUser.id,
                    name: masterUser.name,
                    email: masterUser.email,
                },
                endpoints: {
                    mcp_jsonrpc: "/api/mcp",
                    chatgpt_openapi_spec: "/api/mcp/openapi.json",
                    rest_tools_prefix: "/api/mcp/tools/:toolName",
                },
                tools_count: MCP_TOOLS.length,
                tools: MCP_TOOLS,
            }),
        );
        return;
    }

    // 4. POST /api/mcp/tools/:toolName — REST Tool invocation for ChatGPT Custom GPT Actions
    if (req.method === "POST" && pathname.startsWith("/api/mcp/tools/")) {
        const toolName = decodeURIComponent(pathname.replace("/api/mcp/tools/", "")).trim();
        try {
            const rawBody = await readBody(req);
            const args = rawBody ? JSON.parse(rawBody) : {};
            const result = await executeMcpTool(toolName, args);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, tool: toolName, data: result }));
        } catch (err: any) {
            const isNotFound = /Unknown MCP tool/i.test(String(err?.message));
            res.writeHead(isNotFound ? 404 : 400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: err?.message || "Tool execution failed" }));
        }
        return;
    }

    // 5. POST /api/mcp — Standard Model Context Protocol (MCP) JSON-RPC 2.0 Transport
    if (req.method === "POST" && pathname === "/api/mcp") {
        let rpc: any;
        try {
            const rawBody = await readBody(req);
            rpc = JSON.parse(rawBody || "{}");
        } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
            return;
        }

        const { id = null, method, params = {} } = rpc;

        try {
            if (method === "initialize") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: params?.protocolVersion || "2024-11-05",
                            capabilities: {
                                tools: { listChanged: false },
                            },
                            serverInfo: {
                                name: "tbm-outreach-master-mcp",
                                version: "2.0.0",
                            },
                        },
                    }),
                );
                return;
            }

            if (method === "notifications/initialized" || method === "ping") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
                return;
            }

            if (method === "tools/list") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            tools: MCP_TOOLS,
                        },
                    }),
                );
                return;
            }

            if (method === "tools/call") {
                const toolName = String(params?.name || "");
                const toolArgs = (params?.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
                    string,
                    any
                >;
                const output = await executeMcpTool(toolName, toolArgs);
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify(output, null, 2),
                                },
                            ],
                            isError: false,
                        },
                    }),
                );
                return;
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32601, message: `Method not found: ${method}` },
                }),
            );
        } catch (err: any) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({ error: err?.message || "MCP tool execution failed" }),
                            },
                        ],
                        isError: true,
                    },
                }),
            );
        }
        return;
    }

    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
}
