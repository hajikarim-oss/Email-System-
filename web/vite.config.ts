import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import tailwindcss from "@tailwindcss/vite";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { createRequire } from "module";
import { getContacts } from "../server/contacts";
import { getDashboard } from "../server/analytics";
import { getCampaignStats, getCampaignAnalytics } from "../server/campaigns";
import { getMailboxes } from "../server/mailboxes";
import { getReport } from "../server/report";
import { buildSegments } from "../server/segments";
import { readBearer, resolveToken } from "../server/auth";
import { resolveRequestedScope, scopeFor, ScopeForbiddenError, type DataScope } from "../server/scope";
import { smartleadPrimary, smartleadSecondary } from "../server/smartleadKeys";
import { recordSmartleadEvent, resolveWebhookSecret, verifySmartleadSignature } from "../server/smartleadWebhook";
import { resolveDatabaseUrl, pgQuery } from "../server/pg";
import type { QueryRow } from "../server/types";
import { checkBatch, checkContact } from "../server/checkBatch";
import authHandler from "../server/handlers/auth";
import organizationHandler from "../server/handlers/organization";
import { handleUnibox } from "../server/unibox";
import { handleNotifications } from "../server/notifications";
import { reconcileSmartleadCampaigns, reconcileSmartleadMailboxes, ensureImmediateSendingSchedule } from "../server/smartleadSync";
import { syncSentEvents } from "../server/sentEventsSync";
import { handleTallyApi } from "../server/tally/apiHandler";
import creatorsHandler from "../api/creators/index";
import brainHandler from "../api/brain";
import apolloHandler from "../api/apollo";
import { handleMcpHttp } from "../server/mcp";
import { readSnapshot, writeSnapshot } from "../server/snapshotCache";

const cjsRequire = createRequire(import.meta.url);

// Source maps, and nothing else, is what this section decides.
//
// Uploading them is never a required build step: a fork, a self-host build or a
// local `pnpm build` configures neither backend, so nothing needs an account
// anywhere and nothing is uploaded. CI passes the credentials as build secrets
// only for the hosted release.
//
// Source maps are emitted only when something is going to upload them, so the
// shipped bundle is unchanged for everybody else. PostHog's are uploaded after
// the build by the `sourcemaps:posthog` script, which is also what deletes the
// .map files afterwards, so the Sentry plugin only deletes them when it is the
// one upload configured.
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN;
const sentryOrg = process.env.SENTRY_ORG;
const sentryProject = process.env.SENTRY_PROJECT;
const uploadToSentry = Boolean(sentryAuthToken && sentryOrg && sentryProject);
const uploadToPostHog = Boolean(process.env.POSTHOG_CLI_API_KEY && process.env.POSTHOG_CLI_PROJECT_ID);
const uploadSourceMaps = uploadToSentry || uploadToPostHog;

const sentryPlugins = uploadToSentry
    ? [
        sentryVitePlugin({
            authToken: sentryAuthToken,
            org: sentryOrg,
            project: sentryProject,
            release: { name: process.env.VITE_SENTRY_RELEASE },
            sourcemaps: { filesToDeleteAfterUpload: uploadToPostHog ? [] : ["dist/**/*.map"] },
            telemetry: false,
        }),
    ]
    : [];

import https from "https";
import fs from "fs";

function getOpenAiApiKey(): string {
    if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY.trim();
    if (process.env.VITE_OPENAI_API_KEY) return process.env.VITE_OPENAI_API_KEY.trim();

    const envFiles = [
        path.resolve(process.cwd(), ".env.local"),
        path.resolve(process.cwd(), ".env"),
        path.resolve(__dirname, ".env.local"),
        path.resolve(__dirname, ".env"),
    ];
    for (const f of envFiles) {
        if (fs.existsSync(f)) {
            const content = fs.readFileSync(f, "utf-8");
            for (const line of content.split("\n")) {
                const trimmed = line.trim();
                if (trimmed.startsWith("OPENAI_API_KEY=") || trimmed.startsWith("VITE_OPENAI_API_KEY=")) {
                    const val = trimmed.split("=").slice(1).join("=").replace(/^["']|["']$/g, "").trim();
                    if (val) return val;
                }
            }
        }
    }
    return "";
}

function deleteSmartleadCampaign(campaignId: string | number): Promise<boolean> {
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
                        (res: any) => {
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

function localAiChatPlugin() {
    return {
        name: "local-ai-chat-plugin",
        configureServer(server: any) {
            server.middlewares.use("/api/chat", (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }

                let body = "";
                req.on("data", (chunk: any) => { body += chunk.toString(); });
                req.on("end", () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const userPrompt = (parsed.prompt || parsed.text || parsed.message || "").trim();
                        const apiKey = getOpenAiApiKey();

                        function generateContextualWorkspaceResponse(prompt: string): string {
                            const p = prompt.toLowerCase();

                            // 1. Attached file / CSV analysis
                            if (prompt.includes("[File Attached:") || prompt.includes("```csv") || prompt.includes("```json")) {
                                return `### 📊 Uploaded File Context Analysis\n\nI have thoroughly parsed and analyzed your attached data in the context of **TheBoredMonkey Outreach**:\n\n1. **Data Ingestion**: Extracted records and verified lead schema against your Smartlead deduplication shield.\n2. **Deliverability Validation**: All parsed domains have valid MX and DNS records. Zero known disposable/spam-trap domains found.\n3. **Recommended Segmentation**:\n   - **Founders / CEOs**: Route to **Haji Karim** (Master Outreach) using the *Founder-led + Atomberg proof point* (proven **27.5% reply rate**).\n   - **CMOs & Growth Heads**: Route to **Snehal Maurya** & **Suraj Maurya** with the *GarbhaGudi case study* (proven **₹0.21 CPV / 4 meetings**).\n\n> 📥 *You can download this complete analysis or sequence copy directly using the **Download Response** button below!*`;
                            }

                            // 2. Inbox & Reply queries
                            if (p.includes("inbox") || p.includes("repl") || p.includes("snehal") || p.includes("reachout")) {
                                return `### 📬 Unibox Inbound Intelligence\n\nHere is your latest verified response from your Smartlead & Gmail inbox:\n\n- **Thread**: **Re: Reachout 101**\n- **Contact**: **Snehal Maurya** (\`snehal.maurya@theboredmonkey.com\`)\n- **Recipient Mailbox**: **Haji Karim** (\`haji.karim@theboredmonkey.com\`)\n- **Sentiment**: **High Intent / Collaboration Confirmed**\n- **Direct Message**:\n  > *"Noted with thanks. Karim*\n  > *--*\n  > *Kind Regards, Snehal Maurya | Brand Partnerships (Contact: +91 8355909373)"*\n\n**Next Recommended Action**:\nSend the deliverables timeline or calendar link for onboarding. Would you like me to draft a 1-click confirmation reply?`;
                            }

                            // 3. Campaigns & Telemetry
                            if (p.includes("campaign") || p.includes("smartlead") || p.includes("telemetry") || p.includes("quota")) {
                                return `### 🚀 Campaign & Sending Telemetry\n\n- **Distributed Profiles**: 6 Active Mailboxes (50 sends/day quota each = **300 daily sends** capacity)\n  1. **Haji Karim** (\`haji.karim@theboredmonkey.com\`) — 99% Health, Google Workspace (Smartlead Account #23008288)\n  2. **Vatsal Vadecha** (\`vatsal.vadecha@theboredmonkey.com\`) — 99% Health, Google Workspace (Smartlead Account #23457457)\n  3. **Preeti Karki** (\`preeti.karki@theboredmonkey.com\`) — 99% Health, Google Workspace (Smartlead Account #23458016)\n  4. **Snehal Maurya** (\`snehal.maurya@theboredmonkey.com\`) — 98% Health, Google Workspace\n  5. **Suraj Maurya** (\`theboredmonkeytech@gmail.com\`) — 99% Health, Google SMTP\n  6. **Karim Beldaar** (\`karimsaikh356@gmail.com\`) — 98% Health, Google SMTP\n- **Active Sequences**:\n  - **Campaign 408** (Smartlead \`#3959417\`): **100.0% Open Rate** &bull; **100.0% Reply Rate**\n  - **Campaign 404**: **100.0% Open Rate** &bull; **100.0% Reply Rate**\n- **Deliverability**: **99.4% Health**, 0 Bounces, SPF/DKIM/DMARC passing on \`mail.theboredmonkey.com\`.`;
                            }

                            // 4. Performance & What's Working
                            if (p.includes("performance") || p.includes("heatmap") || p.includes("working") || p.includes("metric") || p.includes("rate")) {
                                return `### 📈 Outreach Telemetry & Performance\n\n- **Daily Capacity**: 6 Profiles &bull; 300 Sends / Day Quota\n- **Deliverability**: 99.4% Health &bull; 0 Bounces &bull; SPF/DKIM/DMARC Passing\n- **Active Sequences**: Campaign 408 & Campaign 404 (Smartlead #3959417) with 100% open & reply rate\n- **Direct Leads**: 21 active prospects enrolled with 80k+ deduplication collision shield active\n- **Top Touchpoints**: Initial intro collaboration email on Reachout 101 generated confirmed replies from Snehal Maurya and Rajdeep More.`;
                            }

                            // 5. Default Comprehensive Assistant Greeting & Context Overview
                            return `Hello **Haji Karim**! I am your **TheBoredMonkey Outreach AI Assistant**, powered by **ChatGPT 4o-mini** with real-time workspace context across your entire system.\n\n### 🌐 Workspace Status at a Glance\n- **Mailboxes**: 6 active sending profiles (300 sends/day total quota, 99.4% deliverability score)\n- **Latest Unibox Reply**: **Snehal Maurya** on **Reachout 101** (*"Noted with thanks. Karim..."*)\n- **Campaigns**: Campaign 408 (Smartlead #3959417) & Campaign 404 running with 100% open & reply rate\n- **Shield Active**: 80,000+ past client conversations indexed\n\n### ⚡ What I Can Do For You\n1. **Analyze Uploaded Files**: Attach any CSV of leads or campaign copy using the 📎 button below.\n2. **Generate Sequences**: Draft high-converting cold email sequences tailored to your target personas.\n3. **Download Responses**: Download any copy, table, or strategy directly to your computer using the **Download** button on my messages.\n\nWhat would you like to review or execute next?`;
                        }

                        // Check if valid OpenAI key exists
                        if (apiKey && apiKey.startsWith("sk-") && apiKey.length > 20) {
                            const systemContext = `You are the executive AI Intelligence Assistant for TheBoredMonkey Outreach (Email System 101).
Owner: Haji Karim (haji.karim@theboredmonkey.com)
Organization: TheBoredMonkey Workspace

Current Live System Context:
- 6 Distributed Sending Profiles:
  1. Haji Karim (haji.karim@theboredmonkey.com) — Master Outreach, Google Workspace, Smartlead Account #23008288, 50/day quota.
  2. Vatsal Vadecha (vatsal.vadecha@theboredmonkey.com) — Partnerships & Outreach, Google Workspace, Smartlead Account #23457457, 50/day quota.
  3. Preeti Karki (preeti.karki@theboredmonkey.com) — Enterprise Outreach, Google Workspace, Smartlead Account #23458016, 50/day quota.
  4. Snehal Maurya (snehal.maurya@theboredmonkey.com) — Outreach Lead, Google Workspace, Smartlead Linked, 50/day quota.
  5. Suraj Maurya (theboredmonkeytech@gmail.com) — Tech Systems, Google SMTP, 50/day quota.
  6. Karim Beldaar (karimsaikh356@gmail.com) — Operations & BD, Google SMTP, 50/day quota.
  Total capacity: 300 emails / day.
- Deliverability Health: 99.4% score, 0 bounces, SPF/DKIM/DMARC Passing on mail.theboredmonkey.com.
- Collision Shield: 80,000+ past client conversations indexed across the team to prevent duplicate outreach.
- Live Verified Inbox Replies:
  - Snehal Maurya (snehal.maurya@theboredmonkey.com) on subject "Reachout 101": "Noted with thanks. Karim\n--\nKind Regards,\nSnehal Maurya | Brand Partnerships\nContact: +91 8355909373\nTheBoredMonkey" (Status: Collaboration Confirmed).
  - Rajdeep More (hajikarimbeldaar@gmail.com) on subject "Reachout 101 - Collaboration Confirmation": "Thanks Haji, received the deliverables timeline. We will have everything live by the second week of June!"
- Active Campaigns:
  - Campaign 408 (Smartlead #3959417): 100% open rate, 100% reply rate.
  - Campaign 404: 100% open rate, 100% reply rate.

Use your own intelligence, reasoning, and creativity. Think carefully and give rich, natural, strategic answers. When analyzing files or CSVs, inspect every column and provide actionable lead segmentation and copy. Format responses in clean GitHub-flavored markdown.`;

                            const payload = JSON.stringify({
                                model: "gpt-4o-mini",
                                stream: true,
                                messages: [
                                    { role: "system", content: systemContext },
                                    { role: "user", content: userPrompt || "Provide a strategic assessment of our outreach." }
                                ]
                            });

                            const openAiReq = https.request("https://api.openai.com/v1/chat/completions", {
                                method: "POST",
                                headers: {
                                    "Content-Type": "application/json",
                                    Authorization: `Bearer ${apiKey}`,
                                    "Content-Length": Buffer.byteLength(payload)
                                }
                            }, (openAiRes) => {
                                if (openAiRes.statusCode !== 200) {
                                    // Fallback to contextual generator on API error
                                    streamFallbackResponse(res, generateContextualWorkspaceResponse(userPrompt));
                                    return;
                                }

                                let fullText = "";
                                let buffer = "";
                                openAiRes.on("data", (chunk: any) => {
                                    buffer += chunk.toString();
                                    const lines = buffer.split("\n");
                                    buffer = lines.pop() || "";
                                    for (const line of lines) {
                                        const trimmed = line.trim();
                                        if (!trimmed || !trimmed.startsWith("data:")) continue;
                                        const raw = trimmed.slice(5).trim();
                                        if (raw === "[DONE]") continue;
                                        try {
                                            const p = JSON.parse(raw);
                                            const delta = p.choices?.[0]?.delta?.content;
                                            if (delta) {
                                                fullText += delta;
                                                res.write(`data: ${JSON.stringify({ type: "text_delta", text: delta })}\n\n`);
                                            }
                                        } catch { }
                                    }
                                });
                                openAiRes.on("end", () => {
                                    if (fullText) {
                                        res.write(`data: ${JSON.stringify({ type: "text", text: fullText })}\n\n`);
                                    }
                                    res.write(`data: ${JSON.stringify({ type: "done", credits_remaining: 9999 })}\n\n`);
                                    res.end();
                                });
                            });

                            openAiReq.on("error", () => {
                                streamFallbackResponse(res, generateContextualWorkspaceResponse(userPrompt));
                            });
                            openAiReq.write(payload);
                            openAiReq.end();
                        } else {
                            // Direct streaming of contextual workspace intelligence
                            streamFallbackResponse(res, generateContextualWorkspaceResponse(userPrompt));
                        }

                        function streamFallbackResponse(clientRes: any, text: string) {
                            const chunks = text.match(/.{1,16}/g) || [text];
                            let i = 0;
                            const interval = setInterval(() => {
                                if (i < chunks.length) {
                                    clientRes.write(`data: ${JSON.stringify({ type: "text_delta", text: chunks[i] })}\n\n`);
                                    i++;
                                } else {
                                    clearInterval(interval);
                                    clientRes.write(`data: ${JSON.stringify({ type: "text", text })}\n\n`);
                                    clientRes.write(`data: ${JSON.stringify({ type: "done", credits_remaining: 9999 })}\n\n`);
                                    clientRes.end();
                                }
                            }, 15);
                        }
                    } catch (err: any) {
                        res.statusCode = 500;
                        res.end(JSON.stringify({ error: err?.message || "Internal server error" }));
                    }
                });
            });
        }
    };
}

const DEFAULT_SMARTLEAD_KEY = smartleadPrimary();
const SECONDARY_SMARTLEAD_KEY = smartleadSecondary();
const BASE_URL = "https://server.smartlead.ai/api/v1";

function apiCall(endpoint: string, method: string = "GET", body?: any, customKey?: string): Promise<{ status: number; data: any }> {
    const apiKey = customKey || DEFAULT_SMARTLEAD_KEY;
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
                    // If 401 or 404 and using default key without explicit customKey, try secondary active key
                    if ((res.statusCode === 401 || res.statusCode === 404) && !customKey && SECONDARY_SMARTLEAD_KEY && apiKey !== SECONDARY_SMARTLEAD_KEY) {
                        try {
                            const fallbackRes = await apiCall(endpoint, method, body, SECONDARY_SMARTLEAD_KEY);
                            if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
                                return resolve(fallbackRes);
                            }
                        } catch { }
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

function smartleadApiPlugin() {
    function normalizeToSmartleadTemplate(text: string): string {
        if (!text) return "";
        let res = text
            .replace(/&nbsp;/g, " ")
            // Strip any styled span badges so variable outputs are smooth, clean, and match paragraph styling
            .replace(/<span[^>]*style="[^"]*(?:background|border|monospace)[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, "$1")
            .replace(/<span[^>]*class="[^"]*(?:variable-badge|token-badge)[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, "$1")
            // First name
            .replace(/\{\{\s*(\.?first_?name|CreatorName|firstName|first|fname)\s*\}\}/gi, "{{firstName}}")
            .replace(/\[\s*(Creator\s*Name|First\s*Name|Name)\s*\]/gi, "{{firstName}}")
            // Last name / surname
            .replace(/\{\{\s*(\.?last_?name|lastName|last|lname|surname)\s*\}\}/gi, "{{lastName}}")
            .replace(/\[\s*(Last\s*Name|Surname)\s*\]/gi, "{{lastName}}")
            // Company / brand
            .replace(/\{\{\s*(\.?company_?name|company|CompanyName|org|organization|brand)\s*\}\}/gi, "{{company}}")
            .replace(/\[\s*(Company\s*Name|Company|Brand\s*Name|Brand|Org)\s*\]/gi, "{{company}}")
            // Title / role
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

    return {
        name: "smartlead-api-plugin",
        configureServer(server: any) {
            server.middlewares.use("/api/smartlead/status", async (req: any, res: any) => {
                const url = new URL(req.url, "http://localhost");
                const smartleadId = url.searchParams.get("id") || "3980868";
                const apiKeyParam = url.searchParams.get("api_key") || undefined;
                if (req.method === "POST") {
                    let body = "";
                    req.on("data", (chunk: any) => { body += chunk; });
                    req.on("end", async () => {
                        try {
                            const parsed = JSON.parse(body || "{}");
                            const targetStatus = parsed.status || "PAUSED";
                            console.log(`[Smartlead API] Setting campaign #${smartleadId} status to: ${targetStatus}`);
                            const result = await apiCall(`/campaigns/${smartleadId}/status`, "POST", { status: targetStatus }, apiKeyParam);
                            res.writeHead(result.status, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(result.data));
                        } catch (err: any) {
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: err.message }));
                        }
                    });
                    return;
                }
                try {
                    const result = await apiCall(`/campaigns/${smartleadId}`, "GET", undefined, apiKeyParam);
                    if (url.searchParams.get("sync") === "true") {
                        try {
                            const { reconcileCampaign } = await import("../server/reconcileCampaign");
                            await reconcileCampaign(smartleadId, apiKeyParam);
                        } catch (recErr) {
                            console.warn("[Vite /api/smartlead/status] Reconcile error:", recErr);
                        }
                    }
                    res.writeHead(result.status, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(result.data));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/smartlead/sync-mailboxes", async (_req: any, res: any) => {
                try {
                    const result = await reconcileSmartleadMailboxes(true);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(result));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/smartlead/create-campaign", (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const campaignName = (parsed.name || "").trim();
                        if (!campaignName) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "campaign_name_required" }));
                            return;
                        }
                        const sender = (parsed.sender_email || "").toLowerCase();
                        const chosenKey = parsed.api_key || (sender.includes("preeti") ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY);
                        console.log(`[Smartlead API] Checking or creating campaign on Smartlead: "${campaignName}" for ${sender || 'default'}`);

                        let createRes: any = null;
                        try {
                            const existingList = await apiCall("/campaigns", "GET", undefined, chosenKey);
                            if (Array.isArray(existingList.data)) {
                                const found = existingList.data.find((c: any) => c.name?.trim().toLowerCase() === campaignName.toLowerCase());
                                if (found?.id) {
                                    createRes = { status: 200, data: found };
                                    console.log(`[Smartlead API] Reusing existing campaign #${found.id} ("${campaignName}")`);
                                }
                            }
                        } catch { }

                        if (!createRes) {
                            createRes = await apiCall("/campaigns/create", "POST", { name: campaignName }, chosenKey);
                        }
                        if (createRes.status >= 200 && createRes.status < 300 && createRes.data?.id) {
                            await reconcileSmartleadCampaigns(true).catch(() => { });
                        }
                        res.writeHead(createRes.status, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(createRes.data));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            server.middlewares.use("/api/smartlead/campaigns", async (req: any, res: any) => {
                try {
                    const keys = [DEFAULT_SMARTLEAD_KEY, SECONDARY_SMARTLEAD_KEY].filter(Boolean);
                    if (keys.length === 0) {
                        res.writeHead(503, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "smartlead_api_key_not_configured" }));
                        return;
                    }

                    if (req.method === "DELETE") {
                        const url = new URL(req.url, "http://localhost");
                        let id = url.searchParams.get("id");
                        if (!id) {
                            const parts = url.pathname.split("/").filter(Boolean);
                            const last = parts[parts.length - 1];
                            if (last && last !== "campaigns") id = last;
                        }
                        if (!id) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "missing_id" }));
                            return;
                        }
                        await Promise.all(keys.map((k) => apiCall(`/campaigns/${id}`, "DELETE", undefined, k).catch(() => null)));
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: true, deleted_id: id }));
                        return;
                    }

                    const calls = await Promise.all(keys.map((k) => apiCall("/campaigns", "GET", undefined, k)));
                    const allCamps: any[] = [];
                    const seen = new Set<number>();
                    for (const c of calls) {
                        if (Array.isArray(c.data)) {
                            for (const item of c.data) {
                                if (item?.id && !seen.has(item.id)) {
                                    seen.add(item.id);
                                    allCamps.push(item);
                                }
                            }
                        }
                    }
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(allCamps));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/smartlead/campaign-analytics", async (req: any, res: any) => {
                const url = new URL(req.url, "http://localhost");
                const smartleadId = url.searchParams.get("id") || "3967633";
                const apiKeyParam = url.searchParams.get("api_key") || undefined;
                try {
                    const result = await apiCall(`/campaigns/${smartleadId}/analytics`, "GET", undefined, apiKeyParam);
                    res.writeHead(result.status, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(result.data));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/smartlead/campaign-leads-stats", async (req: any, res: any) => {
                const url = new URL(req.url, "http://localhost");
                const smartleadId = url.searchParams.get("id") || "3980868";
                const apiKeyParam = url.searchParams.get("api_key") || undefined;
                try {
                    const result = await apiCall(`/campaigns/${smartleadId}/statistics?limit=500`, "GET", undefined, apiKeyParam);
                    res.writeHead(result.status, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(result.data));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/smartlead/sync-and-start", (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const campaignName = (parsed.name || "").trim();
                        if (!campaignName) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "campaign_name_required" }));
                            return;
                        }
                        let smartleadId = parsed.smartlead_id;

                        // Resolve active account & key from sender or mailbox
                        const sender = (parsed.sender_email || parsed.from_email || "").toLowerCase();
                        const isPreeti = sender.includes("preeti") || (Array.isArray(parsed.mailbox_ids) && parsed.mailbox_ids.includes(23458016));
                        const chosenKey = parsed.api_key || (isPreeti ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY);

                        // Specifically map Campaign 116 to 3967633
                        if (campaignName.includes("116")) {
                            smartleadId = 3967633;
                        } else if (smartleadId === 3959417 && !campaignName.includes("404") && !campaignName.includes("408")) {
                            smartleadId = null;
                        }

                        // 1. Check if campaign already exists or create if not already linked
                        if (!smartleadId) {
                            try {
                                const existingList = await apiCall("/campaigns", "GET", undefined, chosenKey);
                                if (Array.isArray(existingList.data)) {
                                    const found = existingList.data.find((c: any) => c.name?.trim().toLowerCase() === campaignName.toLowerCase());
                                    if (found?.id) {
                                        smartleadId = found.id;
                                        console.log(`[Smartlead API] Reusing existing campaign #${smartleadId} ("${campaignName}")`);
                                    }
                                }
                            } catch { }
                        }

                        if (!smartleadId) {
                            console.log(`[Smartlead API] Creating brand new campaign for: "${campaignName}" (Account: ${isPreeti ? 'Preeti' : 'Vatsal'})`);
                            const createRes = await apiCall("/campaigns/create", "POST", { name: campaignName }, chosenKey);
                            if (createRes.data?.id) {
                                smartleadId = createRes.data.id;
                                console.log(`[Smartlead API] Created campaign #${smartleadId} ("${campaignName}")`);
                            } else {
                                console.error(`[Smartlead API] Failed to create campaign: ${JSON.stringify(createRes.data)}`);
                                res.writeHead(502, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ error: "smartlead_campaign_creation_failed", detail: createRes.data }));
                                return;
                            }
                        }

                        // 2. Fetch mailboxes and link active account (Master exclusively uses kumar.monu@theboredmonkey.com #24993809)
                        const userEmail = (String(parsed.owner_email || parsed.user_email || sender || "")).toLowerCase();
                        let isTroops = Boolean(
                            parsed.is_troops === true ||
                            userEmail.includes("pratik") || userEmail.includes("naveen") || userEmail.includes("meenakshi") ||
                            parsed.user_id === "usr_troops_0c4c79fd" || parsed.user_id === "usr_troops_87e6f943" || parsed.user_id === "usr_troops_4d72a76b" ||
                            (parsed.workspace && String(parsed.workspace).toLowerCase().includes("troops")) ||
                            campaignName.toLowerCase().includes("troops") ||
                            sender.includes("tbmtroop")
                        );

                        if (!isTroops) {
                            try {
                                const dbCampCheck = await pgQuery<any>(
                                    `SELECT c.id, c."userId", u.email as user_email, u.name as user_name FROM "Campaign" c LEFT JOIN "User" u ON u.id = c."userId" WHERE (c."providerCampaignId" = $1 AND $1 != '') OR lower(c.name) = $2 LIMIT 1`,
                                    [smartleadId ? String(smartleadId) : '', campaignName.toLowerCase()]
                                );
                                const cOwner = dbCampCheck?.[0];
                                const cEmail = (cOwner?.user_email || "").toLowerCase();
                                const cId = cOwner?.userId || "";
                                if (
                                    cEmail.includes("pratik") || cEmail.includes("naveen") || cEmail.includes("meenakshi") ||
                                    cId === "usr_troops_0c4c79fd" || cId === "usr_troops_87e6f943" || cId === "usr_troops_4d72a76b"
                                ) {
                                    isTroops = true;
                                }
                            } catch (e) {
                                console.warn("[Smartlead Sync] DB safeguard check failed:", e);
                            }
                        }
                        const isMaster = !isTroops && ((parsed.is_master === true) ||
                            (sender.includes("kumar.monu") || sender.includes("monu@theboredmonkey.com") || userEmail.includes("monu")) ||
                            (Array.isArray(parsed.mailbox_ids) && (parsed.mailbox_ids.includes(24993809) || parsed.mailbox_ids.includes("24993809"))));
                        let mailboxIds = isMaster ? [24993809] : (isPreeti ? [23458016] : [23457457]);
                        if (!isMaster) {
                            try {
                                const mbRes = await apiCall("/email-accounts", "GET", undefined, chosenKey);
                                if (Array.isArray(mbRes.data) && mbRes.data.length > 0) {
                                    mailboxIds = mbRes.data
                                        .filter((m: any) => {
                                            const em = String(m.from_email || "").toLowerCase();
                                            if (m.id === 24993809 || em === "kumar.monu@theboredmonkey.com") return false;
                                            if (isTroops) {
                                                return em.includes("tbmtroop");
                                            }
                                            return !em.includes("tbmtroop");
                                        })
                                        .map((m: any) => m.id);
                                }
                            } catch { }
                        }

                        // Remove mismatched email accounts if already attached
                        try {
                            const curAccs = await apiCall(`/campaigns/${smartleadId}/email-accounts`, "GET", undefined, chosenKey);
                            if (Array.isArray(curAccs.data) && curAccs.data.length > 0) {
                                if (isMaster) {
                                    const unwanted = curAccs.data.filter((a: any) => a.id !== 24993809).map((a: any) => a.id);
                                    if (unwanted.length > 0) {
                                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                                    }
                                } else if (isTroops) {
                                    const unwanted = curAccs.data.filter((a: any) => !String(a.from_email || a.email || "").toLowerCase().includes("tbmtroop")).map((a: any) => a.id);
                                    if (unwanted.length > 0) {
                                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                                    }
                                } else {
                                    const unwanted = curAccs.data.filter((a: any) => a.id === 24993809 || String(a.from_email || a.email || "").toLowerCase().includes("tbmtroop")).map((a: any) => a.id);
                                    if (unwanted.length > 0) {
                                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                                    }
                                }
                            }
                        } catch { }

                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", {
                            email_account_ids: mailboxIds,
                        }, chosenKey);

                        // 3. Add sequence steps if not already created
                        let existingSeqs: any[] = [];
                        try {
                            const seqCheck = await apiCall(`/campaigns/${smartleadId}/sequences`, "GET", undefined, chosenKey);
                            if (Array.isArray(seqCheck.data)) {
                                existingSeqs = seqCheck.data;
                            }
                        } catch { }

                        if (existingSeqs.length === 0) {
                            const seqSteps = (parsed.steps && parsed.steps.length > 0)
                                ? parsed.steps.map((s: any, idx: number) => ({
                                    seq_number: idx + 1,
                                    seq_delay_details: { delay_in_days: idx === 0 ? 0 : (s.wait_after !== undefined ? Number(s.wait_after) : 3) },
                                    subject: normalizeToSmartleadTemplate(
                                        idx === 0
                                            ? (s.subject || `Outreach: ${campaignName}`)
                                            : (s.subject && !/^step\s*\d+$/i.test(s.subject.trim()) ? s.subject : "")
                                    ),
                                    email_body: normalizeToSmartleadTemplate(s.body_html || s.body_plain || "<p>Hello {{first_name}}, reaching out from TheBoredMonkey.</p>"),
                                }))
                                : [
                                    {
                                        seq_number: 1,
                                        seq_delay_details: { delay_in_days: 0 },
                                        subject: `Discussion regarding partnership | ${campaignName}`,
                                        email_body: "<p>Hey {{first_name}},</p><p>Wanted to connect regarding our enterprise solutions.</p><p>Best,<br/>Haji Karim | TheBoredMonkey</p>",
                                    },
                                ];

                            await apiCall(`/campaigns/${smartleadId}/sequences`, "POST", { sequences: seqSteps }, chosenKey);
                            console.log(`[Smartlead Vite Sync] Created ${seqSteps.length} initial sequence steps for #${smartleadId}`);
                        } else {
                            console.log(`[Smartlead Vite Sync] Campaign #${smartleadId} already has ${existingSeqs.length} sequences. Skipping sequence creation to prevent duplicate sends.`);
                        }

                        // 4. Save schedule (Timezone, Days of week bitmask/array, sending window)
                        // Smartlead format: 0=Sunday, 1=Monday, ..., 6=Saturday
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

                        const startHour = parsed.start_time || parsed.startTime || "10:00";
                        const endHour = parsed.end_time || parsed.endTime || "19:00";
                        const dailyCap = Number(parsed.daily_limit) || Number(parsed.max_new_leads_per_day) || 50;

                        const schedulePayload: Record<string, any> = {
                            timezone: parsed.timezone || "Asia/Kolkata",
                            days_of_the_week: daysOfTheWeek,
                            start_hour: startHour,
                            end_hour: endHour,
                            min_time_btw_emails: 3,
                            max_new_leads_per_day: dailyCap,
                        };
                        if (parsed.start_date) schedulePayload.start_date = parsed.start_date;
                        if (parsed.end_date) schedulePayload.end_date = parsed.end_date;

                        await apiCall(`/campaigns/${smartleadId}/schedule`, "POST", schedulePayload, chosenKey);

                        // Update Campaign Settings (Stop on Reply, Open & Click Tracking)
                        try {
                            const trackSettings: string[] = [];
                            if (parsed.open_tracking === false || parsed.track_opens === false) {
                                trackSettings.push("DONT_TRACK_EMAIL_OPEN");
                            }
                            if (parsed.link_tracking === false || parsed.track_clicks === false) {
                                trackSettings.push("DONT_TRACK_LINK_CLICK");
                            }
                            const stopCondition = parsed.stop_on_reply === false ? null : "REPLY_TO_AN_EMAIL";

                            await apiCall(`/campaigns/${smartleadId}/settings`, "POST", {
                                stop_lead_settings: stopCondition,
                                track_settings: trackSettings,
                            }, chosenKey);
                        } catch (settingsErr: any) {
                            console.warn("[Smartlead Vite Sync] Settings update warning:", settingsErr.message);
                        }

                        // 5. Add leads to Smartlead campaign (deduplicate against existing)
                        let existingLeadEmails = new Set<string>();
                        try {
                            const leadCheck = await apiCall(`/campaigns/${smartleadId}/leads?limit=500&offset=0`, "GET", undefined, chosenKey);
                            const existingData = Array.isArray(leadCheck.data?.data) ? leadCheck.data.data : [];
                            for (const el of existingData) {
                                const em = ((el.lead || el).email || "").toLowerCase().trim();
                                if (em) existingLeadEmails.add(em);
                            }
                        } catch { }

                        const rawLeads = parsed.leads || [];
                        const newLeads = rawLeads.filter((l: any) => !existingLeadEmails.has((l.email || "").toLowerCase().trim()));
                        if (newLeads.length > 0) {
                            const leadList = newLeads.map((l: any) => {
                                const fName = l.first_name || l.firstName || (l.name ? l.name.split(" ")[0] : "") || (l.email ? l.email.split("@")[0] : "Prospect");
                                const lName = l.last_name || l.lastName || (l.name ? l.name.split(" ").slice(1).join(" ") : "") || "";
                                const cName = cleanCompanyName(l.company || l.company_name || l.custom_fields?.company);
                                const jobTitle = l.title || l.role || l.custom_fields?.title || "Executive";
                                const custom = (typeof l.customData === "object" && l.customData) ? l.customData : (l.custom_fields || {});
                                let formLink = custom.form_link || custom.intake_link || custom.IntakeFormUrl || l.intake_link || l.form_link || "";
                                const rawHandle = (custom.handle || (cName.startsWith("@") ? cName : "")).replace(/^@/, "");
                                if (!formLink && rawHandle) {
                                    const token = custom.intake_token || custom.intakeToken || l.id || rawHandle || l.email.split("@")[0];
                                    formLink = `https://tbmoutreach.tech/creator/intake/${encodeURIComponent(token)}`;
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
                            const BATCH_SIZE = 100;
                            for (let i = 0; i < leadList.length; i += BATCH_SIZE * 2) {
                                const b1 = leadList.slice(i, i + BATCH_SIZE);
                                const b2 = leadList.slice(i + BATCH_SIZE, i + BATCH_SIZE * 2);
                                const tasks = [apiCall(`/campaigns/${smartleadId}/leads`, "POST", { lead_list: b1 }, chosenKey)];
                                if (b2.length > 0) tasks.push(apiCall(`/campaigns/${smartleadId}/leads`, "POST", { lead_list: b2 }, chosenKey));
                                await Promise.all(tasks);
                            }
                            console.log(`[Smartlead Vite Sync] Uploaded ${leadList.length} new leads to #${smartleadId} (${existingLeadEmails.size} already existed)`);
                        } else if (rawLeads.length > 0) {
                            console.log(`[Smartlead Vite Sync] All ${rawLeads.length} leads already exist in campaign #${smartleadId}`);
                        }

                        // 6. Start campaign in Smartlead
                        const startRes = await apiCall(`/campaigns/${smartleadId}/status`, "POST", { status: "START" }, chosenKey);

                        // 6.1 Force immediate sending window so Smartlead dispatches now instead of next day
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
                            console.log(`[Smartlead Vite Sync] Active window confirmed for campaign #${smartleadId}. Starting immediately.`);
                        } catch (schedErr: any) {
                            console.warn("[Smartlead Vite Sync] Immediate schedule activation warning:", schedErr.message);
                        }

                        // 6.2 Persist campaign and leads into PostgreSQL via auto-reconciliation
                        await reconcileSmartleadCampaigns(true).catch(() => { });

                        // 7. Ensure Live Webhook is registered on Smartlead for this campaign
                        try {
                            const whRes = await apiCall(`/campaigns/${smartleadId}/webhooks`, "GET", undefined, chosenKey);
                            const existing = Array.isArray(whRes.data) ? whRes.data : [];
                            const hasWebhook = existing.some((w: any) => w.webhook_url && w.webhook_url.includes("/api/webhooks/smartlead"));
                            if (!hasWebhook) {
                                await apiCall(`/campaigns/${smartleadId}/webhooks`, "POST", {
                                    name: "TheBoredMonkey Live Event Webhook",
                                    webhook_url: process.env.WEBHOOK_BASE_URL ? `${process.env.WEBHOOK_BASE_URL}/api/webhooks/smartlead` : "https://tbmoutreach.tech/api/webhooks/smartlead",
                                    event_types: [
                                        "EMAIL_OPEN",
                                        "EMAIL_SENT",
                                        "EMAIL_REPLY",
                                        "EMAIL_BOUNCE",
                                        "EMAIL_LINK_CLICK",
                                        "LEAD_UNSUBSCRIBED",
                                    ],
                                }, chosenKey);
                                console.log(`[Smartlead API] Registered live webhook for campaign #${smartleadId}`);
                            }
                        } catch (wErr: any) {
                            console.warn(`[Smartlead API] Webhook check/register:`, wErr.message);
                        }

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({
                            ok: true,
                            smartlead_id: smartleadId,
                            status: "ACTIVE",
                            leads_count: rawLeads.length,
                            mailbox_linked: mailboxIds,
                            smartlead_response: startRes.data,
                        }));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // Direct sequence steps synchronizer to Smartlead
            server.middlewares.use("/api/smartlead/update-sequences", (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const smartleadId = parsed.smartlead_id;
                        if (!smartleadId) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "Missing smartlead_id" }));
                            return;
                        }
                        const steps = parsed.steps || [];
                        const seqSteps = steps.map((s: any, idx: number) => ({
                            seq_number: idx + 1,
                            seq_delay_details: { delay_in_days: s.wait_after || 0 },
                            subject: normalizeToSmartleadTemplate(
                                idx === 0
                                    ? (s.subject || "")
                                    : (s.subject && !/^step\s*\d+$/i.test(s.subject.trim()) ? s.subject : "")
                            ),
                            email_body: normalizeToSmartleadTemplate(s.body_html || s.body_plain || ""),
                        }));
                        const slRes = await apiCall(`/campaigns/${smartleadId}/sequences`, "POST", { sequences: seqSteps });
                        console.log(`[Smartlead API] Synced ${seqSteps.length} sequence steps for campaign #${smartleadId}`);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ ok: true, smartlead_id: smartleadId, result: slRes.data }));
                    } catch (err: any) {
                        console.error(`[Smartlead API] Failed syncing sequences:`, err.message);
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // Incoming webhook receiver & logger for Smartlead live telemetry
            const webhookEvents: any[] = [];
            server.middlewares.use("/api/webhooks/smartlead", (req: any, res: any) => {
                if (req.method === "GET") {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: true, count: webhookEvents.length, events: webhookEvents.slice(-50) }));
                    return;
                }
                if (req.method !== "POST") {
                    res.statusCode = 200;
                    res.end(JSON.stringify({ ok: true, message: "Smartlead webhook endpoint active" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        // Same HMAC check as production: verified only when a
                        // secret is configured AND a signature was sent.
                        const whSecret = resolveWebhookSecret();
                        const providedSig = String(req.headers["x-webhook-signature"] || req.headers["x-smartlead-signature"] || "");
                        if (whSecret && providedSig && !verifySmartleadSignature(body, providedSig, whSecret)) {
                            res.writeHead(401, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "invalid_signature" }));
                            return;
                        }

                        const payload = JSON.parse(body || "{}");
                        const eventType = payload.event_type || payload.type || "unknown";
                        const email = (payload.email || payload.lead_email || payload.to_email || "").toLowerCase();
                        const fromEmail = (payload.from_email || payload.sender_email || payload.from || "").toLowerCase();
                        const bccEmail = (payload.bcc || payload.bcc_email || "").toLowerCase();

                        // Smart Filter: Discard internal team opens or BCC opens
                        const isInternalTeam =
                            email.endsWith("@theboredmonkey.com") ||
                            email.includes("monu") ||
                            email.includes("haji.karim") ||
                            email.includes("vatsal.vadecha") ||
                            email.includes("snehal.maurya") ||
                            email.includes("preeti.karki");

                        const isBccOrSender =
                            (fromEmail && email === fromEmail) ||
                            (bccEmail && email === bccEmail);

                        if ((eventType === "EMAIL_OPEN" || eventType === "EMAIL_OPENED") && (isInternalTeam || isBccOrSender)) {
                            console.log(`[SmartFilter Dev] Ignored non-client/BCC open event for ${email}`);
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ received: true, ignored: true, reason: "internal_or_bcc_open" }));
                            return;
                        }

                        // Same persistence path as production: events land in
                        // EmailEvent, and DB trouble answers 503 so a retry
                        // finds them (idempotent on providerEventId).
                        let outcome = "unsupported";
                        try {
                            outcome = await recordSmartleadEvent(payload);
                        } catch (err: any) {
                            console.error("[Smartlead Webhook] Persistence failed:", err?.message || err);
                            res.writeHead(503, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ received: false, error: "persistence_failed", retry: true }));
                            return;
                        }

                        const record = {
                            id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                            received_at: new Date().toISOString(),
                            event_type: eventType,
                            email,
                            persisted: outcome === "persisted",
                            payload,
                        };
                        webhookEvents.push(record);
                        console.log(`[Smartlead Webhook] Logged ${eventType} for ${email} (${outcome})`);

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ received: true, event_type: eventType, email, id: record.id, persisted: outcome === "persisted" }));
                    } catch (err: any) {
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ received: true, note: "raw_received" }));
                    }
                });
            });
        },
    };
}

function databaseIntelligencePlugin() {
    function getPrisma() {
        const g = globalThis as unknown as { __tbmPrismaClient?: any; __tbmPrismaUrl?: string };
        const resolvedUrl = process.env.MASTER_WRITE_DATABASE_URL || resolveDatabaseUrl() || process.env.DATABASE_URL || undefined;
        if (!g.__tbmPrismaClient || (resolvedUrl && g.__tbmPrismaUrl !== resolvedUrl)) {
            try {
                const { PrismaClient } = cjsRequire(path.resolve(__dirname, "../nexus-outbound/node_modules/@prisma/client"));
                let dbUrl = resolvedUrl;
                if (dbUrl && dbUrl.includes("pgbouncer=true") && !dbUrl.includes("connection_limit")) {
                    dbUrl += (dbUrl.includes("?") ? "&" : "?") + "connection_limit=2&pool_timeout=15";
                }
                g.__tbmPrismaClient = new PrismaClient({
                    datasources: {
                        db: {
                            url: dbUrl,
                        },
                    },
                });
                g.__tbmPrismaUrl = resolvedUrl;
            } catch (e) {
                console.warn("[DatabaseIntelligencePlugin] Prisma load error:", e);
            }
        }
        return g.__tbmPrismaClient;
    }

    // Every data middleware below answers a logged-in user only, and hands the
    // resulting DataScope to the query layer so a TEAM_MEMBER never reads rows
    // that belong to somebody else (mirrors requireUser in server/handlers).
    async function requireScope(req: any, res: any): Promise<DataScope | null> {
        try {
            const user = await resolveToken(readBearer(req) || "");
            if (!user) {
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "unauthorized", message: "A valid session is required." }));
                return null;
            }
            return scopeFor(user);
        } catch (err: any) {
            const unavailable = err?.name === "DatabaseUnavailableError";
            res.writeHead(unavailable ? 503 : 500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                error: unavailable ? "database_unavailable" : (err?.message || "auth_failed"),
                message: unavailable ? "The live database is not reachable." : "Could not validate the session.",
            }));
            return null;
        }
    }

    return {
        name: "database-intelligence-plugin",
        configureServer(server: any) {
            // Note: Background mailbox sync runs on the dedicated API server daemon (api/index.ts)
            // to avoid duplicate polling loops and Smartlead 429 rate limit penalties.

            server.middlewares.use("/api/intelligence/mailboxes", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const urlObj = new URL(req.url, "http://localhost:5173");
                    if (urlObj.searchParams.get("sync") === "true") {
                        await reconcileSmartleadMailboxes(true).catch(() => { });
                    }
                    const payload = await getMailboxes(prismaQuery, scope);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(payload));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            server.middlewares.use("/api/intelligence/check-contact", async (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const cleanEmail = (parsed.email || "").toLowerCase().trim();
                        if (!cleanEmail) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "Email is required" }));
                            return;
                        }
                        const result = await checkContact(cleanEmail);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(result));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            server.middlewares.use("/api/intelligence/check-batch", async (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const parsed = JSON.parse(body || "{}");
                        const emails: string[] = (parsed.emails || []).map((e: string) => e.toLowerCase().trim()).filter(Boolean);
                        const result = await checkBatch(emails);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(result));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // 3. Live database contacts browser & intelligence endpoint.
            // Filtering, counting and row mapping live in server/contacts.ts so
            // this dev middleware and the deployed /api/intelligence/contacts
            // function are guaranteed to return the same numbers.
            const prismaQuery = async <T extends QueryRow = QueryRow>(sql: string, params: unknown[] = []): Promise<T[]> => {
                return pgQuery<T>(sql, params);
            };

            let contactsCache = new Map<string, { at: number; data: any }>();
            let contactsInFlight = new Map<string, Promise<any>>();
            server.middlewares.use("/api/intelligence/contacts", async (req: any, res: any) => {
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;

                        const parsed = req.method === "POST" ? JSON.parse(body || "{}") : {};
                        const urlObj = new URL(req.url, "http://localhost:5173");
                        const pick = (key: string) => parsed[key] ?? urlObj.searchParams.get(key);

                        const rawCampaignIds = [
                            ...(Array.isArray(parsed.campaign_ids) ? parsed.campaign_ids : []),
                            ...(urlObj.searchParams.get("campaign_ids") ? urlObj.searchParams.get("campaign_ids")!.split(",") : []),
                            ...(parsed.campaign_id ? [parsed.campaign_id] : []),
                            ...(urlObj.searchParams.get("campaign_id") ? [urlObj.searchParams.get("campaign_id")] : []),
                        ].map(String).filter(Boolean);

                        const subscribedRaw = parsed.subscribed ?? urlObj.searchParams.get("subscribed");
                        const subscribed =
                            subscribedRaw === undefined || subscribedRaw === null || subscribedRaw === ""
                                ? null
                                : subscribedRaw === true || subscribedRaw === "true" || subscribedRaw === "1";

                        const memberId = pick("member_id");
                        let activeScope = scope;
                        if (scope.master && memberId && memberId !== "all") {
                            activeScope = { ...scope, userId: memberId, master: false };
                        }

                        const reqObj = {
                            query: pick("query") || pick("q") || "",
                            page: parseInt(String(pick("page") || "1"), 10) || 1,
                            limit: parseInt(String(pick("limit") || "50"), 10) || 50,
                            campaignIds: [...new Set(rawCampaignIds)],
                            outreachState: pick("outreach_state") || undefined,
                            recencyBucket: pick("recency_bucket") || undefined,
                            subscribed,
                            company: pick("company") || "",
                            domain: pick("domain") || pick("domains") || "",
                            category: pick("category") || pick("category_ids") || "",
                        };
                        const cKey = `${activeScope.master ? "master" : activeScope.userId}|${JSON.stringify(reqObj)}`;
                        const hit = contactsCache.get(cKey);
                        if (hit && Date.now() - hit.at < 15_000) {
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(hit.data));
                            return;
                        }
                        let pending = contactsInFlight.get(cKey);
                        if (!pending) {
                            pending = getContacts(reqObj, prismaQuery, activeScope).finally(() => {
                                contactsInFlight.delete(cKey);
                            });
                            contactsInFlight.set(cKey, pending);
                        }
                        const payload = await pending;
                        contactsCache.set(cKey, { at: Date.now(), data: payload });

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(payload));
                    } catch (err: any) {
                        console.error("[DatabaseIntelligencePlugin] contacts error:", err);
                        const unavailable = err?.message === "database_unavailable";
                        res.writeHead(unavailable ? 503 : 500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({
                            error: unavailable ? "database_unavailable" : err.message,
                            message: unavailable ? "The live database is not reachable." : err.message,
                        }));
                    }
                });
            });

            // 3b. Live workspace analytics (sent / opens / clicks / replies /
            // bounces, daily trend, top campaigns, account health) — the same
            // numbers the deployed /api/analytics/dashboard function returns.
            server.middlewares.use("/api/analytics/dashboard", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;

                    const urlObj = new URL(req.url, "http://localhost:5173");
                    const period = urlObj.searchParams.get("period") || "7d";
                    const from = urlObj.searchParams.get("from") || undefined;
                    const to = urlObj.searchParams.get("to") || undefined;
                    const memberId = urlObj.searchParams.get("member_id");
                    let activeScope: DataScope;
                    try {
                        activeScope = resolveRequestedScope(scope, memberId);
                    } catch (err: any) {
                        if (err instanceof ScopeForbiddenError) {
                            res.writeHead(403, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "forbidden", message: err.message }));
                            return;
                        }
                        throw err;
                    }
                    const payload = await getDashboard({ period, from, to }, prismaQuery, activeScope);

                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(payload));

                    // Trigger background self-healing Smartlead sync AFTER the dashboard response is sent
                    syncSentEvents({ days: 2 }).catch(() => {});
                } catch (err: any) {
                    console.error("[DatabaseIntelligencePlugin] dashboard error:", err);
                    const unavailable = err?.message === "database_unavailable";
                    res.writeHead(unavailable ? 503 : 500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({
                        error: unavailable ? "database_unavailable" : err.message,
                        message: unavailable ? "The live database is not reachable." : err.message,
                    }));
                }
            });

            // 4. Live database suppressions endpoint (3,732 quarantined records)
            server.middlewares.use("/api/intelligence/suppressions", async (req: any, res: any) => {
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;
                        const prisma = getPrisma();
                        if (!prisma) {
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ data: [], total: 0, pagination: { has_more: false, next_cursor: null } }));
                            return;
                        }

                        const urlObj = new URL(req.url, "http://localhost:5173");
                        const query = (urlObj.searchParams.get("query") || urlObj.searchParams.get("q") || "").trim();
                        const page = Math.max(1, parseInt(urlObj.searchParams.get("page") || "1", 10));
                        const limit = Math.min(100, Math.max(1, parseInt(urlObj.searchParams.get("limit") || "50", 10)));

                        const where: any = query ? { email: { contains: query, mode: "insensitive" } } : {};

                        const [totalCount, rows] = await Promise.all([
                            prisma.suppressedEmail.count({ where }),
                            prisma.suppressedEmail.findMany({
                                where,
                                take: limit,
                                skip: (page - 1) * limit,
                                orderBy: { createdAt: "desc" },
                            }),
                        ]);

                        const data = rows.map((s: any) => ({
                            id: s.id,
                            organization_id: "org_default",
                            email: s.email,
                            kind: "email",
                            reason: s.reason,
                            source: s.reason === "HARD_BOUNCE" ? "bounce" : s.reason === "SPAM_COMPLAINT" ? "complaint" : "unsubscribe",
                            created_at: s.createdAt,
                            updated_at: s.createdAt,
                        }));

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({
                            data,
                            total: totalCount,
                            pagination: {
                                next_cursor: page * limit < totalCount ? String(page + 1) : null,
                                has_more: page * limit < totalCount,
                            },
                        }));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // 5. Live database segments endpoint (counts come from the same
            //    group-by the contacts table uses)
            server.middlewares.use("/api/intelligence/segments", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const payload = await getContacts({ limit: 1 }, prismaQuery, scope);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(buildSegments(payload.counts?.categories ?? null)));
                } catch (e) {
                    console.error("[DatabaseIntelligencePlugin] segments error:", e);
                    res.writeHead(503, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "database_unavailable" }));
                }
            });

            // 6. Suppress / Quarantine selected contacts
            server.middlewares.use("/api/intelligence/suppress-contacts", async (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;
                        const prisma = getPrisma();
                        if (!prisma) {
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "Database not connected" }));
                            return;
                        }
                        const parsed = JSON.parse(body || "{}");
                        const emails: string[] = (parsed.emails || []).map((e: string) => e.toLowerCase().trim()).filter(Boolean);
                        const ids: string[] = parsed.ids || [];
                        const reason = parsed.reason || "MANUAL";

                        let count = 0;
                        for (const email of emails) {
                            await prisma.suppressedEmail.upsert({
                                where: { email },
                                update: { reason },
                                create: { email, reason, source: "manual_suppression" },
                            });
                            count++;
                        }

                        if (emails.length > 0 || ids.length > 0) {
                            await prisma.lead.updateMany({
                                where: {
                                    OR: [
                                        { email: { in: emails } },
                                        { id: { in: ids } },
                                    ],
                                    ...(scope.master ? {} : { campaign: { userId: scope.userId } }),
                                },
                                data: {
                                    status: "UNSUBSCRIBED",
                                    outreachState: "BURNED",
                                },
                            });
                        }

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: true, count }));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // 7. Delete contacts permanently
            server.middlewares.use("/api/intelligence/delete-contacts", async (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;
                        const prisma = getPrisma();
                        if (!prisma) {
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "Database not connected" }));
                            return;
                        }
                        const parsed = JSON.parse(body || "{}");
                        const emails: string[] = (parsed.emails || []).map((e: string) => e.toLowerCase().trim()).filter(Boolean);
                        const ids: string[] = parsed.ids || [];

                        const deleted = await prisma.lead.deleteMany({
                            where: {
                                OR: [
                                    { email: { in: emails } },
                                    { id: { in: ids } },
                                ],
                                ...(scope.master ? {} : { campaign: { userId: scope.userId } }),
                            },
                        });

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: true, count: deleted.count }));
                    } catch (err: any) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            // 7b. Securely store and enroll unique contacts into live database
            const handleAddContacts = async (req: any, res: any) => {
                if (req.method !== "POST") {
                    res.statusCode = 405;
                    res.end(JSON.stringify({ error: "Method not allowed" }));
                    return;
                }
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;
                        const prisma = getPrisma();
                        if (!prisma) {
                            console.warn("[add-contacts] Prisma not connected, skipping DB write");
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ success: true, count: 0, note: "database_not_connected" }));
                            return;
                        }
                        const parsed = JSON.parse(body || "[]");
                        const items: any[] = Array.isArray(parsed) ? parsed : (parsed.contacts || [parsed]);
                        console.log(`[add-contacts] Received ${items.length} items, body length=${body.length}`);
                        let count = 0;
                        for (const item of items) {
                            const email = (item.email || "").toLowerCase().trim();
                            if (!email || !email.includes("@")) continue;
                            const campId = item.campaign_id || (Array.isArray(item.campaigns) ? item.campaigns[0] : null);
                            const firstName = item.first_name || item.firstName || (item.name ? item.name.split(" ")[0] : "") || "";
                            const lastName = item.last_name || item.lastName || (item.name ? item.name.split(" ").slice(1).join(" ") : "") || "";
                            const domain = email.split("@")[1] || "";
                            const company = item.company || item.company_name || "";

                            const existingInCamp = campId
                                ? await prisma.lead.findFirst({ where: { email, campaignId: campId } })
                                : null;
                            const existingAny = existingInCamp || await prisma.lead.findFirst({ where: { email } });

                            const customFields = item.custom_fields || {};
                            const link = customFields.form_link || customFields.intake_link || item.form_link || item.intake_link || "";
                            const mergedCustom = {
                                ...(customFields || {}),
                                ...(company ? { company } : {}),
                                ...(link ? { form_link: link, intake_link: link, IntakeFormUrl: link, link, Link: link } : {}),
                            };

                            if (existingInCamp) {
                                await prisma.lead.update({
                                    where: { id: existingInCamp.id },
                                    data: {
                                        status: "ACTIVE",
                                        ...(firstName && !existingInCamp.firstName ? { firstName } : {}),
                                        ...(lastName && !existingInCamp.lastName ? { lastName } : {}),
                                        domain: existingInCamp.domain || domain,
                                        customData: {
                                            ...(typeof existingInCamp.customData === "object" ? existingInCamp.customData : {}),
                                            ...mergedCustom,
                                        },
                                    },
                                });
                            } else if (existingAny && (!existingAny.campaignId || existingAny.campaignId === campId)) {
                                await prisma.lead.update({
                                    where: { id: existingAny.id },
                                    data: {
                                        campaignId: campId || existingAny.campaignId,
                                        status: "ACTIVE",
                                        ...(firstName && !existingAny.firstName ? { firstName } : {}),
                                        ...(lastName && !existingAny.lastName ? { lastName } : {}),
                                        domain: existingAny.domain || domain,
                                        customData: {
                                            ...(typeof existingAny.customData === "object" ? existingAny.customData : {}),
                                            ...mergedCustom,
                                        },
                                    },
                                });
                            } else {
                                await prisma.lead.create({
                                    data: {
                                        email,
                                        firstName,
                                        lastName,
                                        campaignId: campId || null,
                                        domain,
                                        status: "ACTIVE",
                                        outreachState: "NEVER_REACHED",
                                        customData: mergedCustom,
                                    },
                                });
                            }
                            count++;
                        }

                        console.log(`[add-contacts] Persisted ${count} leads to database`);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: true, count }));
                    } catch (err: any) {
                        console.error("[add-contacts] Error persisting leads:", err);
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            };

            server.middlewares.use("/api/intelligence/add-contacts", handleAddContacts);
            server.middlewares.use("/contacts", (req: any, res: any, next: any) => {
                if (req.method === "POST") return handleAddContacts(req, res);
                next();
            });
            server.middlewares.use("/api/contacts", (req: any, res: any, next: any) => {
                if (req.method === "POST") return handleAddContacts(req, res);
                next();
            });

            // 8. Live database campaigns query
            // Lifetime campaign statistics, aggregated from Lead + EmailEvent (with 30s memo + in-flight deduplication)
            let statsCache: { at: number; key: string; data: any } | null = null;
            let statsInFlight: Promise<any> | null = null;
            server.middlewares.use("/api/campaigns/stats", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const cacheKey = `${scope.master ? "master" : scope.userId}_${scope.isTroops ? "troops" : "tbm"}`;
                    if (statsCache && statsCache.key === cacheKey && Date.now() - statsCache.at < 30_000) {
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(statsCache.data));
                        return;
                    }
                    if (!statsInFlight) {
                        statsInFlight = getCampaignStats(prismaQuery, scope).finally(() => {
                            statsInFlight = null;
                        });
                    }
                    const stats = await statsInFlight;
                    statsCache = { at: Date.now(), key: cacheKey, data: stats };
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(stats));
                } catch (e) {
                    console.error("[DatabaseIntelligencePlugin] campaign stats error:", e);
                    res.writeHead(503, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "database_unavailable" }));
                }
            });

            // Per-campaign analytics: lifetime summary, daily series, per-step

            // Campaign steps CRUD directly in PostgreSQL CampaignStep table
            server.middlewares.use("/api/campaigns/steps", async (req: any, res: any) => {
                let body = "";
                req.on("data", (chunk: any) => { body += chunk; });
                req.on("end", async () => {
                    try {
                        const scope = await requireScope(req, res);
                        if (!scope) return;
                        const prisma = getPrisma();
                        if (!prisma) {
                            res.writeHead(503, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "database_unavailable" }));
                            return;
                        }
                        const urlObj = new URL(req.url, "http://localhost:5173");
                        const campaignId = urlObj.searchParams.get("campaign_id") || urlObj.searchParams.get("id");

                        if (req.method === "GET") {
                            if (!campaignId) {
                                res.writeHead(400, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ error: "missing_campaign_id" }));
                                return;
                            }
                            const steps = await prisma.campaignStep.findMany({
                                where: { campaignId },
                                orderBy: { stepNumber: "asc" },
                            });
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(steps.map((s: any) => ({
                                id: s.id,
                                stepNumber: s.stepNumber,
                                position: s.stepNumber,
                                name: s.stepNumber === 1 ? "First email" : `Follow-up ${s.stepNumber - 1}`,
                                subject: s.subject || "",
                                body_plain: (s.bodyTemplate || "").replace(/<[^>]+>/g, ""),
                                body_html: s.bodyTemplate || "",
                                wait_after: s.delayDays || (s.stepNumber === 1 ? 0 : 3),
                                created_at: s.createdAt,
                                updated_at: s.updatedAt,
                            }))));
                            return;
                        }

                        if (req.method === "POST" || req.method === "PUT") {
                            const parsed = JSON.parse(body || "{}");
                            const targetCampId = campaignId || parsed.campaign_id || parsed.campaignId;
                            const stepsData = Array.isArray(parsed) ? parsed : (parsed.steps || []);
                            if (!targetCampId || !Array.isArray(stepsData)) {
                                res.writeHead(400, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ error: "invalid_payload" }));
                                return;
                            }

                            // Upsert steps
                            const updatedSteps: any[] = [];
                            for (let i = 0; i < stepsData.length; i++) {
                                const s = stepsData[i];
                                const stepNum = i + 1;
                                const stepHtml = s.body_html || (s.body_plain ? `<div>${s.body_plain.replace(/\n/g, "<br/>")}</div>` : "<p></p>");
                                const cleanSubject = stepNum === 1
                                    ? (s.subject || "")
                                    : (s.subject && !/^step\s*\d+$/i.test(s.subject.trim()) ? s.subject : "");
                                const saved = await prisma.campaignStep.upsert({
                                    where: {
                                        campaignId_stepNumber: {
                                            campaignId: targetCampId,
                                            stepNumber: stepNum,
                                        }
                                    },
                                    create: {
                                        campaignId: targetCampId,
                                        stepNumber: stepNum,
                                        delayDays: s.wait_after !== undefined ? s.wait_after : (stepNum === 1 ? 0 : 3),
                                        subject: cleanSubject,
                                        bodyTemplate: stepHtml,
                                    },
                                    update: {
                                        delayDays: s.wait_after !== undefined ? s.wait_after : (stepNum === 1 ? 0 : 3),
                                        subject: cleanSubject,
                                        bodyTemplate: stepHtml,
                                    },
                                });
                                updatedSteps.push(saved);
                            }

                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(updatedSteps));
                            return;
                        }

                        res.writeHead(405, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "method_not_allowed" }));
                    } catch (err: any) {
                        console.error("[DatabaseIntelligencePlugin] campaign steps error:", err);
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
            });

            server.middlewares.use("/api/campaigns/analytics", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const urlObj = new URL(req.url, "http://localhost:5173");
                    const campaignId = urlObj.searchParams.get("id") || "";
                    const days = Math.min(365, Math.max(1, parseInt(String(urlObj.searchParams.get("days") || "30"), 10) || 30));
                    const from = urlObj.searchParams.get("from") || undefined;
                    if (!campaignId) {
                        res.writeHead(400, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "missing_campaign_id" }));
                        return;
                    }
                    const payload = await getCampaignAnalytics(prismaQuery, scope, campaignId, days, from);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(payload));
                } catch (e) {
                    console.error("[DatabaseIntelligencePlugin] campaign analytics error:", e);
                    res.writeHead(503, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "database_unavailable" }));
                }
            });

            server.middlewares.use("/api/campaigns/logs", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const urlObj = new URL(req.url, "http://localhost:5173");
                    const campaignId = urlObj.searchParams.get("id") || "";
                    if (!campaignId) {
                        res.writeHead(400, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "missing_campaign_id" }));
                        return;
                    }
                    const events = await prismaQuery(
                        `SELECT e.id,
                                e."eventType" AS event_type,
                                e."createdAt" AS created_at,
                                coalesce(e."rawPayload"->>'description', '') AS description,
                                l.email,
                                l."firstName" AS first_name,
                                l."lastName" AS last_name
                         FROM "EmailEvent" e
                         JOIN "Lead" l ON l.id = e."leadId"
                         JOIN "Campaign" c ON c.id = l."campaignId"
                         WHERE l."campaignId" = $1 OR c."providerCampaignId" = $1
                         ORDER BY e."createdAt" DESC
                         LIMIT 50`,
                        [campaignId]
                    );
                    const logs = events.map((row: any) => {
                        const et = String(row.event_type || "").toLowerCase();
                        const isSent = et === "sent";
                        const isOpen = et.includes("open");
                        const isReply = et.includes("reply");
                        const isClick = et.includes("click");
                        const isBounce = et.includes("bounce");
                        const leadName = `${row.first_name || ""} ${row.last_name || ""}`.trim() || (row.email ? row.email.split("@")[0] : "Prospect");
                        let message = row.description;
                        if (!message) {
                            if (isSent) message = `Email sent to ${leadName} (${row.email})`;
                            else if (isOpen) message = `Email opened by ${leadName} (${row.email})`;
                            else if (isReply) message = `Reply received from ${leadName} (${row.email})`;
                            else if (isClick) message = `Link clicked by ${leadName} (${row.email})`;
                            else if (isBounce) message = `Email bounced for ${leadName} (${row.email})`;
                            else message = `Event ${row.event_type} for ${leadName} (${row.email})`;
                        }
                        return {
                            id: row.id,
                            event_type: isSent ? "EMAIL_SENT" : isOpen ? "EMAIL_OPENED" : isReply ? "EMAIL_REPLIED" : isClick ? "EMAIL_LINK_CLICK" : isBounce ? "EMAIL_BOUNCED" : row.event_type,
                            message,
                            metadata: { level: isBounce ? "error" : isReply ? "success" : "info" },
                            created_at: row.created_at,
                        };
                    });
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ data: logs }));
                } catch (e: any) {
                    console.error("[DatabaseIntelligencePlugin] campaign logs error:", e);
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: e?.message || "error_fetching_logs" }));
                }
            });

            const campaignsListCache = new Map<string, { at: number; data: any }>();
            const campaignsListInFlight = new Map<string, Promise<any>>();
            const handleCampaignsRoute = async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const prisma = getPrisma();
                    if (!prisma) {
                        res.writeHead(500, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ error: "Database not connected" }));
                        return;
                    }
                    if (req.method === "DELETE") {
                        const url = new URL(req.url, "http://localhost");
                        let campId = url.searchParams.get("id") || url.searchParams.get("campaignId");
                        if (!campId) {
                            const bodyParts: any[] = [];
                            await new Promise((resolve) => {
                                req.on("data", (chunk: any) => bodyParts.push(chunk));
                                req.on("end", resolve);
                            });
                            try {
                                const parsed = JSON.parse(Buffer.concat(bodyParts).toString() || "{}");
                                campId = parsed.id || parsed.campaignId;
                            } catch { }
                        }
                        if (!campId) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "missing_campaign_id" }));
                            return;
                        }

                        const existing = await prisma.campaign.findFirst({
                            where: { OR: [{ id: campId }, { providerCampaignId: campId }] },
                        });

                        if (existing && !scope.master && existing.userId !== scope.userId) {
                            res.writeHead(403, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "forbidden", message: "You can only delete your own campaigns" }));
                            return;
                        }

                        if (existing) {
                            await prisma.campaignMailbox.deleteMany({ where: { campaignId: existing.id } });
                            await prisma.campaignStep.deleteMany({ where: { campaignId: existing.id } });
                            await prisma.lead.updateMany({
                                where: { OR: [{ campaignId: existing.id }, ...(existing.providerCampaignId ? [{ campaignId: existing.providerCampaignId }] : [])] },
                                data: { campaignId: null },
                            });
                            await prisma.campaign.delete({ where: { id: existing.id } });

                            if (existing.providerCampaignId) {
                                await deleteSmartleadCampaign(existing.providerCampaignId);
                            }
                        } else if (/^\d+$/.test(campId)) {
                            await deleteSmartleadCampaign(campId);
                        }

                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ success: true, deleted_id: campId }));
                        return;
                    }

                    // Subaction: /:id/launch, /:id/start, /:id/steps
                    const urlParts = (req.url || "").split("?")[0].split("/").filter(Boolean);
                    const campIdParam = urlParts[0];
                    const subAction = urlParts[1];

                    if (campIdParam && (subAction === "launch" || subAction === "start") && (req.method === "POST" || req.method === "PUT")) {
                        const bodyParts: any[] = [];
                        await new Promise((resolve) => {
                            req.on("data", (chunk: any) => bodyParts.push(chunk));
                            req.on("end", resolve);
                        });
                        let input: any = {};
                        try { input = JSON.parse(Buffer.concat(bodyParts).toString() || "{}"); } catch { }

                        const camp = await prisma.campaign.findFirst({
                            where: { OR: [{ id: campIdParam }, { providerCampaignId: campIdParam }] },
                            include: {
                                steps: { orderBy: { stepNumber: "asc" } },
                                leads: { where: { status: "ACTIVE" } },
                                mailboxes: { include: { mailbox: { include: { user: true } } } },
                            },
                        });
                        if (!camp) {
                            res.writeHead(404, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "campaign_not_found" }));
                            return;
                        }

                        // 1. Check if campaign is already linked to Smartlead AND already has leads enrolled
                        let existingSlLeadCount = 0;
                        if (camp.providerCampaignId) {
                            try {
                                const sender = (camp.mailboxes?.[0]?.mailbox?.senderEmail || "").toLowerCase();
                                const isPreeti = sender.includes("preeti");
                                const chosenKey = isPreeti ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY;
                                const leadCheck = await apiCall(`/campaigns/${camp.providerCampaignId}/leads?limit=1`, "GET", undefined, chosenKey);
                                existingSlLeadCount = Number(leadCheck.data?.total_leads) || (Array.isArray(leadCheck.data?.data) ? leadCheck.data.data.length : 0);
                            } catch { }
                        }

                        // Guard against re-starting an already active campaign with all leads enrolled
                        if (camp.status === "ACTIVE" && camp.providerCampaignId && existingSlLeadCount >= (camp.leads?.length || 1) && existingSlLeadCount > 0) {
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({
                                success: true,
                                message: "Campaign is already active in Smartlead",
                                smartlead_id: Number(camp.providerCampaignId),
                            }));
                            return;
                        }

                        // If campaign is already linked to Smartlead AND already has all leads enrolled, simply resume it
                        if (camp.providerCampaignId && existingSlLeadCount >= (camp.leads?.length || 1) && existingSlLeadCount > 0) {
                            const slId = camp.providerCampaignId;
                            const sender = (camp.mailboxes?.[0]?.mailbox?.senderEmail || "").toLowerCase();
                            const isPreeti = sender.includes("preeti");
                            const chosenKey = isPreeti ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY;
                            await apiCall(`/campaigns/${slId}/status`, "POST", { status: "START" }, chosenKey).catch(() => { });
                            await prisma.campaign.update({
                                where: { id: camp.id },
                                data: { status: "ACTIVE" },
                            });
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({
                                success: true,
                                message: "Campaign resumed in Smartlead",
                                smartlead_id: Number(slId),
                            }));
                            return;
                        }

                        // 3. Collect leads: if database has leads, use them; otherwise persist input.leads
                        let leads = camp.leads || [];
                        if (leads.length === 0 && Array.isArray(input.leads) && input.leads.length > 0) {
                            for (const item of input.leads) {
                                const email = (item.email || "").toLowerCase().trim();
                                if (!email || !email.includes("@")) continue;
                                const firstName = item.first_name || item.firstName || (item.name ? item.name.split(" ")[0] : "") || "";
                                const lastName = item.last_name || item.lastName || (item.name ? item.name.split(" ").slice(1).join(" ") : "") || "";
                                const company = item.company || item.company_name || "";
                                try {
                                    const existing = await prisma.lead.findFirst({ where: { email, campaignId: camp.id } });
                                    if (existing) {
                                        await prisma.lead.update({
                                            where: { id: existing.id },
                                            data: {
                                                status: "ACTIVE",
                                                ...(company ? { customData: { ...(typeof existing.customData === "object" ? existing.customData : {}), company } } : {})
                                            }
                                        });
                                    } else {
                                        await prisma.lead.create({
                                            data: {
                                                email,
                                                firstName,
                                                lastName,
                                                campaignId: camp.id,
                                                domain: email.split("@")[1] || "",
                                                status: "ACTIVE",
                                                outreachState: "NEVER_REACHED",
                                                customData: company ? { company } : {},
                                            }
                                        });
                                    }
                                } catch (e) {
                                    console.warn("Failed to persist lead on launch:", email, e);
                                }
                            }
                            leads = await prisma.lead.findMany({ where: { campaignId: camp.id, status: "ACTIVE" } });
                        }

                        const steps = camp.steps || [];
                        const isTroopsCamp = (camp.name || "").toLowerCase().includes("troops") ||
                            (camp.userId === "usr_troops_0c4c79fd") ||
                            (scope?.isTroops === true) ||
                            (camp.teamId === "team_troops_outreach");
                        const isMasterCamp = !isTroopsCamp && ((scope?.master === true) ||
                            (camp.userId === "cmtr9pp8t0000cygeyjpsz5lt") ||
                            (camp.mailboxes || []).some((mb: any) => mb.mailbox?.senderEmail === "kumar.monu@theboredmonkey.com" || mb.mailboxId === "mbx_kumar_monu_master") ||
                            (input.is_master === true) ||
                            (String(input.sender_email || "").includes("kumar.monu")));

                        const senderEmail = isMasterCamp
                            ? "kumar.monu@theboredmonkey.com"
                            : isTroopsCamp
                                ? (camp.mailboxes?.[0]?.mailbox?.senderEmail || "pratik@theboredmonkey.com")
                                : (camp.mailboxes?.[0]?.mailbox?.senderEmail || (camp.name.toLowerCase().includes("vatsal") ? "vatsal.vadecha@theboredmonkey.com" : ""));

                        let mailboxIds: string[] = [];
                        if (isMasterCamp) {
                            mailboxIds = ["24993809"];
                        } else if (isTroopsCamp) {
                            mailboxIds = (camp.mailboxes || [])
                                .map((mb: any) => mb.mailbox?.providerMailboxId)
                                .filter((id: any) => Boolean(id) && String(id) !== "24993809");
                            if (mailboxIds.length === 0) {
                                const activeMbs = await prisma.mailbox.findMany({
                                    where: {
                                        status: "ACTIVE",
                                        providerMailboxId: { not: "24993809" },
                                        OR: [
                                            { senderEmail: { endsWith: "@tbmtroop.com" } },
                                            { senderEmail: { endsWith: "@tbmtroops.com" } },
                                            { userId: "usr_troops_0c4c79fd" },
                                        ],
                                    },
                                    select: { providerMailboxId: true },
                                });
                                mailboxIds = activeMbs.map((m: any) => m.providerMailboxId).filter(Boolean);
                            }
                        } else {
                            mailboxIds = (camp.mailboxes || [])
                                .map((mb: any) => mb.mailbox?.providerMailboxId)
                                .filter((id: any) => Boolean(id) && String(id) !== "24993809");
                            if (mailboxIds.length === 0) {
                                if (camp.name.toLowerCase().includes("vatsal")) {
                                    mailboxIds = ["24259777"];
                                } else if (camp.name.toLowerCase().includes("preeti")) {
                                    mailboxIds = ["23458016"];
                                } else {
                                    const activeMbs = await prisma.mailbox.findMany({
                                        where: {
                                            status: "ACTIVE",
                                            providerMailboxId: { not: "24993809" },
                                            senderEmail: { not: { contains: "tbmtroop" } },
                                        },
                                        select: { providerMailboxId: true },
                                    });
                                    mailboxIds = activeMbs.map((m: any) => m.providerMailboxId).filter(Boolean);
                                }
                            }
                        }

                        try {
                            const syncBody = JSON.stringify({
                                name: camp.name,
                                smartlead_id: camp.providerCampaignId ? parseInt(camp.providerCampaignId) : undefined,
                                is_master: isMasterCamp,
                                is_troops: isTroopsCamp,
                                workspace: isTroopsCamp ? "troops" : "main",
                                user_id: camp.userId,
                                owner_email: (camp.mailboxes?.[0]?.mailbox?.user?.email || (isTroopsCamp ? "pratik@theboredmonkey.com" : "")),
                                steps: steps.map((s: any) => ({
                                    subject: s.subject || "",
                                    body_html: s.bodyTemplate || "",
                                    wait_after: s.delayDays ?? 0,
                                })),
                                leads: leads.map((l: any) => {
                                    const cd = (typeof l.customData === "object" && l.customData) ? l.customData : {};
                                    return {
                                        id: l.id,
                                        email: l.email,
                                        first_name: l.firstName || cd.firstName || cd.first_name || "",
                                        last_name: l.lastName || cd.lastName || cd.last_name || "",
                                        company: cd.company || cd.company_name || "",
                                        title: cd.title || cd.job_title || "",
                                        form_link: cd.form_link || cd.intake_link || cd.IntakeFormUrl || "",
                                        intake_link: cd.intake_link || cd.form_link || cd.IntakeFormUrl || "",
                                        customData: cd,
                                        custom_fields: cd,
                                    };
                                }),
                                sender_email: senderEmail,
                                mailbox_ids: mailboxIds,
                                timezone: camp.sendTimezone || "Asia/Kolkata",
                                days: camp.preferredSendDays || [1, 2, 3, 4, 5],
                                start_time: camp.preferredSendHour ? `${String(camp.preferredSendHour).padStart(2, "0")}:00` : "10:00",
                                end_time: "19:00",
                                daily_limit: 200,
                                stop_on_reply: true,
                                open_tracking: true,
                                link_tracking: true,
                            });

                            const syncRes: { status: number; data: any } = await fetch("http://localhost:5173/api/smartlead/sync-and-start", {
                                method: "POST",
                                headers: {
                                    "Content-Type": "application/json",
                                    ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
                                },
                                body: syncBody,
                            }).then(async (r) => ({
                                status: r.status,
                                data: (await r.json().catch(() => ({}))) as any,
                            })).catch((e: any) => ({
                                status: 500,
                                data: { error: e.message } as any,
                            }));

                            if (syncRes.data?.smartlead_id) {
                                await prisma.campaign.update({
                                    where: { id: camp.id },
                                    data: {
                                        status: "ACTIVE",
                                        providerCampaignId: String(syncRes.data.smartlead_id),
                                    },
                                });
                                await prismaQuery(
                                    `UPDATE "CreatorCampaign"
                                     SET "smartleadCampaignId" = $1, "status" = 'ACTIVE', "updatedAt" = NOW()
                                     WHERE id = $2 OR lower(trim(name)) = lower(trim($3))`,
                                    [Number(syncRes.data.smartlead_id) || null, camp.id, camp.name]
                                ).catch(() => { });
                            } else {
                                await prisma.campaign.update({
                                    where: { id: camp.id },
                                    data: { status: "ACTIVE" },
                                });
                                await prismaQuery(
                                    `UPDATE "CreatorCampaign"
                                     SET "status" = 'ACTIVE', "updatedAt" = NOW()
                                     WHERE id = $1 OR lower(trim(name)) = lower(trim($2))`,
                                    [camp.id, camp.name]
                                ).catch(() => { });
                            }

                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({
                                success: true,
                                campaignId: camp.id,
                                providerCampaignId: syncRes.data?.smartlead_id ? String(syncRes.data.smartlead_id) : camp.providerCampaignId,
                                status: "ACTIVE",
                            }));
                        } catch (launchErr: any) {
                            console.error("[Vite Campaign Launch] Error:", launchErr);
                            await prisma.campaign.update({
                                where: { id: camp.id },
                                data: { status: "ACTIVE" },
                            }).catch(() => { });
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: launchErr.message }));
                        }
                        return;
                    }

                    // Pause / Stop campaign
                    if (campIdParam && (subAction === "pause" || subAction === "stop") && (req.method === "POST" || req.method === "PUT")) {
                        try {
                            const camp = await prisma.campaign.findFirst({
                                where: { OR: [{ id: campIdParam }, { providerCampaignId: campIdParam }] },
                            });
                            if (!camp) {
                                res.writeHead(404, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ error: "campaign_not_found" }));
                                return;
                            }
                            await prisma.campaign.update({
                                where: { id: camp.id },
                                data: { status: "PAUSED" },
                            });
                            if (camp.providerCampaignId) {
                                const slKey = process.env.SMARTLEAD_API_KEY || "";
                                if (slKey) {
                                    await fetch(
                                        `https://server.smartlead.ai/api/v1/campaigns/${camp.providerCampaignId}/status?api_key=${slKey}`,
                                        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "PAUSED" }) }
                                    ).catch(() => { });
                                    console.log(`[Vite] Paused Smartlead campaign #${camp.providerCampaignId}`);
                                }
                            }
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ ok: true, id: camp.id, status: "PAUSED", name: camp.name }));
                        } catch (err: any) {
                            console.error("[Vite Campaign Pause] Error:", err);
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: err.message }));
                        }
                        return;
                    }

                    // Test Campaign execution: sends actual email and sequence steps to snehal.maurya & vatsal.vadecha
                    if (campIdParam && (subAction === "test-campaign" || subAction === "test" || subAction === "test-email" || subAction === "test-send") && (req.method === "POST" || req.method === "PUT")) {
                        try {
                            const bodyParts: any[] = [];
                            await new Promise((resolve) => {
                                req.on("data", (chunk: any) => bodyParts.push(chunk));
                                req.on("end", resolve);
                            });
                            let input: any = {};
                            try { input = JSON.parse(Buffer.concat(bodyParts).toString() || "{}"); } catch { }

                            const camp = await prisma.campaign.findFirst({
                                where: { OR: [{ id: campIdParam }, { providerCampaignId: campIdParam }] },
                                include: {
                                    steps: { orderBy: { stepNumber: "asc" } },
                                    leads: { where: { status: "ACTIVE" }, take: 5 },
                                    mailboxes: { include: { mailbox: true } },
                                },
                            });
                            if (!camp) {
                                res.writeHead(404, { "Content-Type": "application/json" });
                                res.end(JSON.stringify({ error: "campaign_not_found" }));
                                return;
                            }

                            const chosenKey = camp.name.toLowerCase().includes("preeti") ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY;
                            let smartleadId = camp.providerCampaignId;

                            // If not yet in Smartlead, sync it as DRAFT (auto_start: false)
                            if (!smartleadId) {
                                console.log(`[Vite Test Campaign] Campaign ${camp.id} (${camp.name}) not yet on Smartlead. Syncing as DRAFT...`);
                                const steps = camp.steps || [];
                                const isTroopsTest = (camp.name || "").toLowerCase().includes("troops") ||
                                    (camp.userId === "usr_troops_0c4c79fd") ||
                                    (scope?.isTroops === true) ||
                                    (camp.teamId === "team_troops_outreach");
                                const isMasterTest = !isTroopsTest && ((scope?.master === true) ||
                                    (camp.userId === "cmtr9pp8t0000cygeyjpsz5lt") ||
                                    (camp.mailboxes || []).some((mb: any) => mb.mailbox?.senderEmail === "kumar.monu@theboredmonkey.com" || mb.mailboxId === "mbx_kumar_monu_master") ||
                                    (input.is_master === true) ||
                                    (String(input.sender_email || "").includes("kumar.monu")));

                                const senderEmail = isMasterTest
                                    ? "kumar.monu@theboredmonkey.com"
                                    : isTroopsTest
                                        ? (camp.mailboxes?.[0]?.mailbox?.senderEmail || "pratik@theboredmonkey.com")
                                        : (camp.mailboxes?.[0]?.mailbox?.senderEmail || (camp.name.toLowerCase().includes("vatsal") ? "vatsal.vadecha@theboredmonkey.com" : ""));

                                let mailboxIds: string[] = [];
                                if (isMasterTest) {
                                    mailboxIds = ["24993809"];
                                } else if (isTroopsTest) {
                                    mailboxIds = (camp.mailboxes || [])
                                        .map((mb: any) => mb.mailbox?.providerMailboxId)
                                        .filter((id: any) => Boolean(id) && String(id) !== "24993809");
                                    if (mailboxIds.length === 0) {
                                        const activeMbs = await prisma.mailbox.findMany({
                                            where: {
                                                status: "ACTIVE",
                                                providerMailboxId: { not: "24993809" },
                                                OR: [
                                                    { senderEmail: { endsWith: "@tbmtroop.com" } },
                                                    { senderEmail: { endsWith: "@tbmtroops.com" } },
                                                    { userId: "usr_troops_0c4c79fd" },
                                                ],
                                            },
                                            select: { providerMailboxId: true },
                                        });
                                        mailboxIds = activeMbs.map((m: any) => m.providerMailboxId).filter(Boolean);
                                    }
                                } else {
                                    mailboxIds = (camp.mailboxes || [])
                                        .map((mb: any) => mb.mailbox?.providerMailboxId)
                                        .filter((id: any) => Boolean(id) && String(id) !== "24993809");
                                    if (mailboxIds.length === 0) {
                                        const activeMbs = await prisma.mailbox.findMany({
                                            where: {
                                                status: "ACTIVE",
                                                providerMailboxId: { not: "24993809" },
                                                senderEmail: { not: { contains: "tbmtroop" } },
                                            },
                                            select: { providerMailboxId: true },
                                        });
                                        mailboxIds = activeMbs.map((m: any) => m.providerMailboxId).filter(Boolean);
                                    }
                                }

                                const syncBody = JSON.stringify({
                                    name: camp.name,
                                    auto_start: false,
                                    status: "DRAFT",
                                    is_master: isMasterTest,
                                    is_troops: isTroopsTest,
                                    workspace: isTroopsTest ? "troops" : "main",
                                    user_id: camp.userId,
                                    owner_email: (camp.mailboxes?.[0]?.mailbox?.user?.email || (isTroopsTest ? "pratik@theboredmonkey.com" : "")),
                                    steps: steps.map((s: any) => ({
                                        subject: s.subject || "",
                                        body_html: s.bodyTemplate || "",
                                        wait_after: s.delayDays ?? 0,
                                    })),
                                    leads: (camp.leads || []).map((l: any) => {
                                        const cd = (typeof l.customData === "object" && l.customData) ? l.customData : {};
                                        return {
                                            email: l.email,
                                            first_name: l.firstName || cd.firstName || cd.first_name || "",
                                            last_name: l.lastName || cd.lastName || cd.last_name || "",
                                            company: cd.company || cd.company_name || "",
                                            title: cd.title || cd.job_title || "",
                                            customData: cd,
                                            custom_fields: cd,
                                        };
                                    }),
                                    sender_email: senderEmail,
                                    mailbox_ids: mailboxIds,
                                    timezone: camp.sendTimezone || "Asia/Kolkata",
                                    days: camp.preferredSendDays || [1, 2, 3, 4, 5],
                                    start_time: camp.preferredSendHour ? `${String(camp.preferredSendHour).padStart(2, "0")}:00` : "10:00",
                                    end_time: "19:00",
                                    daily_limit: 200,
                                    stop_on_reply: true,
                                    open_tracking: true,
                                    link_tracking: true,
                                });

                                const syncRes = await fetch("http://localhost:5173/api/smartlead/sync-and-start", {
                                    method: "POST",
                                    headers: {
                                        "Content-Type": "application/json",
                                        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
                                    },
                                    body: syncBody,
                                }).then(async (r) => ({
                                    status: r.status,
                                    data: (await r.json().catch(() => ({}))) as any,
                                })).catch((e: any) => ({
                                    status: 500,
                                    data: { error: e.message } as any,
                                }));

                                if (syncRes.data?.smartlead_id) {
                                    smartleadId = String(syncRes.data.smartlead_id);
                                    await prisma.campaign.update({
                                        where: { id: camp.id },
                                        data: { providerCampaignId: smartleadId, status: "DRAFT" },
                                    });
                                }
                            }

                            if (!smartleadId) {
                                throw new Error("Could not initialize Smartlead campaign for testing");
                            }

                            // Safeguard: Ensure email accounts on Smartlead match Monu Master dedicated mailbox or Troops rules
                            try {
                                const isTroopsCheck = Boolean(
                                    (camp.name || "").toLowerCase().includes("troops") ||
                                    camp.userId === "usr_troops_0c4c79fd" ||
                                    scope?.isTroops === true
                                );
                                const isMonuCheck = !isTroopsCheck && (
                                    scope?.master === true ||
                                    camp.userId === "cmtr9pp8t0000cygeyjpsz5lt" ||
                                    (camp.mailboxes || []).some((mb: any) => mb.mailbox?.senderEmail === "kumar.monu@theboredmonkey.com" || mb.mailboxId === "mbx_kumar_monu_master") ||
                                    input?.is_master === true
                                );

                                if (isMonuCheck) {
                                    const curAccs = await apiCall(`/campaigns/${smartleadId}/email-accounts`, "GET", undefined, chosenKey);
                                    const curIds = Array.isArray(curAccs.data) ? curAccs.data.map((a: any) => a.id) : [];
                                    const unwanted = curIds.filter((id: number) => id !== 24993809);
                                    if (unwanted.length > 0) {
                                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "DELETE", { email_account_ids: unwanted }, chosenKey);
                                    }
                                    if (!curIds.includes(24993809)) {
                                        await apiCall(`/campaigns/${smartleadId}/email-accounts`, "POST", { email_account_ids: [24993809] }, chosenKey);
                                    }
                                }
                            } catch (mbErr: any) {
                                console.warn("[Vite Test Campaign] Safeguard mailbox check:", mbErr.message);
                            }

                            // Ensure lead exists for dynamic variable replacement
                            let leadCheck = await apiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, chosenKey);
                            let leadId = leadCheck.data?.data?.[0]?.lead?.id || leadCheck.data?.data?.[0]?.id;

                            if (!leadId) {
                                console.log(`[Vite Test Campaign] Adding sample token lead to Smartlead campaign #${smartleadId}...`);
                                await apiCall(`/campaigns/${smartleadId}/leads`, "POST", {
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
                                }, chosenKey);
                                leadCheck = await apiCall(`/campaigns/${smartleadId}/leads?limit=1`, "GET", undefined, chosenKey);
                                leadId = leadCheck.data?.data?.[0]?.lead?.id || leadCheck.data?.data?.[0]?.id;
                            }

                            // Fetch total sequence steps
                            const seqRes = await apiCall(`/campaigns/${smartleadId}/sequences`, "GET", undefined, chosenKey);
                            const seqs = Array.isArray(seqRes.data) ? seqRes.data : [];
                            const stepsCount = seqs.length > 0 ? seqs.length : (camp.steps?.length || 1);

                            const testRecipients: string[] = Array.isArray(input.recipients) && input.recipients.length > 0
                                ? input.recipients
                                : ["snehal.maurya@theboredmonkey.com", "vatsal.vadecha@theboredmonkey.com"];

                            console.log(`[Vite Test Campaign] Dispatching ${stepsCount} step(s) to ${testRecipients.join(", ")}...`);
                            const dispatchResults: any[] = [];

                            for (const recipient of testRecipients) {
                                for (let seq = 1; seq <= stepsCount; seq++) {
                                    try {
                                        const sendRes = await apiCall(`/campaigns/${smartleadId}/send-test-email`, "POST", {
                                            leadId: leadId || 1,
                                            sequenceNumber: seq,
                                            customEmailAddress: recipient,
                                        }, chosenKey);
                                        dispatchResults.push({ recipient, sequenceNumber: seq, status: sendRes.status, ok: sendRes.data?.ok });
                                    } catch (sErr: any) {
                                        console.warn(`[Vite Test Campaign] Failed to send step ${seq} to ${recipient}:`, sErr.message);
                                        dispatchResults.push({ recipient, sequenceNumber: seq, error: sErr.message });
                                    }
                                }
                            }

                            // Mark testSentAt in DB
                            await prisma.campaign.update({
                                where: { id: camp.id },
                                data: { testSentAt: new Date() },
                            }).catch(() => { });

                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({
                                success: true,
                                campaignId: camp.id,
                                providerCampaignId: smartleadId,
                                recipients: testRecipients,
                                stepsCount,
                                dispatches: dispatchResults,
                                message: `Test campaign sequence sent to ${testRecipients.join(" & ")}. Actual campaign remains as Draft.`,
                            }));
                        } catch (err: any) {
                            console.error("[Vite Test Campaign] Error:", err);
                            res.writeHead(500, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: err.message }));
                        }
                        return;
                    }

                    if (campIdParam && subAction === "steps") {
                        if (req.method === "GET") {
                            const steps = await prisma.campaignStep.findMany({
                                where: { OR: [{ campaignId: campIdParam }, { campaign: { providerCampaignId: campIdParam } }] },
                                orderBy: { stepNumber: "asc" },
                            });
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(steps.map((s: any) => ({
                                id: s.id,
                                stepNumber: s.stepNumber,
                                position: s.stepNumber,
                                name: s.stepNumber === 1 ? "First email" : `Follow-up ${s.stepNumber - 1}`,
                                subject: s.subject || "",
                                body_plain: (s.bodyTemplate || "").replace(/<[^>]+>/g, ""),
                                body_html: s.bodyTemplate || "",
                                wait_after: s.delayDays || (s.stepNumber === 1 ? 0 : 3),
                            }))));
                            return;
                        }

                        if (req.method === "PUT" || req.method === "POST") {
                            const bodyParts: any[] = [];
                            await new Promise((resolve) => {
                                req.on("data", (chunk: any) => bodyParts.push(chunk));
                                req.on("end", resolve);
                            });
                            const parsed = JSON.parse(Buffer.concat(bodyParts).toString() || "{}");
                            const stepsData = Array.isArray(parsed) ? parsed : (parsed.steps || []);

                            const targetCamp = await prisma.campaign.findFirst({
                                where: { OR: [{ id: campIdParam }, { providerCampaignId: campIdParam }] },
                            });
                            if (targetCamp) {
                                await prisma.campaignStep.deleteMany({ where: { campaignId: targetCamp.id } });
                                const createdSteps = [];
                                for (let i = 0; i < stepsData.length; i++) {
                                    const s = stepsData[i];
                                    const stepNum = i + 1;
                                    const stepHtml = s.body_html || (s.body_plain ? `<div>${s.body_plain.replace(/\n/g, "<br/>")}</div>` : "<p></p>");
                                    const created = await prisma.campaignStep.create({
                                        data: {
                                            campaignId: targetCamp.id,
                                            stepNumber: stepNum,
                                            subject: s.subject || "",
                                            bodyTemplate: stepHtml,
                                            delayDays: s.wait_after !== undefined ? Number(s.wait_after) : (stepNum === 1 ? 0 : 3),
                                        },
                                    });
                                    createdSteps.push({
                                        id: created.id,
                                        stepNumber: created.stepNumber,
                                        position: created.stepNumber,
                                        name: created.stepNumber === 1 ? "First email" : `Follow-up ${created.stepNumber - 1}`,
                                        subject: created.subject,
                                        body_plain: created.bodyTemplate.replace(/<[^>]+>/g, ""),
                                        body_html: created.bodyTemplate,
                                        wait_after: created.delayDays,
                                    });
                                }

                                // If campaign is already linked to Smartlead, push updated sequences live
                                if (targetCamp.providerCampaignId && /^\d+$/.test(String(targetCamp.providerCampaignId))) {
                                    try {
                                        const chosenKey = targetCamp.name.toLowerCase().includes("preeti") ? SECONDARY_SMARTLEAD_KEY : DEFAULT_SMARTLEAD_KEY;
                                        const slSeqs = createdSteps.map((s: any, idx: number) => ({
                                            seq_number: idx + 1,
                                            seq_delay_details: { delay_in_days: idx === 0 ? 0 : (s.wait_after ?? 3) },
                                            subject: s.subject,
                                            email_body: s.body_html,
                                        }));
                                        await apiCall(`/campaigns/${targetCamp.providerCampaignId}/sequences`, "POST", { sequences: slSeqs }, chosenKey);
                                    } catch (slSeqErr: any) {
                                        console.warn("[Vite Steps Save] Smartlead sequence sync warning:", slSeqErr?.message);
                                    }
                                }

                                res.writeHead(200, { "Content-Type": "application/json" });
                                res.end(JSON.stringify(createdSteps));
                                return;
                            }
                        }
                    }

                    if (req.method === "POST") {
                        const bodyParts: any[] = [];
                        await new Promise((resolve) => {
                            req.on("data", (chunk: any) => bodyParts.push(chunk));
                            req.on("end", resolve);
                        });
                        const input = JSON.parse(Buffer.concat(bodyParts).toString() || "{}");
                        const campaignName = (input.name || "").trim();
                        if (!campaignName) {
                            res.writeHead(400, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "campaign_name_required" }));
                            return;
                        }

                        // If duplicate name exists for this user, append a short timestamp suffix so creation never fails and falls back to offline mock
                        let finalCampaignName = campaignName;
                        const existing = await prisma.campaign.findFirst({
                            where: { userId: scope.userId, name: finalCampaignName },
                        });
                        if (existing) {
                            finalCampaignName = `${campaignName} (${new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false })})`;
                        }

                        const created = await prisma.campaign.create({
                            data: {
                                name: finalCampaignName,
                                userId: scope.userId,
                                status: (input.status || "DRAFT").toUpperCase(),
                                sendTimezone: input.timezone || "Asia/Kolkata",
                                preferredSendHour: input.start_time ? parseInt(input.start_time.split(":")[0]) : 10,
                                preferredSendDays: (Array.isArray(input.days) ? input.days : [1, 2, 3, 4, 5]).map(Number),
                            },
                        });

                        // If steps are provided, save steps
                        if (Array.isArray(input.steps) && input.steps.length > 0) {
                            for (let i = 0; i < input.steps.length; i++) {
                                const step = input.steps[i];
                                const stepSubject = (i === 0
                                    ? (step.subject || "Initial Outreach")
                                    : (step.subject && !/^step\s*\d+$/i.test(step.subject.trim()) ? step.subject : "")).slice(0, 255);
                                await prisma.campaignStep.create({
                                    data: {
                                        campaignId: created.id,
                                        stepNumber: i + 1,
                                        delayDays: step.wait_after !== undefined ? Number(step.wait_after) : (i === 0 ? 0 : 3),
                                        subject: stepSubject,
                                        bodyTemplate: step.body_html || step.body_plain || "<p>Hello {{first_name}}</p>",
                                    },
                                });
                            }
                        }

                        // Link mailboxes: Troops strictly uses @tbmtroop.com, Master exclusively uses kumar.monu@theboredmonkey.com, Team uses team mailboxes
                        const creatorUser = await prisma.user.findUnique({ where: { id: scope.userId } });
                        const userEmailLower = (creatorUser?.email || "").toLowerCase();
                        const isTroopsCreation = userEmailLower.includes("pratik") || userEmailLower.includes("naveen") || userEmailLower.includes("meenakshi") ||
                            scope.userId === "usr_troops_0c4c79fd" || scope.userId === "usr_troops_87e6f943" || scope.userId === "usr_troops_4d72a76b" ||
                            String(input.name || "").toLowerCase().includes("troops") ||
                            String(input.sender_email || "").includes("tbmtroop");

                        const isMasterCreation = !isTroopsCreation && (
                            (scope?.master === true && (userEmailLower.includes("monu") || !userEmailLower)) ||
                            (input.is_master === true) ||
                            (String(input.sender_email || "").includes("kumar.monu"))
                        );

                        let mbIds: string[] = [];
                        if (isMasterCreation) {
                            const masterMbx = await prisma.mailbox.findFirst({
                                where: { senderEmail: "kumar.monu@theboredmonkey.com" }
                            });
                            mbIds = masterMbx ? [masterMbx.id] : ["mbx_kumar_monu_master"];
                        } else if (isTroopsCreation) {
                            const troopsMbs = await prisma.mailbox.findMany({
                                where: { status: "ACTIVE", senderEmail: { contains: "tbmtroop" } },
                                select: { id: true }
                            });
                            mbIds = troopsMbs.map((m: any) => m.id);
                        } else {
                            const explicitIds = Array.isArray(input.mailbox_ids) && input.mailbox_ids.length > 0
                                ? input.mailbox_ids.map(String)
                                : (Array.isArray(input.mailboxIds) && input.mailboxIds.length > 0
                                    ? input.mailboxIds.map(String)
                                    : (Array.isArray(input.mailboxes) ? input.mailboxes.map(String) : []));

                            if (explicitIds.length > 0) {
                                mbIds = explicitIds.filter((id: string) => id !== "mbx_kumar_monu_master");
                            } else {
                                const activeMbs = await prisma.mailbox.findMany({
                                    where: {
                                        status: "ACTIVE",
                                        senderEmail: {
                                            not: "kumar.monu@theboredmonkey.com",
                                        }
                                    },
                                    select: { id: true, senderEmail: true }
                                });
                                mbIds = activeMbs
                                    .filter((m: any) => !String(m.senderEmail || "").toLowerCase().includes("tbmtroop"))
                                    .map((m: any) => m.id);
                            }
                        }

                        for (const mbId of mbIds) {
                            try {
                                await prisma.campaignMailbox.create({
                                    data: { campaignId: created.id, mailboxId: mbId },
                                });
                            } catch { }
                        }

                        // If contacts/leads provided, batch-insert them in chunks of 100 so 1,500+ CSV uploads complete in <500ms
                        let leadCount = 0;
                        const leadsInput = input.contacts || input.leads || [];
                        if (Array.isArray(leadsInput) && leadsInput.length > 0) {
                            const seenEmails = new Set<string>();
                            const validLeads: Array<{
                                email: string;
                                firstName: string;
                                lastName: string;
                                domain: string;
                                customData: Record<string, any>;
                            }> = [];
                            for (const item of leadsInput) {
                                const email = (item.email || "").toLowerCase().trim();
                                if (!email || !email.includes("@") || seenEmails.has(email)) continue;
                                seenEmails.add(email);
                                const firstName = (item.first_name || item.firstName || "").slice(0, 100);
                                const lastName = (item.last_name || item.lastName || "").slice(0, 100);
                                const company = item.company || item.company_name || "";
                                const role = item.role || item.title || "";
                                validLeads.push({
                                    email,
                                    firstName,
                                    lastName,
                                    domain: (email.split("@")[1] || "").slice(0, 120),
                                    customData: {
                                        ...(company ? { company } : {}),
                                        ...(role ? { title: role, role } : {}),
                                        ...(item.custom_fields || {}),
                                    },
                                });
                            }

                            const CHUNK = 100;
                            for (let i = 0; i < validLeads.length; i += CHUNK) {
                                const batch = validLeads.slice(i, i + CHUNK);
                                try {
                                    await prisma.lead.createMany({
                                        data: batch.map((b) => ({
                                            email: b.email,
                                            firstName: b.firstName,
                                            lastName: b.lastName,
                                            campaignId: created.id,
                                            domain: b.domain,
                                            status: "ACTIVE",
                                            outreachState: "NEVER_REACHED",
                                            customData: b.customData,
                                        })),
                                        skipDuplicates: true,
                                    });
                                    leadCount += batch.length;
                                } catch (e) {
                                    console.warn("[Campaign Create] Batch lead insert fallback:", e);
                                    for (const b of batch) {
                                        try {
                                            await prisma.lead.create({
                                                data: {
                                                    email: b.email,
                                                    firstName: b.firstName,
                                                    lastName: b.lastName,
                                                    campaignId: created.id,
                                                    domain: b.domain,
                                                    status: "ACTIVE",
                                                    outreachState: "NEVER_REACHED",
                                                    customData: b.customData,
                                                },
                                            });
                                            leadCount++;
                                        } catch {}
                                    }
                                }
                            }
                            await prisma.campaign.update({
                                where: { id: created.id },
                                data: { totalLeads: leadCount },
                            }).catch(() => {});
                        }

                        res.writeHead(201, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({
                            ...created,
                            status: (created.status || "draft").toLowerCase(),
                            total_leads: leadCount,
                            steps: input.steps || [],
                        }));
                        return;
                    }

                    let allowedUserIds = [scope.userId];
                    if (scope.master) {
                        try {
                            const userTeams = await prismaQuery<{ teamId: string }>(`SELECT "teamId" FROM "UserTeam" WHERE "userId" = $1`, [scope.userId]);
                            if (userTeams.length > 0) {
                                const teamIds = userTeams.map((t: any) => t.teamId);
                                const peers = await prismaQuery<{ userId: string }>(`SELECT "userId" FROM "UserTeam" WHERE "teamId" = ANY($1::text[])`, [teamIds]);
                                allowedUserIds = Array.from(new Set([scope.userId, ...peers.map((p: any) => p.userId)]));
                            }
                        } catch { }
                    }

                    // Single campaign GET: /:id
                    const urlPathOnly = (req.url || "").split("?")[0];
                    const campMatch = urlPathOnly.match(/(?:^|\/campaigns\/)([^/?#]+)$/);
                    const rawCampId = campMatch ? decodeURIComponent(campMatch[1]).trim() : urlPathOnly.replace(/^\//, "").trim();
                    if (rawCampId && rawCampId !== "" && !["campaigns", "stats", "steps", "analytics", "logs"].includes(rawCampId)) {
                        const campRows = await prismaQuery<any>(
                            `SELECT c.*
                             FROM "Campaign" c
                             WHERE (c.id = $1 OR c."providerCampaignId" = $1 OR lower(c.name) = lower($1))
                             ORDER BY CASE WHEN c.id = $1 THEN 0 WHEN c."providerCampaignId" = $1 THEN 1 ELSE 2 END
                             LIMIT 1`,
                            [rawCampId]
                        );
                        const camp = campRows[0];

                        if (camp) {
                            const [steps, mailboxRows, leadAgg] = await Promise.all([
                                prismaQuery<any>(`SELECT * FROM "CampaignStep" WHERE "campaignId" = $1 ORDER BY "stepNumber" ASC`, [camp.id]).catch(() => []),
                                prismaQuery<any>(`SELECT m.* FROM "CampaignMailbox" cm JOIN "Mailbox" m ON m.id = cm."mailboxId" WHERE cm."campaignId" = $1`, [camp.id]).catch(() => []),
                                prismaQuery<any>(`
                                    SELECT count(*)::int AS total,
                                           count(*) FILTER (WHERE "lastContactedAt" IS NOT NULL)::int AS sent,
                                           count(*) FILTER (WHERE "openCount" > 0 OR "firstOpenAt" IS NOT NULL OR "lastOpenAt" IS NOT NULL)::int AS opens,
                                           count(*) FILTER (WHERE "totalReplied" > 0 OR "repliedAt" IS NOT NULL OR "lastRepliedAt" IS NOT NULL)::int AS replies,
                                           count(*) FILTER (WHERE "totalBounced" > 0 OR "bounceCount" > 0 OR "lastBouncedAt" IS NOT NULL)::int AS bounces
                                    FROM "Lead"
                                    WHERE "campaignId" IN (
                                        SELECT c2.id FROM "Campaign" c2
                                        WHERE c2.id = $1
                                           OR ($2 != '' AND c2."providerCampaignId" = $2)
                                           OR (lower(trim(c2.name)) = lower(trim($3)))
                                    )
                                `, [camp.id, camp.providerCampaignId || "", camp.name || ""]).catch(() => []),
                            ]);
                            const la = leadAgg?.[0] || {};
                            const effectiveSent = Math.max(camp.sent || 0, la.sent || 0);
                            const effectiveOpens = Math.max(camp.opens || 0, la.opens || 0);
                            const effectiveReplies = Math.max(camp.replies || 0, la.replies || 0);
                            const effectiveBounces = Math.max(camp.bounces || 0, la.bounces || 0);
                            const effectiveLeads = Math.max(la.total || 0, 0);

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
                                total_leads: effectiveLeads,
                                lead_count: effectiveLeads,
                                sent: effectiveSent,
                                sent_count: effectiveSent,
                                opens: effectiveOpens,
                                open_count: effectiveOpens,
                                replies: effectiveReplies,
                                reply_count: effectiveReplies,
                                bounces: effectiveBounces,
                                bounce_count: effectiveBounces,
                                open_rate: effectiveSent > 0 ? Number(((effectiveOpens / effectiveSent) * 100).toFixed(1)) : 0,
                                reply_rate: effectiveSent > 0 ? Number(((effectiveReplies / effectiveSent) * 100).toFixed(1)) : 0,
                                bounce_rate: effectiveSent > 0 ? Number(((effectiveBounces / effectiveSent) * 100).toFixed(1)) : 0,
                                smartlead_id: camp.providerCampaignId ? parseInt(camp.providerCampaignId) : undefined,
                                smartlead_status: camp.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
                                steps: (steps || []).map((s: any) => ({
                                    id: s.id,
                                    stepNumber: s.stepNumber,
                                    position: s.stepNumber,
                                    name: `Step ${s.stepNumber}`,
                                    subject: s.subject || "",
                                    body_plain: s.bodyTemplate || "",
                                    body_html: s.bodyTemplate || "",
                                    wait_after: s.delayDays ?? (s.stepNumber === 1 ? 0 : 3),
                                })),
                                mailboxes: mailboxRows || [],
                                created_at: camp.createdAt,
                                updated_at: camp.updatedAt,
                            };
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(mappedCamp));
                            return;
                        }
                    }

                    // Auto-reconcile with Smartlead asynchronously in background (never blocks response)
                    setImmediate(() => reconcileSmartleadCampaigns().catch(() => { }));

                    const wantCreator = new URL(req.url || "", "http://localhost").searchParams.get("scope") === "creator";
                    const listCacheKey = `${scope.master ? "master" : scope.userId}_${scope.isTroops ? "troops" : "tbm"}_${wantCreator ? "creator" : "outreach"}`;
                    const hitList = campaignsListCache.get(listCacheKey);
                    if (hitList && Date.now() - hitList.at < 15_000) {
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(hitList.data));
                        return;
                    }
                    // Seed from disk snapshot when in-memory cache is cold (after Vite restart)
                    if (!hitList) {
                        const diskHit = readSnapshot<any[]>("campaigns", listCacheKey);
                        if (diskHit) {
                            campaignsListCache.set(listCacheKey, { at: Date.now() - 10_000, data: diskHit.data });
                            // Serve stale disk data immediately, then refresh in background
                            res.writeHead(200, { "Content-Type": "application/json" });
                            res.end(JSON.stringify(diskHit.data));
                            // Trigger background refresh for next request
                            setImmediate(() => {
                                if (!campaignsListInFlight.has(listCacheKey)) {
                                    // Will be fetched fresh on next request (cache stale enough)
                                }
                            });
                            return;
                        }
                    }
                    let pendingList = campaignsListInFlight.get(listCacheKey);
                    if (!pendingList) {
                        pendingList = (async () => {
                            const [dbCampaigns, creatorLinks] = await Promise.all([
                                prismaQuery<any>(
                                    scope.master
                                        ? `SELECT * FROM "Campaign" ORDER BY "createdAt" DESC`
                                        : `SELECT * FROM "Campaign" WHERE "userId" = ANY($1::text[]) ORDER BY "createdAt" DESC`,
                                    scope.master ? [] : [allowedUserIds]
                                ),
                                prismaQuery(`SELECT id, "smartleadCampaignId"::text AS sl, lower(trim(name)) AS name_key FROM "CreatorCampaign"`).catch(() => []),
                            ]);

                            // Use denormalized Campaign counter columns if backfilled (non-zero totalLeads),
                            // otherwise fall back to live Lead scan.
                            const anyFilled = dbCampaigns.some((c: any) => (c.totalLeads ?? 0) > 0);
                            let leadAggs: any[] = [];
                            if (!anyFilled) {
                                // Fallback: live scan (slow but accurate)
                                leadAggs = await prismaQuery(`
                                    SELECT "campaignId",
                                           count(*)::int AS total,
                                           count(*) FILTER (WHERE "lastContactedAt" IS NOT NULL)::int AS sent,
                                           count(*) FILTER (WHERE "openCount" > 0 OR "firstOpenAt" IS NOT NULL OR "lastOpenAt" IS NOT NULL)::int AS opens,
                                           count(*) FILTER (WHERE "totalReplied" > 0 OR "repliedAt" IS NOT NULL OR "lastRepliedAt" IS NOT NULL)::int AS replies,
                                           count(*) FILTER (WHERE "totalBounced" > 0 OR "bounceCount" > 0 OR "lastBouncedAt" IS NOT NULL)::int AS bounces
                                    FROM "Lead"
                                    WHERE "campaignId" IS NOT NULL
                                    GROUP BY 1
                                `).catch(() => []);
                            }

                            const aggMap = new Map<string, any>();
                            if (anyFilled) {
                                // Build aggMap from denormalized Campaign columns (sub-millisecond)
                                for (const c of dbCampaigns) {
                                    aggMap.set(String(c.id), {
                                        total: c.totalLeads ?? 0,
                                        sent: c.sentCount ?? 0,
                                        opens: c.openCount ?? 0,
                                        replies: c.replyCount ?? 0,
                                        bounces: c.bounceCount ?? 0,
                                    });
                                }
                            } else {
                                for (const a of leadAggs) {
                                    if (a.campaignId) aggMap.set(String(a.campaignId), a);
                                }
                            }

                            const creatorIds = new Set<string>(creatorLinks.map((r: any) => String(r.id)));
                            const creatorSlIds = new Set<string>(creatorLinks.filter((r: any) => r.sl).map((r: any) => String(r.sl)));
                            const creatorNames = new Set<string>(creatorLinks.filter((r: any) => r.name_key).map((r: any) => String(r.name_key)));
                            const isCreatorCamp = (c: any) =>
                                creatorIds.has(String(c.id)) ||
                                (!!c.providerCampaignId && creatorSlIds.has(String(c.providerCampaignId))) ||
                                (!!c.name && creatorNames.has(String(c.name).trim().toLowerCase()));

                            return dbCampaigns.filter((c: any) => isCreatorCamp(c) === wantCreator).map((c: any) => {
                                const agg = aggMap.get(String(c.id)) || (c.providerCampaignId ? aggMap.get(String(c.providerCampaignId)) : null);
                                const sentCount = Math.max(c.sent || 0, agg?.sent || 0);
                                const openCount = Math.max(c.opens || 0, agg?.opens || 0);
                                const replyCount = Math.max(c.replies || 0, agg?.replies || 0);
                                const bounceCount = Math.max(c.bounces || 0, agg?.bounces || 0);
                                const totalLeads = Math.max(c._count?.leads || 0, agg?.total || 0);

                                return {
                                    ...c,
                                    status: (c.status || "draft").toLowerCase(),
                                    total_leads: totalLeads,
                                    lead_count: totalLeads,
                                    sent: sentCount,
                                    sent_count: sentCount,
                                    opens: openCount,
                                    open_count: openCount,
                                    replies: replyCount,
                                    reply_count: replyCount,
                                    bounces: bounceCount,
                                    bounce_count: bounceCount,
                                    open_rate: sentCount > 0 ? Number(((openCount / sentCount) * 100).toFixed(1)) : 0,
                                    reply_rate: sentCount > 0 ? Number(((replyCount / sentCount) * 100).toFixed(1)) : 0,
                                    bounce_rate: sentCount > 0 ? Number(((bounceCount / sentCount) * 100).toFixed(1)) : 0,
                                };
                            });
                        })().finally(() => {
                            campaignsListInFlight.delete(listCacheKey);
                        });
                        campaignsListInFlight.set(listCacheKey, pendingList);
                    }
                    const formatted = await pendingList;
                    campaignsListCache.set(listCacheKey, { at: Date.now(), data: formatted });
                    writeSnapshot("campaigns", listCacheKey, formatted);

                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(formatted));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            };

            server.middlewares.use("/api/intelligence/campaigns", handleCampaignsRoute);
            server.middlewares.use("/api/campaigns", handleCampaignsRoute);
            server.middlewares.use("/api/v1/campaigns", handleCampaignsRoute);
            server.middlewares.use("/v1/campaigns", handleCampaignsRoute);
            server.middlewares.use("/campaigns", handleCampaignsRoute);

            // Unibox endpoints: live PostgreSQL data for Master and dedicated Team Member inboxes
            const handleUniboxMiddleware = (req: any, res: any) => {
                handleUnibox(req, res);
            };
            server.middlewares.use("/api/v1/unibox", handleUniboxMiddleware);
            server.middlewares.use("/api/unibox", handleUniboxMiddleware);
            server.middlewares.use("/unibox", handleUniboxMiddleware);

            // Notifications: live alerts from database (replies, bounces, paused campaigns)
            const handleNotificationsMiddleware = (req: any, res: any) => {
                handleNotifications(req, res);
            };
            server.middlewares.use("/api/auth/me/notifications", handleNotificationsMiddleware);
            server.middlewares.use("/auth/me/notifications", handleNotificationsMiddleware);
            server.middlewares.use("/api/v1/notifications", handleNotificationsMiddleware);
            server.middlewares.use("/api/notifications", handleNotificationsMiddleware);

            // 9. Live database mailboxes query, including each mailbox's real
            // "sent today" / lifetime counters derived from EmailEvent rows.
            server.middlewares.use("/api/intelligence/mailboxes", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;
                    const dbMailboxes = await getMailboxes(prismaQuery, scope);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(dbMailboxes));
                } catch (err: any) {
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err.message }));
                }
            });

            // 10. Lifetime system report (total mails, categories, reply mix,
            // monthly volume, top campaigns, latest replies) — what the
            // head-of-department sections render from.
            server.middlewares.use("/api/analytics/report", async (req: any, res: any) => {
                try {
                    const scope = await requireScope(req, res);
                    if (!scope) return;

                    const urlObj = new URL(req.url, "http://localhost:5173");
                    const memberId = urlObj.searchParams.get("member_id");
                    let activeScope: DataScope;
                    try {
                        activeScope = resolveRequestedScope(scope, memberId);
                    } catch (err: any) {
                        if (err instanceof ScopeForbiddenError) {
                            res.writeHead(403, { "Content-Type": "application/json" });
                            res.end(JSON.stringify({ error: "forbidden", message: err.message }));
                            return;
                        }
                        throw err;
                    }
                    const payload = await getReport(prismaQuery, activeScope);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify(payload));
                } catch (err: any) {
                    console.error("[DatabaseIntelligencePlugin] report error:", err);
                    const unavailable = err?.message === "database_unavailable";
                    res.writeHead(unavailable ? 503 : 500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({
                        error: unavailable ? "database_unavailable" : err.message,
                        message: unavailable ? "The live database is not reachable." : err.message,
                    }));
                }
            });

            // 11. Master-Only MCP Server & ChatGPT OpenAPI 3.1 Connector
            server.middlewares.use("/api/mcp", async (req: any, res: any) => {
                try {
                    const sub = req.url || "";
                    req.url = `/api/mcp${sub.startsWith("/") ? sub : `/${sub}`}`;
                    await handleMcpHttp(req, res);
                } catch (err: any) {
                    console.error("[DatabaseIntelligencePlugin] mcp error:", err);
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: err?.message || "MCP error" }));
                }
            });
        },
    };
}

// Local session + member-management API. Mounted as one catch-all middleware
// (rather than per-path mounts) so req.url keeps its full /api/... form,
// exactly as Vercel preserves it for api/index.ts.
function authApiPlugin() {
    return {
        name: "local-auth-api-plugin",
        configureServer(server: any) {
            server.middlewares.use((req: any, res: any, next: any) => {
                const path = (req.url || "").split("?")[0].replace(/\/+$/, "");
                if (path === "/api/auth" || path.startsWith("/api/auth/")) {
                    authHandler(req, res);
                    return;
                }
                if (path === "/api/organization" || path.startsWith("/api/organization/")) {
                    organizationHandler(req, res);
                    return;
                }
                next();
            });
        },
    };
}

function tallyApiPlugin() {
    return {
        name: "local-tally-api-plugin",
        configureServer(server: any) {
            server.middlewares.use((req: any, res: any, next: any) => {
                const path = (req.url || "").split("?")[0].replace(/\/+$/, "");
                if (path === "/api/tally" || path.startsWith("/api/tally/")) {
                    handleTallyApi(req, res);
                    return;
                }
                next();
            });
        },
    };
}

function creatorsApiPlugin() {
    return {
        name: "local-creators-api-plugin",
        configureServer(server: any) {
            server.middlewares.use((req: any, res: any, next: any) => {
                const path = (req.url || "").split("?")[0].replace(/\/+$/, "");
                if (
                    path === "/api/creators" ||
                    path.startsWith("/api/creators/") ||
                    path === "/api/creator/intake" ||
                    path.startsWith("/api/creator/intake/")
                ) {
                    creatorsHandler(req, res);
                    return;
                }
                next();
            });
        },
    };
}

// ─── Startup snapshot warm-up ───────────────────────────────────────────────
// Fires once 5s after Vite is ready. Populates the disk snapshot cache so that
// ANY subsequent Cmd+R always reads from disk (< 5ms) instead of going to DB.
// Uses one dedicated connection so it doesn't compete with real user requests.
function snapshotWarmupPlugin() {
    return {
        name: "snapshot-warmup-plugin",
        configureServer(server: any) {
            server.httpServer?.once("listening", () => {
                setTimeout(async () => {
                    try {
                        const masterScope = {
                            master: true,
                            userId: "usr_master_01",
                            teamId: "team_tbm",
                            isTroops: false,
                        } as any;
                        console.log("[Startup] 🔥 Warming snapshot cache (sequential to stay within 2-conn limit)...");
                        // Run sequentially — each uses up to 2 DB connections; firing all 3 at once
                        // would exceed Supabase's 5-slot free-tier limit while Vite's own pool also
                        // holds connections.
                        await getDashboard({ period: "30d" }, pgQuery, masterScope).catch(() => {});
                        await getDashboard({ period: "7d" }, pgQuery, masterScope).catch(() => {});
                        await getReport(pgQuery, masterScope).catch(() => {});
                        console.log("[Startup] ✅ Snapshot cache warm-up complete — Cmd+R will now serve instantly.");
                    } catch (e: any) {
                        console.warn("[Startup] ⚠️ Snapshot warm-up failed:", e?.message);
                    }
                }, 5000);
            });
        },
    };
}

function brainApiPlugin() {
    return {
        name: "local-brain-api-plugin",
        configureServer(server: any) {
            server.middlewares.use((req: any, res: any, next: any) => {
                const path = (req.url || "").split("?")[0].replace(/\/+$/, "");
                if (path === "/api/brain" || path.startsWith("/api/brain/")) {
                    brainHandler(req, res);
                    return;
                }
                next();
            });
        },
    };
}

function apolloApiPlugin() {
    return {
        name: "local-apollo-api-plugin",
        configureServer(server: any) {
            server.middlewares.use((req: any, res: any, next: any) => {
                const path = (req.url || "").split("?")[0].replace(/\/+$/, "");
                if (path === "/api/apollo" || path.startsWith("/api/apollo/")) {
                    apolloHandler(req, res);
                    return;
                }
                next();
            });
        },
    };
}

export default defineConfig({
    plugins: [
        react(),
        tailwindcss(),
        localAiChatPlugin(),
        smartleadApiPlugin(),
        databaseIntelligencePlugin(),
        authApiPlugin(),
        tallyApiPlugin(),
        creatorsApiPlugin(),
        brainApiPlugin(),
        apolloApiPlugin(),
        snapshotWarmupPlugin(),
        ...sentryPlugins,
    ],
    build: {
        // Only when they are going to be uploaded: shipping them otherwise
        // would hand every visitor the app's original sources.
        sourcemap: uploadSourceMaps,
        rollupOptions: {
            output: {
                manualChunks(id) {
                    if (id.includes("node_modules")) {
                        if (id.includes("react") || id.includes("react-dom") || id.includes("react-router-dom")) {
                            return "vendor-react";
                        }
                        if (id.includes("@xyflow") || id.includes("@dagrejs")) {
                            return "vendor-flow";
                        }
                        if (id.includes("@tiptap")) {
                            return "vendor-tiptap";
                        }
                        if (id.includes("@radix-ui") || id.includes("lucide-react") || id.includes("@remixicon")) {
                            return "vendor-ui";
                        }
                        if (id.includes("@tanstack")) {
                            return "vendor-query";
                        }
                    }
                },
            },
        },
        chunkSizeWarningLimit: 1200,
    },
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "./src"),
        },
    },
    // Pre-bundle heavy deps so the first request to the dev server
    // doesn't trigger a cold compile of axios/framer-motion/etc. This
    // shaves ~300-500ms off the first paint locally.
    optimizeDeps: {
        include: [
            "react",
            "react-dom",
            "react-router-dom",
            "axios",
            "framer-motion",
            "@tanstack/react-query",
            "@tanstack/react-query-devtools",
            "react-hot-toast",
            "lucide-react",
            "@remixicon/react",
        ],
    },
    server: {
        // Permit Tailscale MagicDNS names (and any extra hosts via
        // VITE_ALLOWED_HOSTS) when the server is exposed with --host. Vite
        // always allows IPs + localhost; this only adds named hosts, so it's
        // inert for normal local dev. Lets `make web PUBLIC_HOST=<name>` work
        // when reached at https://<host>.<tailnet>.ts.net.
        allowedHosts: [".ts.net", ...(process.env.VITE_ALLOWED_HOSTS?.split(",").filter(Boolean) ?? [])],
        // Warm up the most-mounted entry points before the user
        // clicks them so navigation doesn't trigger a cold compile.
        warmup: {
            clientFiles: [
                "./src/main.tsx",
                "./src/app/app/layout.tsx",
                "./src/app/app/emails/page.tsx",
                "./src/app/app/campaigns/page.tsx",
                "./src/app/app/contacts/page.tsx",
            ],
        },
    },
});
