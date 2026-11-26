# TheBoredMonkey Outreach System — Complete Senior System Developer Build Summary

**Document Classification:** Senior System Architecture & Engineering Delivery Report  
**Prepared For:** Master (`Monu` — `monu@theboredmonkey.com`) & Engineering Team  
**Production Environment:** `https://tbmoutreach.tech` (VPS `201.18.217.65`, PostgreSQL 18.6 `tbm_prod`)  
**Date:** November 26, 2026  

---

## Executive Overview

This document summarizes the complete end-to-end engineering transformation of **TheBoredMonkey Email & Creator Outreach System**. Over this build cycle, we diagnosed and resolved issues across **four core architectural pillars**:

1. **Pillar 1 — Dashboard Telemetry Accuracy, Custom Date-Range Refetch, Unified `Sent Today`, and Role-Scoped Isolation vs. Shared `3,400` Fleet Capacity**
2. **Pillar 2 — Production Security, PostgreSQL 18.6 Hardening, Automated Backup/Restore Verification (`61/61` Tables), and Least-Privilege Role Separation (`F1–F16` Closure)**
3. **Pillar 3 — Master-Only AI Control Plane: 18-Tool Model Context Protocol (MCP) Server & ChatGPT OpenAPI 3.1 Connector (`server/mcp/`)**
4. **Pillar 4 — End-to-End Campaign Lifecycle in Claude/ChatGPT (CSV Upload $\rightarrow$ Repeated-Contact Handling $\rightarrow$ `3,400` Capacity Alignment $\rightarrow$ Official TBM Brand HTML Formatting $\rightarrow$ Two-Way Smartlead & Webhook Sync $\rightarrow$ Live Campaign/Lead Editing)**

```mermaid
flowchart TB
    subgraph AI["Master AI Control Plane (Claude Desktop / Claude Web / ChatGPT)"]
        CD["Claude Desktop (Local stdio.ts OR Remote npx mcp-remote)"]
        CW["Claude Web / Mobile (HTTPS /api/mcp?key=...)"]
        CG["ChatGPT Custom GPT (/api/mcp/openapi.json)"]
    end

    subgraph Security["3-Layer Master Authentication & Read/Write Safety Gate"]
        AUTH["authenticateMasterMcp()\n1. Local SSH Key / OS Isolation\n2. TBM_MASTER_MCP_KEY (256-bit)\n3. Session Token + role === 'MASTER' (403 for Team Members)"]
        RO["tbm_readonly Pool\n(All 18 Tools when confirm=false)\ndefault_transaction_read_only = on"]
        RW["tbm_app Write Pool (MASTER_WRITE_DATABASE_URL)\n(ONLY when Master passes confirm=true)\nDML-only (No DROP/ALTER)"]
    end

    subgraph Core["TheBoredMonkey Core Systems (tbm_prod + Smartlead + Tally)"]
        PG[("PostgreSQL 18.6 (tbm_prod)\n61 Tables · 71,659+ Leads · 207+ Campaigns\n15,135 PIE Brands · 6,979 Creators · 1,855 Vouchers")]
        SL["Smartlead Live API v1\nCampaigns · Sequences · Leads · Schedule · Webhooks"]
        WH["Live Webhook Receiver\nhttps://tbmoutreach.tech/api/webhooks/smartlead"]
    end

    CD & CW & CG --> AUTH
    AUTH -->|Analytics & Previews| RO --> PG
    AUTH -->|Confirmed Master Actions| RW --> PG
    RW <-->|Two-Way Sync & Auto-Repair| SL
    SL -->|Real-Time Events (Sent/Open/Reply/Bounce)| WH --> PG
```

---

## Pillar 1: Dashboard Telemetry, Custom Date Range, Unified `Sent Today` & Role Scoping

### 1.1 What Was the Problem?
1. **Custom Date-Range Picker Lag / Stale State:** Selecting a custom date window in [DateRangePicker.tsx](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/components/ui/DateRangePicker.tsx) did not immediately show a clear loading state or force a fresh query key fetch across dashboard cards.
2. **`Sent Today` Discrepancy Across 3 UI Surfaces:** The Top-Left Navigation Sidebar (`AppNav.tsx`), the `Daily Quota` hero KPI card, and the `Campaign Dispatch & Daily Capacity Tracker` (`CapacityScheduleTracker.tsx`) could drift out of sync when viewing historical periods (`7d`, `30d`, `custom`) because `overall_stats.emails_sent` reflected the selected period rather than today's live dispatch counter.
3. **Team Member vs. Master Data Scoping:**
   - **Team Members** (`Snehal Maurya`, `Vatsal Vadecha`, `Riya Thapliyal`, `Sanika Pingulkar`) needed every KPI card, chart, heatmap, and reply list scoped strictly to their own campaigns (`c."userId" = scope.userId`), **except** the 2nd dashboard section (**`Campaign Dispatch & Daily Capacity Tracker`**), which must always show the **shared workspace-wide `3,400` daily sending pool** so every team member can see how many slots remain in the shared mailbox fleet today and tomorrow.
   - **Master & Admin** (`Monu`, `Simran D`) needed full workspace visibility plus the `All Team Members` dropdown filter.
4. **TypeScript Compilation Errors:** Implicit `any` (`TS7006`) and argument mismatch (`TS2345`) errors in [server/report.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/report.ts) and dashboard pages.

### 1.2 What We Solved & How We Did It
- **Unified Live `today_sent` Counter:**
  - Created [useLiveTodaySent.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/lib/api/hooks/app/analytics/useLiveTodaySent.ts) and updated `readLiveTodaySent` / `withLiveToday` in [server/analytics.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/analytics.ts#L789-L833) so the API always computes and injects a live, scope-aware `today_sent` integer regardless of which historical date filter is selected.
- **Hybrid Scope Architecture in `server/analytics.ts`:**
  - Inside `readCapacityTrackerCached` ([server/analytics.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/analytics.ts#L842-L867)), we explicitly construct `const fleetScope: DataScope = { ...scope, master: true };` for the `capacity_tracker` query while keeping `overall_stats`, `daily_trend`, `heatmap`, and `today_sent` strictly bound to the caller's `scope`.
  - Result: A Team Member sees only their own sent/open/reply metrics in the hero cards and charts, while seeing the true workspace-wide `2,342 / 3,400` daily capacity runway in Section 2.
- **Role Helper & Zero TypeScript Diagnostics:**
  - Added [isMasterUser.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/lib/isMasterUser.ts) to cleanly gate the `All Team Members` selector in the UI, and resolved all TypeScript errors across `server/report.ts` and `web/src/app/app/**`.

---

## Pillar 2: Production Security, PostgreSQL 18.6 Hardening & Audit Closure (`F1–F16`)

### 2.1 What Was the Problem?
An independent security & database review identified critical operational risks that needed hard technical proof (not just documentation edits):
- **F1 / F16:** A database password had appeared in an earlier document revision and commit `852dd95`.
- **F2:** External port exposure needed verification via an outside TCP scan.
- **F3:** Nightly backup cron `/etc/cron.daily/tbm-prod-backup` and full 61-table restore recovery time needed real execution proof, and a manual unencrypted dump in `~/Downloads` needed removal.
- **F4:** Server-side `member_id` scoping needed live HTTPS authorization testing to prove a Team Member cannot fetch another member's data or poison the server cache.
- **F6 / F9:** Local development and runtime processes were sharing the schema-owning super-role `tbm_prod_user`.
- **F7:** The SSH database tunnel relied on `root@` instead of a shell-disabled, port-restricted Unix account.
- **F8 / F14:** Leftover `tbm_staging` database/role, `DATABASE_URL` vs. `DIRECT_URL` mismatch risk, and OOM killer exposure on the 4 GB VPS.

### 2.2 What We Solved & How We Did It (With Verified Proof)

| Finding | Engineering Fix Implemented | Verification Proof Recorded |
|---|---|---|
| **F1 & F16** | Rotated `tbm_prod_user` password in PostgreSQL 18.6, updated `/var/www/email-system/.env` & `nexus-outbound/.env`, purged commit `852dd95` via `git filter-branch` + `git gc --prune=now --aggressive`, force-pushed `main`. | Old password connection returns `28P01 password authentication failed` (`{"oldRejected":true}`); `git log --all -S "<old_pw>"` returns 0 matches; `.env` files confirmed never tracked in Git history. |
| **F2** | Bound PostgreSQL exclusively to `127.0.0.1:5432` and `[::1]:5432`. | External TCP scan from remote client proves only ports `22, 80, 443` open; ports `3000, 5432, 5433` time out. |
| **F3** | Fixed `/var/backups/tbm_prod` ownership (`postgres:postgres`), ran `/etc/cron.daily/tbm-prod-backup`, restored `103 MB` dump into `tbm_restore_test`, compared all 61 tables, and shredded local `~/Downloads/tbm_prod_backups`. | Restore completed in **41 seconds**; 61-table row-count comparison returned **`diff=0` across all 61 tables** (`Lead: 71,659`, `EmailEvent: 75,160`, `EmailMessage: 86,301`, `Campaign: 207`). |
| **F4** | Implemented `resolveRequestedScope(base, memberId)` in [server/scope.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/scope.ts#L60-L82) and wired it into `analytics-dashboard.ts`, `analytics-report.ts`, `unibox.ts`, and `web/vite.config.ts`. | Live HTTPS test with Snehal's session token requesting Vatsal's `member_id` returns **`403 Forbidden`**; requesting `member_id=all` returns only Snehal's `38,096` contacts even immediately after Master caches `71,599`. |
| **F6 & F9** | Created 3 distinct Postgres roles: `tbm_prod_user` (DDL owner/migrator), `tbm_app` (production runtime DML-only role), and `tbm_readonly` (`default_transaction_read_only = on` for local dev). | Verified `tbm_readonly` rejects `DELETE`/`UPDATE` with `25006: cannot execute in a read-only transaction`; verified `tbm_app` rejects `DROP TABLE` with `must be owner of table`. |
| **F7** | Created `/usr/sbin/nologin` user `tunnel` on VPS with `/home/tunnel/.ssh/authorized_keys` locked to `restrict,port-forwarding,command="/bin/false",permitopen="127.0.0.1:5432"` and dedicated key `~/.ssh/tbm_tunnel_ed25519`. | `ssh -i ~/.ssh/tbm_tunnel_ed25519 tunnel@201.18.217.65 "whoami"` refuses shell (`EXIT_CODE=1`), while `-N -L 5433:127.0.0.1:5432` forwards Postgres cleanly. |
| **F8 & F14** | Added fail-fast `DATABASE_URL !== DIRECT_URL` check in [server/dbCluster.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/dbCluster.ts#L51-L65), archived & dropped `tbm_staging`, set systemd `OOMScoreAdjust=-900` on Postgres, and capped PM2 workers at `700M`. | `systemctl show postgresql@18-main -p OOMScoreAdjust` = `-900` (`/proc/<pid>/oom_score_adj = -900`). |

---

## Pillar 3: Master-Only AI Control Plane — 18-Tool MCP Server & ChatGPT Connector

### 3.1 What Was the Problem?
Master (`Monu`) wanted to connect **Claude** and **ChatGPT** directly to the outreach platform to run deep analytics, audit lead categories/brands/designations, inspect replies, harvest hot openers, upload CSV leads, write custom email sequences, align campaigns to the `3,400` daily limit, check webhook status, and edit live campaigns — while guaranteeing:
1. **Strict Master-Only Access:** No Team Member can ever invoke the MCP or connector.
2. **Zero Accidental Mutations:** AI exploration and dry-run previews must be physically incapable of mutating production data until Master explicitly confirms (`confirm: true`).
3. **Multi-Device / Multi-Laptop Portability:** Must work locally on Master's MacBook via Claude Desktop (`stdio.ts`) **and** remotely from any other laptop, browser, or phone once deployed to `https://tbmoutreach.tech/api/mcp`.

### 3.2 How We Architected `server/mcp/`
We built two synchronized entrypoints:
- **[server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts) (`3,506` lines):**
  - Implements all **18 Master tools**, the JSON-RPC 2.0 MCP HTTP transport (`POST /api/mcp`), the REST tool execution endpoints (`POST /api/mcp/tools/:toolName`), and the auto-generated **OpenAPI 3.1 Specification** (`GET /api/mcp/openapi.json`) for ChatGPT Custom GPT Actions.
  - Mounted in both [web/vite.config.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/web/vite.config.ts#L1614-L1617) (local dev) and [api/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/index.ts#L55-L120) (production server).
- **[server/mcp/stdio.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts) (`207` lines):**
  - Native `stdin`/`stdout` JSON-RPC 2.0 transport for Claude Desktop.
  - **Self-Healing SSH Tunnel:** Automatically checks if local port `5433` is listening on startup; if not, silently spawns the restricted `tunnel@201.18.217.65` background port-forward using `~/.ssh/tbm_tunnel_ed25519`.
  - **Live Hot-Reload:** Watches the modification timestamp (`mtimeMs`) of `server/mcp/index.ts` on every `tools/list` and `tools/call` invocation so code updates take effect without restarting Claude Desktop.

### 3.3 The 3-Layer Authentication & Read/Write Isolation Model
1. **Authentication Gate ([`authenticateMasterMcp`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L3358-L3406)):**
   - Accepts `Authorization: Bearer <token>`, `X-TBM-Master-Key: <key>`, or `?key=<TBM_MASTER_MCP_KEY>` in the URL.
   - Matches either the 256-bit `TBM_MASTER_MCP_KEY` or resolves a live session token in `"Session" JOIN "User"` and enforces `user.role === "MASTER"`. Any `TEAM_MEMBER` token receives `403 Forbidden`.
2. **Dual Database Connection Pools ([`pgQuery` vs. `pgMasterWriteQuery`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L18-L51)):**
   - Every read tool and every `confirm: false` dry-run blueprint uses `pgQuery` (`tbm_readonly` in local dev, where Postgres enforces `default_transaction_read_only = on`).
   - Only when Master explicitly passes `confirm: true` does the server invoke `pgMasterWriteQuery()` using `MASTER_WRITE_DATABASE_URL` (`tbm_app`).

### 3.4 Complete Catalog of All 18 Master MCP Tools

| # | Tool Name | Domain | Purpose & Capabilities |
|---|---|---|---|
| 1 | `get_morning_briefing` | Executive | 30-second daily snapshot: `3,400` capacity status, 7-day & lifetime stats, team leaderboard, hot openers (`2,668`), latest IST replies, and Tally CFO balance. |
| 2 | `get_capacity_runway` | Capacity (`3,400`) | Today's sent vs. remaining slots, tomorrow's queued leads, 7-day sending forecast, and aligned active campaigns. |
| 3 | `simulate_campaign_launch` | Capacity (`3,400`) | Simulates launching $N$ leads today vs. tomorrow against the `3,400` cap and calculates overflow & stagger days. |
| 4 | `get_team_scorecard` | Team Analytics | Side-by-side performance scorecard for Monu, Snehal, Vatsal, Riya, Sanika, and Simran (`7d`, `30d`, `all`, or custom `from`/`to`). |
| 5 | `inspect_member_workspace` | Team Analytics | Deep-dive on a single team member: KPIs, active/paused/completed campaigns, and uncontacted lead backlog. |
| 6 | `triage_recent_replies` | Unibox & Replies | Live inbound replies formatted in IST with automatic sentiment classification (`POSITIVE_INTEREST`, `REFERRAL`, `UNSUBSCRIBE`, `OOO`). |
| 7 | `get_conversation_thread` | Unibox & Replies | Full chronological email thread, open/click/reply timeline in IST, and AI drafts for any contact email. |
| 8 | `harvest_hot_unreplied_openers` | Lead Intelligence | Surfaces the `2,668` high-intent prospects who opened `3+` times (`max_opens = 33`) with `0` replies and `0` bounces. |
| 9 | `audit_lead_collisions_and_zombies` | Hygiene & Risk | Audits the `10,940` duplicate emails enrolled across multiple campaigns and active "zombie" campaigns with `0` uncontacted leads left. |
| 10 | `search_leads_and_campaigns` | Search | Fast cross-system search across `71,659` leads and `207` campaigns by email, company, domain, state, or owner. |
| 11 | `query_pie_brand_intelligence` | PIE Brain v2.2 | Queries `15,135` brands, `8` agency capabilities, and AI-scored outreach drafts (`score >= 85`). |
| 12 | `scout_creators` | Creator Engine | Filters `6,979` creators by language (Tamil, Telugu, Kannada, Malayalam, Hindi, English), category, state, and follower tier. |
| 13 | `get_cfo_financial_pulse` | Tally CFO | Financial summary across `1,855` vouchers, invoice aging, party ledger balances, and sync health. |
| 14 | `preview_or_execute_master_action` | Master Control | Two-step (`confirm: false` / `confirm: true`) pause/resume campaign (Postgres + Smartlead), complete zombies, suppress email, or reclassify reply. |
| 15 | `analyze_leads_by_category_brand_designation` | Lead Segmentation | Groups and ranks all `71,659` leads by **Category** (49 verticals), **Brand/Company**, and **Designation/Role** (CMO, VP, Brand Manager, Founder) with uncontacted vs. opened vs. replied counts. |
| 16 | `create_and_align_campaign` | Campaign Builder | End-to-end campaign builder: accepts **CSV file/text/contacts** or **DB filters**, runs informational collision history check (without blocking repeated contacts), formats emails in official TBM HTML + signature, aligns to the `3,400` daily limit with a step-by-step calendar timeline, writes to Postgres, and pushes to Smartlead with live webhook registration. |
| 17 | `inspect_and_sync_campaign_live` | Live Ops & Webhook | Replaces manual UI/Smartlead checking: inspects Postgres + Smartlead live status, verifies & auto-repairs the Smartlead webhook (`https://tbmoutreach.tech/api/webhooks/smartlead`), and returns sent today, total sent, step-by-step performance, and verified repliers in IST. |
| 18 | `update_campaign_and_leads` | Live Campaign Editor | Edits any existing campaign across **both Postgres and Smartlead**: replace/edit email sequence steps, add/update/remove leads, rename campaign, reassign owner, change schedule/mailboxes/status, or delete campaign. |

---

## Pillar 4: Problems Discovered During Live Claude Desktop Testing & How We Solved Them

During your live end-to-end testing in Claude Desktop (`MCP Test protocol 1`), we encountered and permanently solved **five critical real-world edge cases**:

### 4.1 Schema Column Mismatch (`"preferredDays"` vs. `"preferredSendDays"`)
- **Problem:** When Claude executed `create_and_align_campaign` with `confirm: true`, PostgreSQL returned `column "preferredDays" of relation "Campaign" does not exist`.
- **Root Cause:** Inspecting `information_schema.columns` on `"Campaign"` showed the column is named `"preferredSendDays"` (`integer[]`), and `"Campaign"` also includes `"totalLeads"` (`integer`).
- **Fix:** Updated the `INSERT INTO "Campaign"` and `UPDATE "Campaign"` queries in [server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L2280-L2284) to use `"preferredSendDays"` (`$7::int[]`) and `"totalLeads"` (`$8`), and removed `c."preferredDays"` from `inspect_and_sync_campaign_live`.

### 4.2 Allowing Master to Connect Repeated Contacts Without Blocking
- **Problem:** When uploading contacts that had already been emailed or had replied in past campaigns, the initial 4-Layer Collision Shield filtered them out (`continue`), whereas Master intentionally re-engages repeated contacts across follow-up waves.
- **Fix:** Changed the default behavior in [server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L1979-L2035) to `blocking_mode: "MASTER_ALLOW_ALL_REPEATED_CONTACTS"`. Every valid uploaded contact is now enrolled into the campaign (`ready_to_enroll_count = total_csv_contacts_uploaded`), while the Collision Shield report is returned as **informational history only** (`net_new_contacts_count`, `repeated_existing_contacts_included_count`, `past_replied_count`, `recent_30d_or_active_in_other_campaign_count`).

### 4.3 Preventing Orphan Smartlead Drafts & Ghost Sync Rows
- **Problem:** Because the earlier attempt created the campaign on Smartlead *before* inserting into Postgres, when the Postgres insert failed on `"preferredDays"`, an orphan draft (`#4702033`) remained on Smartlead. The live VPS background poller then synced `#4702033` back into Postgres as an empty ghost row (`b6856b1b-b0df-488d-85a1-6087fec8b084`) with `0` leads and `0` templates.
- **Fix:**
  1. Re-ordered `create_and_align_campaign` ([server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L2276-L2345)) so **PostgreSQL (`"Campaign"`, `"CampaignStep"`, `"CampaignMailbox"`, `"Lead"`) is written first**; only after the database write succeeds does it create the Smartlead campaign and store `"providerCampaignId"`.
  2. Deleted the orphan Smartlead drafts (`4702012`, `4702033`, `4702049`) and deleted the ghost Postgres row `b6856b1b-b0df-488d-85a1-6087fec8b084`, leaving only the true campaign `cmp_mcp_1795686947521` (`Smartlead #4702060`) with both leads and both sequence steps.

### 4.4 Full Campaign & Lead Editing From Claude (`update_campaign_and_leads`)
- **Problem:** When you asked Claude *"can you update it"*, Claude only had create and pause/resume tools, so it couldn't edit an existing campaign's email templates or leads in place.
- **Fix:** Built tool #18 **`update_campaign_and_leads`** ([server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L2700-L3188)), which updates any existing campaign in place across **both Postgres and Smartlead (`#4702060`)**:
  - Replaces/updates `CampaignStep` rows and syncs `/campaigns/{id}/sequences` on Smartlead.
  - Adds new leads, updates existing leads' custom fields, removes specific emails (`remove_emails`), or replaces all leads (`replace_all_leads`), and updates `"totalLeads"`.
  - Updates campaign name, owner (`Snehal`, `Vatsal`, `Riya`, `Sanika`, `Monu`), schedule, sending mailboxes, or status (`DRAFT`/`ACTIVE`/`PAUSED`), or deletes the campaign completely (`delete_campaign: true`).

### 4.5 Official TheBoredMonkey Email Formatting, Spacing & Signature (`formatTbmEmailHtml`)
- **Problem:** Emails written by Claude appeared in the Compose editor with paragraphs squished together into one block and a plain-text sign-off instead of the official TheBoredMonkey spaced layout and visual signature.
- **Root Cause:**
  1. [api/campaigns/steps.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/campaigns/steps.ts#L31) derived `body_plain` via `.replace(/<[^>]+>/g, "")`, which stripped `</p><p>` without adding `\n\n`.
  2. Tailwind CSS reset `<p>` margins to `0` inside [RichEmailEditor.tsx](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/components/app/campaigns/RichEmailEditor.tsx#L621) when `<p>` tags lacked inline `margin` styles.
  3. Claude's raw output did not include the official TheBoredMonkey HTML signature block with the **Creations & Connections logo** and **4-panel Portfolio Showcase banner**.
- **Fix:**
  1. Built [`formatTbmEmailHtml()`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L300-L364) and [`normalizeTbmMergeTokens()`](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts#L291-L298) in `server/mcp/index.ts`:
     - Automatically normalizes all merge tokens to `{{firstName}}`, `{{lastName}}`, `{{company}}`, `{{category}}`, `{{title}}`.
     - Splits `Hi {{firstName}},`, `Hope you're doing well!`, body paragraphs, and `Looking forward to connecting!` into distinct `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">` blocks.
     - Replaces any plain-text sign-off with `TBM_OFFICIAL_SIGNATURE_HTML` (`Kind Regards,`, `Influencer Relations Team`, clickable `+91 9136852949`, `TheBoredMonkey`, clickable `https://www.theboredmonkey.com/`, and the 2 official `googleusercontent.com/mail-sig/` logo & 4-panel showcase images).
  2. Fixed [api/campaigns/steps.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/campaigns/steps.ts#L31-L37) to preserve `\n\n` paragraph breaks and added `[&_p]:mb-3.5` to [RichEmailEditor.tsx](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/components/app/campaigns/RichEmailEditor.tsx#L621).

---

## Key Files Created & Modified

| File Path | Role in the Architecture |
|---|---|
| [server/mcp/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/index.ts) | Core 18-tool Master MCP engine, `formatTbmEmailHtml` formatter, Smartlead 2-way sync, OpenAPI 3.1 spec generator, and 3-layer Master authentication guard. |
| [server/mcp/stdio.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/mcp/stdio.ts) | Local Claude Desktop JSON-RPC 2.0 `stdio` bridge with automatic port `5433` SSH tunnel self-healing and live `index.ts` hot-reloading. |
| [api/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/index.ts) & [web/vite.config.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/web/vite.config.ts) | HTTP routing mounts for `/api/mcp`, `/api/mcp/openapi.json`, and `/api/mcp/tools/:toolName` in both local dev and production. |
| [api/campaigns/steps.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/campaigns/steps.ts) & [RichEmailEditor.tsx](file:///Users/tbmmonkey/Downloads/Email-System--main/web/src/components/app/campaigns/RichEmailEditor.tsx) | Preserves `\n\n` paragraph breaks on sequence reads and renders crisp paragraph spacing (`[&_p]:mb-3.5`) in the visual composer. |
| [server/analytics.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/analytics.ts) & [server/scope.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/scope.ts) | Unified live `today_sent`, shared `3,400` `fleetScope` capacity tracker, and server-side `resolveRequestedScope` (`403` cross-member protection). |
| [server/dbCluster.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/dbCluster.ts) | Fail-fast `DATABASE_URL` vs. `DIRECT_URL` drift detector (`F14`). |
| [ENGINEERING_PRD_AND_ARCHITECTURE.md](file:///Users/tbmmonkey/Downloads/Email-System--main/ENGINEERING_PRD_AND_ARCHITECTURE.md) | Full System PRD, Database Architecture, and Security Audit Closure Runbook (`F1–F16`). |
