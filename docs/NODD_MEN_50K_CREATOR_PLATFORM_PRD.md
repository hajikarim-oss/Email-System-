# PRD v2.1: NODD MEN — Scoped Creator Scouting, Enrichment & Isolated Workspace (Phase 1–4)

> [!IMPORTANT]
> **Strict Scope Lock (Phase 1–4 ONLY):** This PRD covers **only** (1) the **NODD MEN isolated workspace (`org_nodd_men`)** + PostgreSQL RLS tenant isolation, (2) the **Creator Discovery, Hydration, Identity Resolution & Original-Email Extraction pipeline**, and (3) the **NODD MEN Workspace UI & Creator Roster**.
> Outreach, product seeding orders (`CreatorSeedingOrder`), shipment/AWB tracking, Reel ROI, domain warming, and commercial email verification are **excluded from this build**.

---

## 1. Executive Summary (Rebased Engineering Model)

| Dimension | v2.1 Specification |
| :--- | :--- |
| **Tenant / Workspace** | **NODD MEN** (`workspaceId = 'org_nodd_men'`) — first-class tenant in `OrgSwitcher` enforced via **PostgreSQL Row-Level Security (RLS)** |
| **Target Admitted Roster** | **50,000** verified Indian lifestyle / skincare / grooming / GRWM / UGC creators with **provenance-tracked original emails** |
| **Raw Handle Ingestion Target** | **120,000–140,000** unique handles (rebased from 95K to absorb 10–15% Actor retry budget, 5–8% incomplete-record loss, and realistic 40–55% cookie-free email yield) |
| **Hydration Actor Policy** | **Cookie-free maintained Apify Actor (`apify/instagram-profile-scraper`)** — `public_email` explicitly **removed** from yield model to eliminate Instagram session-cookie ban risk |
| **Email Extraction Policy** | **3-stage `$0` cookie-free waterfall** (Bio/captions regex → Playwright JS link-in-bio crawl → YouTube About cross-match) + syntax/junk-domain blocklist (`linktw.in`, `linktr.ee`, `noreply@`, etc.) |
| **Realistic Delivery Timeline** | **24–34 working days (5–7 weeks)** across 4 gated phases |

---

## 2. End-to-End Scoped Architecture (Phase 1–4)

```mermaid
flowchart TD
    subgraph Discovery["Phase 2A: 3-Layer High-Signal Discovery (120K-140K Raw Handles)"]
        L1["Layer 1: 80 Indian Brand-Tagged & Collab Posts\n(apify/instagram-tagged-scraper)"]
        L2["Layer 2: 40 Indian Review / GRWM / UGC Hashtag Reels\n(apify/instagram-hashtag-scraper)"]
        L3["Layer 3: $0 YouTube India Shorts -> IG Cross-Link\n(40-video batched channel extractor)"]
        BATCH[("DiscoveryBatch\n(actorRunId, costUsd, recordsIn/Out)")]
    end

    subgraph Identity["Phase 2B: Hydration, Discard Gate & Identity Resolution"]
        H1["Cookie-Free Batch Hydration\n(apify/instagram-profile-scraper, 100/run, bounded retries)"]
        GATE["Discard Gate (Pre-Enrichment)\nDrop is_private, PERSONAL, <3K followers, Brand/Clinic/Store"]
        IDRES[("CreatorIdentity\n(canonicalKey, platform, rawHandle, confidence)")]
    end

    subgraph Enrichment["Phase 3: 3-Stage Cookie-Free Original-Email Extraction ($0)"]
        E1["Stage 1: Bio + Last 12 Captions Regex ($0)"]
        E2["Stage 2: JS-Rendered Link-in-Bio Crawl (Playwright)\nLinktree, Beacons, Wishlink, Cosmofeed, Stan.store"]
        E3["Stage 3: YouTube About Email Cross-Match ($0)\n+ Junk/Aggregator Domain Blocklist"]
    end

    subgraph Tenant["Phase 1 & 4: RLS-Isolated NODD MEN Workspace (org_nodd_men)"]
        RLS[("PostgreSQL with RLS\nSET LOCAL app.workspace_id = 'org_nodd_men'\nCreator + CreatorIdentity + DiscoveryBatch + CreatorAdmissionEvent")]
        UI["NODD MEN Workspace UI\nFilters: Tier, Sub-Niche, City, Language,\ndiscovery_channel, email_source + CSV Export"]
    end

    L1 & L2 & L3 --> BATCH --> H1 --> GATE --> IDRES
    IDRES --> E1 --> E2 --> E3 --> RLS
    RLS <--> UI
```

---

## 3. Core Engineering Decisions

### 3.1 Cookie-Free Hydration & Rebased Yield Math
- **Actor Selection:** Maintained first-party Apify Actors only:
  - Layer 1: `apify/instagram-tagged-scraper` (Apify Proxy enabled)
  - Layer 2: `apify/instagram-hashtag-scraper` (Apify Proxy enabled)
  - Hydration: `apify/instagram-profile-scraper` (**cookie-free public mode**, ~100 profiles/run, Apify Proxy + bounded retries + dead-letter queue)
- **No Session Cookies:** `public_email` (native IG button) is **removed** from the yield model so we carry **zero Instagram account-ban risk** and zero 200 req/cookie/day rotation overhead.
- **Rebased Funnel Math:**
  - `130,000` raw discovered handles
  - `- 8%` incomplete records / dead-letter after retries → `~119,600` hydrated
  - `- 15%` Personal / Private / `<3K` / Brand-Store discard gate → `~101,600` qualified Indian Business/Creator profiles
  - `× 50%` 3-stage cookie-free email yield (Bio regex + Playwright JS link-in-bio + YouTube About) → **`~50,800` original emails extracted**.

### 3.2 Identity Resolution & Provenance Schema
Every creator, identity link, discovery run, and admission decision is auditable:

1. **`DiscoveryBatch`:** Tracks every Actor/feeder run (`id`, `workspaceId`, `channel`, `sourceList`, `actorRunId`, `costUsd`, `recordsIn`, `recordsOut`, `incompleteCount`, `status`, `createdAt`, `completedAt`).
2. **`CreatorIdentity`:** Canonical dedup authority (`id`, `workspaceId`, `creatorId`, `canonicalKey`, `platform`, `platformHandle`, `rawHandle`, `platformUserId`, `confidence`, `discoveryChannel`, `discoveryBatchId`, `createdAt`).
   - Exact `(workspaceId, platform, platformHandle)` auto-merges; fuzzy cross-handle matches route to review queue.
3. **`CreatorAdmissionEvent`:** Immutable audit log of every `ADMITTED`, `REJECTED`, `ARCHIVED`, and `MERGED` transition with `reason`, `actor`, and metadata JSON.
4. **Provenance & Soft-Delete Columns on `"Creator"`:**
   - `emailSource` (`bio_regex | external_link_crawl | youtube_about | agency_desk | enriched_db | manual`)
   - `discoveryChannel` (`brand_tagged | hashtag | youtube_crosslink | manual`)
   - `discoveryBatchId` (`TEXT REFERENCES "DiscoveryBatch"("id")`)
   - `rawHandle` (`TEXT`)
   - `archivedAt` (`TIMESTAMPTZ`)
5. **Required Roster Indexes:**
   - `("workspaceId", "followersCount" DESC)`
   - `("workspaceId", "discoveryChannel", "createdAt" DESC)`

### 3.3 PostgreSQL Row-Level Security (RLS) + Transaction-Scoped Tenant Context
- PostgreSQL RLS (`ENABLE ROW LEVEL SECURITY`) is enabled on `"Creator"`, `"CreatorIdentity"`, `"DiscoveryBatch"`, `"CreatorAdmissionEvent"`, `"CreatorHarvestQueue"`, `"CreatorCampaign"`, and `"CreatorTemplate"`.
- Every tenant-scoped DB operation runs through `withTenantTransaction(workspaceId, async (txQuery) => { ... })` in [pg.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/server/pg.ts), executing `SELECT set_config('app.workspace_id', $1, true)` as the first statement inside the transaction so connection pooling never leaks session state.
- **Automated CI Cross-Tenant Leak Test** ([test_nodd_men_tenant_isolation.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/scripts/test_nodd_men_tenant_isolation.ts)): **5/5 PASSED** on `tbm_prod`.

---

## 4. 4-Phase Delivery Plan (5–7 Weeks)

| Phase | Duration | Status | Scope | Exit Gate |
| :--- | :---: | :---: | :--- | :--- |
| **Phase 1: Foundations** | **5–7 days** | **DONE** | Provision `org_nodd_men` + `UserTeam`; add `CreatorIdentity`, `DiscoveryBatch`, `CreatorAdmissionEvent`, provenance columns + indexes; PostgreSQL RLS + `withTenantTransaction` + CI leak test. | CI leak test passes `5/5` (`org_troops_outreach` invisible to `org_nodd_men`). |
| **Phase 2: Discovery + Hydration** | **7–10 days** | **Next** | Maintained Apify Brand-Tagged (Layer 1) + Hashtag (Layer 2) + YouTube v3 (Layer 3) with checkpointing, per-run cost caps, dead-letter retries, cookie-free `apify/instagram-profile-scraper` hydration, discard gate, and `CreatorIdentity` dedup. | 500-handle dry run has `<15%` record-level loss and 100% populated `discoveryChannel` + `discoveryBatchId`. |
| **Phase 3: Enrichment** | **5–7 days** | Pending | Bio + last 12 captions regex + Playwright JS-rendered link-in-bio crawl (`linktr.ee`, `beacons.ai`, `wishlink`, `cosmofeed`) + YouTube About cross-match + junk/aggregator email blocklist. | On 2,000-handle sample: original email yield `>= 40%` with 100% populated `emailSource`. |
| **Phase 4: Workspace UI + Roster** | **7–10 days** | Pending | `NODD MEN` workspace branding in shell; roster filters (`tier`, `sub-niche`, `city`, `language`, `discovery_channel`, `email_source`); creator provenance & admission-event drawer; HMAC-signed single-use expiring token on intake form. | PM filters `"brand_tagged + Skincare + Nano + Email Ready + last 7d"` and exports CSV in `<30s` at 50K rows. |

---

## 5. Rebased Unit Economics (Phase 1–4)

| Line Item | Estimated Cost |
| :--- | :---: |
| Apify Brand-Tagged + Hashtag Discovery (120K–140K raw handles + 15% retry budget) | ~$100–$140 |
| Apify Cookie-Free Batch Profile Hydration (~120K–140K profiles) | ~$200–$290 |
| 3-Stage `$0` Email Extraction (Bio + Playwright Link-in-Bio + YouTube About) | $0 |
| **Total One-Time Data Cost (50K Original-Email Creators)** | **~$300–$430** (`~₹0.50–₹0.72`/creator) |
