# TheBoredMonkey Master MCP Server & ChatGPT Connector — Dedicated Engineering & Operations Guide

**Service Name:** `tbm-outreach-master-mcp` (`v2.0.0`)  
**Protocol Standards:** Model Context Protocol (MCP `2024-11-05` JSON-RPC 2.0 over `stdio` & `HTTPS`) + OpenAPI `3.1.0` REST Actions  
**Access Level:** **Strictly Master-Only** (`Monu` — `monu@theboredmonkey.com` / `cmtr9pp8t0000cygeyjpsz5lt`)  
**Source Files:** [server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts) (`3,506` lines) · [server/mcp/stdio.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts) (`207` lines)  
**Production Endpoints:** `https://tbmoutreach.tech/api/mcp` · `https://tbmoutreach.tech/api/mcp/openapi.json` · `https://tbmoutreach.tech/api/mcp/tools/:toolName`

---

## 1. Problem Statement & What We Solved

### 1.1 The Operational Problem
Before this build, running or auditing an outreach campaign required Master (`Monu`) to manually switch across **four separate interfaces**:
1. **Spreadsheets / CSV files** to clean lead columns (`email`, `first_name`, `company`, `designation`, `category`) and check past outreach history.
2. **TheBoredMonkey Web Dashboard (`tbmoutreach.tech`)** to check the shared **`3,400` daily capacity tracker**, team scorecards (`Snehal`, `Vatsal`, `Riya`, `Sanika`), unibox replies, PIE Brain v2.2 brand intelligence, Creator Scout, and Tally CFO ledgers.
3. **The Campaign Composer UI** to format multi-step HTML emails with proper paragraph spacing and the official **TheBoredMonkey Creations & Connections logo + 4-panel Portfolio Showcase signature**.
4. **Smartlead UI** to verify whether a campaign actually started (`ACTIVE` vs. `DRAFTED` vs. `PAUSED`), check whether the live webhook (`https://tbmoutreach.tech/api/webhooks/smartlead`) was registered and firing, link sending mailboxes, and edit sequences or leads after creation.

### 1.2 The Engineering Solution
We built a unified **Master AI Control Plane** (`server/mcp/`) that connects **Claude Desktop**, **Claude Web**, and **ChatGPT** directly to PostgreSQL 18.6 (`tbm_prod`) and the **Smartlead Live API v1**. Master can now execute every analytical and operational workflow from a single AI chat window in natural language.

---

## 2. System Architecture & Dual-Transport Design

```mermaid
flowchart LR
    subgraph Clients["Master AI Clients (Any Device)"]
        C1["Claude Desktop (Local Mac)\nstdio.ts"]
        C2["Claude Desktop (Any Remote Laptop)\nnpx mcp-remote"]
        C3["Claude Web / Mobile\nCustom MCP Connector"]
        C4["ChatGPT Web / Mobile\nCustom GPT OpenAPI 3.1"]
    end

    subgraph Transport["MCP & OpenAPI Transport Layer (server/mcp/)"]
        STDIO["server/mcp/stdio.ts\nAuto-Tunnel (127.0.0.1:5433)\nLive Hot-Reload (mtimeMs)"]
        HTTP["server/mcp/index.ts\nPOST /api/mcp (JSON-RPC 2.0)\nPOST /api/mcp/tools/:toolName\nGET /api/mcp/openapi.json"]
    end

    subgraph Auth["3-Layer Master Security Gate"]
        GUARD["authenticateMasterMcp()\n• Bearer / X-TBM-Master-Key / ?key=\n• Session Token role === 'MASTER'\n• 403 Forbidden for Team Members"]
        RO_POOL["pgQuery (tbm_readonly)\nAll Read Tools & confirm=false Previews\ndefault_transaction_read_only = on"]
        RW_POOL["pgMasterWriteQuery (tbm_app)\nONLY when confirm=true\nDML-Only (SELECT/INSERT/UPDATE/DELETE)"]
    end

    subgraph Backends["Production Data & Dispatch Engines"]
        DB[("PostgreSQL 18.6 (tbm_prod)\n71,659+ Leads · 207+ Campaigns\n15,135 Brands · 6,979 Creators\n1,855 Tally Vouchers")]
        SL["Smartlead API v1\n/campaigns/create · /sequences\n/email-accounts · /schedule\n/leads · /webhooks · /status"]
    end

    C1 --> STDIO --> RO_POOL & RW_POOL
    C2 & C3 & C4 --> HTTP --> GUARD --> RO_POOL & RW_POOL
    RO_POOL --> DB
    RW_POOL --> DB
    RW_POOL <--> SL
```

### 2.1 Dual Transport Modes
1. **Local Stdio Transport ([server/mcp/stdio.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts)):**
   - Used by Claude Desktop on Master's local MacBook.
   - **Auto-Healing SSH Tunnel (`ensureTunnel`):** Checks if `127.0.0.1:5433` is open on startup. If not, automatically spawns `/usr/bin/ssh -f -N -L 5433:127.0.0.1:5432 -i ~/.ssh/tbm_tunnel_ed25519 tunnel@201.18.217.65` using the shell-disabled `tunnel` Unix user.
   - **Zero-Restart Hot Reload (`loadMcpModule`):** Checks `fs.statSync("server/mcp/index.ts").mtimeMs` on every `tools/list` and `tools/call` request and invalidates `require.cache` automatically whenever `index.ts` is updated.
2. **Remote HTTPS & OpenAPI 3.1 Transport ([server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L3432-L3506)):**
   - Mounted at `/api/mcp` in both [web/vite.config.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/web/vite.config.ts#L1614-L1617) and [api/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/index.ts#L55-L120).
   - `GET /api/mcp`: Returns server manifest, authenticated Master identity, and all 18 tool schemas.
   - `POST /api/mcp`: Standard MCP JSON-RPC 2.0 handler (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`).
   - `GET /api/mcp/openapi.json`: Dynamically generates a complete **OpenAPI 3.1.0 specification** for all 18 tools for one-click import into ChatGPT Custom GPT Actions.
   - `POST /api/mcp/tools/:toolName`: Direct REST endpoint for each tool (`{ "ok": true, "tool": "...", "data": { ... } }`).

---

## 3. Authentication, Identity & Database Safety Architecture

### 3.1 How the MCP Identifies Who Is Giving the Command
Every command goes through a **3-Layer Identity & Authorization Gate** ([`authenticateMasterMcp`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L3358-L3406)):

| Layer | How Master Is Identified | What Happens If a Team Member Tries to Connect |
|---|---|---|
| **1. Local Claude Desktop (`stdio.ts`)** | Runs as a local OS subprocess on Master's MacBook and authenticates through `~/.ssh/tbm_tunnel_ed25519`. Execution context is bound to `MASTER_SCOPE` (`userId: "cmtr9pp8t0000cygeyjpsz5lt"`, `master: true`). | Team members do not have the private SSH tunnel key or local process access. |
| **2. Secret Master API Key (`TBM_MASTER_MCP_KEY`)** | Accepts `Authorization: Bearer <TBM_MASTER_MCP_KEY>`, `X-TBM-Master-Key: <TBM_MASTER_MCP_KEY>`, or `?key=<TBM_MASTER_MCP_KEY>` (minimum 24-character 256-bit secret). Resolves directly to `Monu (Master MCP Key)` with `role: "MASTER"`. | Requests without a valid key or token are rejected immediately with `401 Unauthorized`. |
| **3. Live Session Token Verification (`resolveToken`)** | Looks up the Bearer token in PostgreSQL `"Session" JOIN "User"` and checks `user.role === "MASTER"`. | If a Team Member (`Snehal`, `Vatsal`, `Riya`, `Sanika`) passes their valid browser login token, the server sees `user.role === "TEAM_MEMBER"` and blocks them with **`403 Forbidden: Master role is strictly required`**. |

### 3.2 Two-Step Read-Only vs. Write Database Isolation (`confirm: false` vs. `confirm: true`)
Even after Master is authenticated, the MCP protects `tbm_prod` with **database-enforced privilege separation**:
- **Phase 1 — Read & Preview Pool (`pgQuery` $\rightarrow$ `tbm_readonly`):**
  - Used for all 15 read/analytics tools **and** for `confirm: false` previews on `create_and_align_campaign`, `update_campaign_and_leads`, and `preview_or_execute_master_action`.
  - In PostgreSQL 18.6, `tbm_readonly` has `ALTER ROLE tbm_readonly SET default_transaction_read_only = on;`. It is physically impossible for a read or dry-run preview to alter a single row.
- **Phase 2 — Confirmed Master Write Pool (`pgMasterWriteQuery` $\rightarrow$ `MASTER_WRITE_DATABASE_URL` / `tbm_app`):**
  - Opened **only** when Master explicitly passes `confirm: true`.
  - Uses the DML-only role `tbm_app` (`SELECT, INSERT, UPDATE, DELETE` — zero `DROP` or `ALTER` permissions).

---

## 4. Complete Reference Manual: All 18 Master MCP Tools

### Domain 1: Executive Briefing & `3,400` Daily Fleet Capacity

#### Tool 1: `get_morning_briefing`
- **What it does:** Generates Master's complete 30-second daily briefing in IST: today's `3,400` fleet capacity (`sent_so_far`, `remaining_capacity`, `utilization_pct`), tomorrow's queued load, 7-day & lifetime totals, per-member team leaderboard (`Monu`, `Snehal`, `Vatsal`, `Riya`, `Sanika`), high-leverage opportunities (`2,668` hot openers, duplicate collisions, zombie campaigns), latest inbound replies in IST, and Tally CFO financial snapshot.
- **Prompt in Claude / ChatGPT:**
  > *"Give me my Master morning briefing for today."*

#### Tool 2: `get_capacity_runway`
- **What it does:** Returns the workspace-wide `3,400` daily sending pool status (`today`, `tomorrow`, `decision_assistant`, `seven_day_runway`, and every active aligned campaign with `uncontacted_leads` and `owner_name`).
- **Parameters:** `owner_filter` *(optional string, e.g. `"Snehal"`, `"Vatsal"`)*.
- **Prompt in Claude / ChatGPT:**
  > *"Show me the 7-day 3,400 capacity runway and all active campaigns aligned under Snehal."*

#### Tool 3: `simulate_campaign_launch`
- **What it does:** Simulates adding a new batch of `lead_count` leads today vs. tomorrow against the shared `3,400` daily cap. Returns `free_slots_before_launch`, `projected_total_after_launch`, `overflow_leads_spilling_to_next_day`, `estimated_days_to_dispatch_batch`, and a `SAFE TO LAUNCH` or `OVERFLOW WARNING` verdict.
- **Parameters:** `lead_count` *(required number)*, `target_day` *(`"auto"` | `"today"` | `"tomorrow"`)*.
- **Prompt in Claude / ChatGPT:**
  > *"Simulate launching a 950-lead campaign today vs. tomorrow against our 3,400 daily cap."*

---

### Domain 2: Team Scorecards & Per-Member Workspace Inspection

#### Tool 4: `get_team_scorecard`
- **What it does:** Side-by-side performance scorecard for every team member (`Monu`, `Snehal Maurya`, `Vatsal Vadecha`, `Riya Thapliyal`, `Sanika Pingulkar`, `Simran D`): `sent_today`, `period_emails_sent`, `period_open_rate`, `period_reply_rate`, `period_bounce_rate`, `lifetime_sent`, `total_leads`, and `uncontacted_queued_leads`.
- **Parameters:** `period` *(`"7d"` | `"30d"` | `"90d"` | `"all"` | `"custom"`)*, `from` *(YYYY-MM-DD)*, `to` *(YYYY-MM-DD)*.
- **Prompt in Claude / ChatGPT:**
  > *"Compare our team scorecard for the custom date range 2026-11-01 to 2026-11-26."*

#### Tool 5: `inspect_member_workspace`
- **What it does:** Deep-dives into a single team member's workspace — returns their scoped dashboard KPIs, daily trend, and their top 25 campaigns with total leads, uncontacted remaining, contacted, opened, and replied counts.
- **Parameters:** `member` *(required string: name, email, or userId)*, `period`, `from`, `to`.
- **Prompt in Claude / ChatGPT:**
  > *"Inspect Vatsal Vadecha's workspace and tell me which of his active campaigns still have uncontacted leads."*

---

### Domain 3: Unibox & Live IST Inbound Reply Triage

#### Tool 6: `triage_recent_replies`
- **What it does:** Fetches live inbound prospect replies with timestamps converted to **IST (`Asia/Kolkata`)**, prospect company/domain, campaign & owner, subject, body preview, and automatic sentiment classification (`POSITIVE_INTEREST`, `REFERRAL`, `UNSUBSCRIBE_OR_NOT_INTERESTED`, `OUT_OF_OFFICE`, `GENERAL_REPLY`).
- **Parameters:** `days` *(default `7`)*, `member` *(optional owner filter)*, `sentiment` *(`"ALL"` | `"POSITIVE_INTEREST"` | `"REFERRAL"` | `"UNSUBSCRIBE_OR_NOT_INTERESTED"` | `"OUT_OF_OFFICE"`)*, `limit` *(default `25`)*.
- **Prompt in Claude / ChatGPT:**
  > *"Triage all inbound replies from the last 7 days and highlight every POSITIVE_INTEREST and REFERRAL reply."*

#### Tool 7: `get_conversation_thread`
- **What it does:** Pulls the complete 360° dossier and chronological email event timeline (`sent`, `opened`, `clicked`, `replied`, `bounced` in IST) plus any AI-generated drafts for a specific prospect email address.
- **Parameters:** `email` *(required string)*.
- **Prompt in Claude / ChatGPT:**
  > *"Show me the full conversation thread for `avn@unriddle.in` and draft a follow-up."*

---

### Domain 4: Lead Intelligence, Hot-Opener Harvester & Category / Brand / Designation Analyzer

#### Tool 8: `harvest_hot_unreplied_openers`
- **What it does:** Finds high-intent leads who opened our emails `min_opens` or more times (`default >= 3`, up to `33` opens!) with **`0` replies and `0` bounces** so Master can spin up a high-converting follow-up wave.
- **Parameters:** `min_opens` *(default `3`)*, `owner` *(optional)*, `query` *(optional brand/domain/campaign filter)*, `limit` *(default `40`)*.
- **Prompt in Claude / ChatGPT:**
  > *"Harvest the top 40 hot unreplied openers who opened at least 5 times."*

#### Tool 9: `audit_lead_collisions_and_zombies`
- **What it does:** Audits the `10,940` duplicate prospect emails enrolled across multiple campaigns (showing which owners are colliding on the same email) and identifies active "zombie" campaigns that have `0` uncontacted leads remaining.
- **Parameters:** `limit` *(default `25`)*.
- **Prompt in Claude / ChatGPT:**
  > *"Audit our cross-team lead collisions and list all zombie active campaigns."*

#### Tool 10: `search_leads_and_campaigns`
- **What it does:** Cross-system search across all `71,659` leads and `207` campaigns by email, domain, company name, campaign name, outreach state, or owner.
- **Parameters:** `query`, `outreach_state`, `owner`, `limit`.

#### Tool 15: `analyze_leads_by_category_brand_designation`
- **What it does:** Deep multi-dimensional segmentation across all `71,659` leads (`48,370` unique prospect emails) by:
  - **Category / Industry Vertical** (`49` categories: FMCG, Beauty & Cosmetics, Healthcare, Fashion, Food & Beverage, Fintech, Jewellery, etc.)
  - **Brand / Company** (`company`, `company_name`, `CompanyName`, `domain`)
  - **Designation / Job Title** (`CMO`, `Founder`, `VP Marketing`, `Brand Manager`, `Head of Growth`, etc.)
  - Returns overall totals, top categories, top designations, top brands, and matching sample leads with uncontacted vs. opened vs. replied counts.
- **Parameters:** `category`, `brand`, `designation`, `outreach_state` *(`"ALL"` | `"NEVER_REACHED"` | `"COLD_REENGAGEMENT"` | `"IN_SEQUENCE"` | `"WARM_STALE"` | `"DORMANT_REPLIED"` | `"HOT_OPENERS"`)*, `limit`.
- **Prompt in Claude / ChatGPT:**
  > *"Analyze all leads in the FMCG category with Brand Manager or Marketing Director designations and show me how many are uncontacted vs. hot openers."*

---

### Domain 5: End-to-End Campaign Builder, Live Webhook Inspector & In-Place Campaign Editor

```mermaid
sequenceDiagram
    participant M as Master (Claude Chat)
    participant MCP as server/mcp/index.ts
    participant PG as PostgreSQL 18.6 (tbm_prod)
    participant SL as Smartlead API v1

    M->>MCP: 1. Upload CSV / Contacts + Sequence Prompt (confirm=false)
    MCP->>PG: Parse CSV + Check informational collision history + Check 3,400 capacity
    MCP-->>M: Return Blueprint: All contacts included + Spaced TBM HTML + Calendar Timeline
    M->>MCP: 2. Approve Launch (confirm=true, sync_to_smartlead=true)
    MCP->>PG: INSERT Campaign ("preferredSendDays", "totalLeads"), CampaignStep, CampaignMailbox, Lead
    MCP->>SL: POST /campaigns/create -> Link Mailboxes -> Push Sequences -> Set Schedule -> Register Webhook -> Upload Leads
    SL-->>MCP: Return smartlead_campaign_id + webhook_registered: true
    MCP->>PG: UPDATE Campaign SET "providerCampaignId" = smartlead_campaign_id
    MCP-->>M: Campaign Created & Aligned (Postgres + Smartlead in sync)
    M->>MCP: 3. "Check webhook & live status" -> inspect_and_sync_campaign_live
    MCP->>SL: GET /campaigns/{id}, /analytics, /webhooks (auto-repairs webhook if missing)
    MCP-->>M: Live Sent/Opened/Replied + Step-by-Step Metrics + Webhook Health
    M->>MCP: 4. "Update emails or add/remove leads" -> update_campaign_and_leads(confirm=true)
    MCP->>PG: UPDATE Campaign / CampaignStep / Lead / CampaignMailbox
    MCP->>SL: POST /sequences, POST/DELETE /leads, POST /schedule, POST /status
    MCP-->>M: Campaign & Leads Updated Live in Both Systems
```

#### Tool 16: `create_and_align_campaign`
- **What it does:** Complete CSV-to-Smartlead campaign creation and `3,400` capacity alignment engine:
  1. **Dual Lead Input:** Accepts either **uploaded CSV data** (`csv_file_path`, `csv_text`, or `contacts` array) **or** database segmentation filters (`target_category`, `target_brand`, `target_designation`, `outreach_state`).
  2. **Master Repeated-Contact Policy (`MASTER_ALLOW_ALL_REPEATED_CONTACTS`):** By default, **does not block repeated or previously contacted leads** when Master uploads a CSV/contact list. Every valid email is enrolled, while `csv_collision_shield_report` provides full informational visibility into net-new vs. repeated contacts.
  3. **Official TheBoredMonkey HTML Formatter (`formatTbmEmailHtml`):**
     - Automatically normalizes merge tags (`{{firstName}}`, `{{lastName}}`, `{{company}}`, `{{category}}`, `{{title}}`).
     - Separates every paragraph (`Hi {{firstName}},`, `Hope you're doing well!`, body paragraphs, and `Looking forward to connecting!`) into spaced `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">` blocks.
     - Automatically attaches `TBM_OFFICIAL_SIGNATURE_HTML` (`Kind Regards,`, `Influencer Relations Team`, clickable `+91 9136852949`, `TheBoredMonkey`, clickable `https://www.theboredmonkey.com/`, the **TheBoredMonkey Creations & Connections logo**, and the **4-panel Portfolio Showcase banner**).
  4. **`3,400` Capacity & Multi-Step Calendar Alignment:** Calculates exact dispatch dates (`step_by_step_calendar_timeline`) for Step 1, Step 2, Step 3+ across active sending days in IST.
  5. **DB-First Atomic Transaction + Smartlead & Webhook Push (`confirm: true`):** Writes `"Campaign"`, `"CampaignStep"`, `"CampaignMailbox"`, and `"Lead"` to Postgres first (so a DB error can never leave an orphan draft on Smartlead), then creates the Smartlead campaign, links active mailboxes, pushes sequences, configures schedule, **registers the live webhook (`https://tbmoutreach.tech/api/webhooks/smartlead`)**, and uploads all leads.

#### Tool 17: `inspect_and_sync_campaign_live`
- **What it does:** Eliminates manual UI and Smartlead checking after a campaign is aligned:
  - Compares Postgres `db_status` vs. live Smartlead `smartlead_remote_status` (`ACTIVE`, `PAUSED`, `DRAFTED`, `COMPLETED`) and reports `can_pause` / `can_resume_or_start`.
  - Verifies whether the live Smartlead webhook (`https://tbmoutreach.tech/api/webhooks/smartlead`) is registered on Smartlead — and if missing (`auto_repair_webhook: true`), **automatically registers it on the spot**.
  - Returns live `sent_today`, `total_emails_dispatched`, `uncontacted_queued_leads`, `active_in_sequence_leads`, `open_rate_pct`, `reply_rate_pct`, `bounce_rate_pct`, `step_by_step_performance` (Step 1, Step 2, Step 3), `linked_mailboxes`, and `verified_repliers_ist`.

#### Tool 18: `update_campaign_and_leads`
- **What it does:** Full in-place editor for any existing campaign across **both Postgres and Smartlead simultaneously**:
  - **Update Email Sequences (`sequence_steps`):** Replaces/updates Step 1, Step 2, Step 3+ in `"CampaignStep"` (auto-formatted with `formatTbmEmailHtml` and the official TBM logo/banner signature) and pushes to Smartlead (`POST /campaigns/{id}/sequences`).
  - **Add, Update, Remove, or Replace Leads:**
    - `contacts` / `csv_text` / `csv_file_path`: Adds new leads or updates existing leads' fields (`first_name`, `last_name`, `company`, `designation`, `category`) in Postgres `"Lead"` and pushes them to Smartlead (`POST /campaigns/{id}/leads`).
    - `remove_emails`: Deletes specific lead emails from both Postgres `"Lead"` and Smartlead (`DELETE /campaigns/{id}/leads/{lead_id}`).
    - `replace_all_leads: true`: Clears existing campaign leads and replaces them with the new batch.
  - **Edit Campaign Metadata, Owner, Schedule, Mailboxes, Status, or Delete:**
    - Rename campaign (`new_name`), reassign owner (`owner`: `"Snehal Maurya"`, `"Vatsal Vadecha"`, `"Riya Thapliyal"`, `"Sanika Pingulkar"`, `"Monu"`), update sending hours/days/daily limit (`preferred_hour_ist`, `end_hour_ist`, `send_days`, `daily_campaign_limit`, `start_date`), change linked mailboxes (`use_master_dedicated_mailbox`, `mailbox_emails`), start/pause (`status: "ACTIVE" | "PAUSED" | "DRAFT"`), or delete the campaign from both Postgres and Smartlead (`delete_campaign: true`).

#### Tool 14: `preview_or_execute_master_action`
- **What it does:** Fast two-step (`confirm: false` / `confirm: true`) operational controls:
  - `pause_campaign`: Pauses campaign in **both** Postgres (`PAUSED`) and Smartlead (`POST /campaigns/{id}/status` $\rightarrow$ `PAUSED`).
  - `resume_campaign`: Starts/resumes campaign in **both** Postgres (`ACTIVE`) and Smartlead (`POST /campaigns/{id}/status` $\rightarrow$ `START`).
  - `complete_zombie_campaigns`: Marks active campaigns with `0` uncontacted leads and no sends in 14+ days as `COMPLETED`.
  - `suppress_email`: Adds an address to `"SuppressedEmail"` and marks matching leads `UNSUBSCRIBED`.
  - `reclassify_reply`: Updates `"replyClassification"` on a prospect lead.

---

### Domain 6: PIE Outreach Brain v2.2, Creator Scout & Tally CFO

#### Tool 11: `query_pie_brand_intelligence`
- **What it does:** Queries the **15,135 brands** in `"Brand"`, the **8 agency capabilities** in `"Capability"`, and high-scoring AI outreach drafts in `"DraftGeneration"`.
- **Parameters:** `search`, `tier`, `category`, `outreach_state`, `min_clean_contacts`, `limit`.

#### Tool 12: `scout_creators`
- **What it does:** Searches and filters the **6,979 influencer creators** in `"Creator"` by language (`Tamil`, `Telugu`, `Kannada`, `Malayalam`, `Hindi`, `English`), category, state, outreach status, and follower range (`min_followers`, `max_followers`).

#### Tool 13: `get_cfo_financial_pulse`
- **What it does:** Queries Tally CFO financial telemetry across **1,855 accounting vouchers**, invoice aging, top party ledgers, and sync status.

---

## 5. Engineering Problems Solved During Live Build & Testing

| # | Issue Encountered During Testing | Root Cause | Permanent Engineering Fix |
|---|---|---|---|
| **1** | `column "preferredDays" of relation "Campaign" does not exist` | The PostgreSQL `"Campaign"` table column is named `"preferredSendDays"` (`int[]`) and also tracks `"totalLeads"` (`int`). | Updated `INSERT INTO "Campaign"` and `UPDATE "Campaign"` in [server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L2280-L2284) to use `"preferredSendDays"` and `"totalLeads"`. |
| **2** | Repeated contacts were blocked by the CSV Collision Shield | Initial logic skipped (`continue`) leads that had past replies or 30-day team activity. Master explicitly requires repeated contacts to be allowed. | Set default mode to `MASTER_ALLOW_ALL_REPEATED_CONTACTS` ([server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L1979-L2035)): all uploaded contacts are enrolled while collision history is reported informationally. |
| **3** | Orphan Smartlead draft `#4702033` synced back as an empty ghost row (`0` leads, `0` templates) | Creating the Smartlead campaign *before* the Postgres insert left an orphan on Smartlead when Postgres failed, which the VPS poller imported as an empty campaign. | Re-ordered `create_and_align_campaign` so **Postgres writes happen first**; Smartlead creation runs only after the DB insert succeeds. Cleaned all orphan drafts. |
| **4** | Email templates looked squished (no paragraph gaps) and lacked the visual TBM signature | `api/campaigns/steps.ts` stripped HTML tags without `\n\n`, Tailwind reset `<p>` margins to `0`, and raw Claude text lacked the official HTML signature images. | Added [`formatTbmEmailHtml()`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L300-L364) (`<p style="margin: 0 0 14px 0;">` + official TBM logo & 4-panel banner signature), fixed [api/campaigns/steps.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/campaigns/steps.ts#L31-L37), and added `[&_p]:mb-3.5` in [RichEmailEditor.tsx](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/components/app/campaigns/RichEmailEditor.tsx#L621). |
| **5** | Stale `stdio.ts` background process in Claude Desktop cached old code | Claude Desktop spawns `stdio.ts` once and keeps the Node process in memory across turns. | Added automatic `mtimeMs` hot-reloading inside [server/mcp/stdio.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts#L79-L94) so edits to `server/mcp/index.ts` reload live on every tool call. |
| **6** | VS Code Problems panel showed 3 TypeScript diagnostics (`ts(1470)`, `ts(2835)`, missing `smartleadApiKey`) | `stdio.ts` used ESM-only `import.meta.url` and dynamic `import("./index")` under CommonJS tsconfig; `AuthUser` required `smartleadApiKey: string \| null`. | Replaced `import.meta.url` with `__dirname` resolution, used typed `require("./index")`, and added `smartleadApiKey` to `authenticateMasterMcp`. Verified **0 TypeScript errors**. |

---

## 6. Setup & Connection Guide (Local Mac vs. Any Remote Master Laptop)

### 6.1 Local Master MacBook (Claude Desktop via `stdio.ts` — Active Now)
Configured in `/Users/tbmmonkey/Library/Application Support/Claude/claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "tbm-outreach-master": {
      "command": "/Users/tbmmonkey/.local/bin/node",
      "args": [
        "/Users/tbmmonkey/Downloads/Email-System--main/node_modules/tsx/dist/cli.mjs",
        "/Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts"
      ],
      "env": {
        "PATH": "/Users/tbmmonkey/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```

### 6.2 Any Other Master Laptop (Zero Repo, Zero SSH Key Required Once Pushed Live)
Once `/api/mcp` is deployed to `https://tbmoutreach.tech` with `TBM_MASTER_MCP_KEY` in `/var/www/email-system/.env`:

- **Option A — Claude Web / Claude Desktop Remote Connector (1 URL):**
  In Claude **Settings $\rightarrow$ Integrations / Connectors $\rightarrow$ Add Custom Connector**, paste:
  ```text
  https://tbmoutreach.tech/api/mcp?key=<TBM_MASTER_MCP_KEY>
  ```
- **Option B — Claude Desktop on Any Different Laptop (`claude_desktop_config.json`):**
  ```json
  {
    "mcpServers": {
      "tbm-outreach-master": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-remote",
          "https://tbmoutreach.tech/api/mcp",
          "--header",
          "Authorization: Bearer <TBM_MASTER_MCP_KEY>"
        ]
      }
    }
  }
  ```
- **Option C — ChatGPT (Custom GPT Actions on Web / Mobile / Desktop):**
  1. Open **ChatGPT $\rightarrow$ Create a Custom GPT $\rightarrow$ Configure $\rightarrow$ Actions $\rightarrow$ Import from URL**:
     `https://tbmoutreach.tech/api/mcp/openapi.json`
  2. Set **Authentication** to **API Key (`Bearer`)** and paste `<TBM_MASTER_MCP_KEY>`.
