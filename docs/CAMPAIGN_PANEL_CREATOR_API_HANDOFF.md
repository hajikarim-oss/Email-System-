# TBM Creator Database — External Partner API Handoff Guide (Campaign Panel)

> **API Base URL (Production):** `https://<your-troops-api-domain>/api/v1/external/creators`  
> **Auth Method:** Server-to-server `X-API-Key` header (never expose in browser frontend!)  
> **Scope:** Read, Search, Filter, Export (`CSV`/`JSON`), Add/Upsert, Batch Upsert, and Allowlisted Edit (`DELETE` is disabled by design)

---

## 1. One-Time Setup on Troops Server (For TBM Owner)

1. Generate a strong API key on your machine:
   ```bash
   echo "tbm_cp_$(openssl rand -hex 24)"
   ```
2. Add these 2 environment variables to your Troops server `.env` (and restart API after deploying [api/v1/partner-creators.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/v1/partner-creators.ts) + [api/index.ts](file:///Users/tbmmonkey/Downloads/Email-System--main/api/index.ts)):
   ```env
   CAMPAIGN_PANEL_API_KEY=tbm_cp_<generated_key>
   CAMPAIGN_PANEL_ALLOWED_ORIGINS=https://<campaign-panel-domain>
   ```
   *(For zero-downtime key rotation later, pass comma-separated keys in `PARTNER_CREATOR_API_KEYS=key_old,key_new`.)*
3. Share **only** the Base URL + `CAMPAIGN_PANEL_API_KEY` + this document with the Campaign Panel developer.

---

## 2. Authentication & Security Rules (For Campaign Panel Developer)

- **Always proxy through your Campaign Panel backend** — store `TBM_CREATOR_API_KEY` in your backend `.env`, NEVER in client-side React/Next.js public bundles.
- Send these headers on every request:
  ```http
  X-API-Key: <TBM_CREATOR_API_KEY>
  X-Source-App: campaign_panel
  X-Actor-Email: <logged-in-pm-email@company.com>
  Content-Type: application/json
  ```
- **Rate Limits:** `120` requests/minute on standard endpoints; `10` requests/minute on `/export`.
- **Hard `DELETE` is disabled** (`405 Method Not Allowed`) to protect the shared creator database.

---

## 3. Endpoints & Copy-Paste Examples

### A. Search, Filter & Paginate Creators
`GET /api/v1/external/creators`

**Query Parameters:**
- `search` — name, `@handle`, Instagram URL, bio, or keyword
- `category`, `subGenre`, `city`, `language`, `agency`, `brand`
- `tier` — `all | nano | micro | mid | macro | mega`
- `channel` — `all | email | phone | dual`
- `intakeStatus` — `all | SCRAPED_BASELINE | INVITATION_SENT | FORM_OPENED | PARTIALLY_FILLED | COMPLETED`
- `verifiedIndianOnly` — `true | false`
- `sortBy` — `followersCount | fullName | createdAt | intakeCompletionPct | handle` (`reverse=true` for ASC)
- `limit` (`1–200`, default `50`), `offset` (default `0`)

```bash
curl -s "https://<YOUR_API_DOMAIN>/api/v1/external/creators?category=Fashion&city=Mumbai&verifiedIndianOnly=true&limit=25&offset=0" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY"
```

---

### B. Get Live Filter Dropdown Facets
`GET /api/v1/external/creators/facets`

```bash
curl -s "https://<YOUR_API_DOMAIN>/api/v1/external/creators/facets" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY"
```

---

### C. Get Single Creator (by ID or `@handle`)
`GET /api/v1/external/creators/:idOrHandle`

```bash
curl -s "https://<YOUR_API_DOMAIN>/api/v1/external/creators/@rahulkumarkhurana01" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY"
```

---

### D. Export Filtered Creators (`CSV` or `JSON`)
`GET /api/v1/external/creators/export?format=csv` (or `format=json`)

```bash
curl -s "https://<YOUR_API_DOMAIN>/api/v1/external/creators/export?format=csv&category=Tech&verifiedIndianOnly=true&limit=200" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY" \
  -o creators_export.csv
```

---

### E. Add or Upsert a Creator (Auto-Deduplicates & Auto-Enriches!)
`POST /api/v1/external/creators`

- Accepts `@handle`, `handle`, or a full Instagram URL (`https://www.instagram.com/handle/`).
- **If the creator already exists:** Returns `200` (`action: "merged"`) and fills only missing fields — **never creates duplicates and never overwrites existing verified data with blanks**.
- **If brand new:** Returns `201` (`action: "created"`) and triggers background Meta Graph / YouTube enrichment (`enrichmentQueued: true`).

```bash
curl -s -X POST "https://<YOUR_API_DOMAIN>/api/v1/external/creators" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY" \
  -H "X-Source-App: campaign_panel" \
  -H "X-Actor-Email: pm@theboredmonkey.com" \
  -H "Content-Type: application/json" \
  -d '{
    "handle": "https://www.instagram.com/ananya.styleguide/",
    "fullName": "Ananya Sharma",
    "primaryEmail": "ananya@example.com",
    "whatsappNumber": "+919876543210",
    "city": "Mumbai",
    "category": "Fashion",
    "languages": ["English", "Hinglish"],
    "commercialRates": { "reelInr": 18000, "storyInr": 5000 }
  }'
```

---

### F. Bulk Upsert Creators (Up to 50 per Request)
`POST /api/v1/external/creators/batch`

```bash
curl -s -X POST "https://<YOUR_API_DOMAIN>/api/v1/external/creators/batch" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY" \
  -H "X-Source-App: campaign_panel" \
  -H "Content-Type: application/json" \
  -d '{
    "creators": [
      { "handle": "@creator_one", "city": "Delhi", "category": "Tech" },
      { "handle": "@creator_two", "whatsappNumber": "+919999988888", "commercialRates": { "reelInr": 12000 } }
    ]
  }'
```

---

### G. Edit an Existing Creator (Allowlisted Fields Only)
`PATCH /api/v1/external/creators/:idOrHandle`

**Editable Allowlist:**
`fullName`, `primaryEmail`, `whatsappNumber`, `city`, `state`, `pincode`, `shippingAddress`, `category`, `subGenres`, `languages`, `collabType`, `commercialRates`, `managementType`, `agencyName`, `brandAffinity`, `contentDescription`, `upiId`, `profileUrl`.

**Protected System Fields (Ignored on `PATCH`):**
`id`, `workspaceId`, `followersCount`, `indiaSignal`, `igLastSyncedAt`.

```bash
curl -s -X PATCH "https://<YOUR_API_DOMAIN>/api/v1/external/creators/@ananya.styleguide" \
  -H "X-API-Key: $TBM_CREATOR_API_KEY" \
  -H "X-Actor-Email: pm@theboredmonkey.com" \
  -H "Content-Type: application/json" \
  -d '{
    "city": "Bengaluru",
    "commercialRates": { "reelInr": 22000 },
    "agencyName": "Chtrbox Talent"
  }'
```

---

## 4. Drop-In TypeScript Client (For Campaign Panel Backend)

```ts
const BASE_URL = process.env.TBM_CREATOR_API_URL!; // https://<domain>/api/v1/external/creators
const API_KEY = process.env.TBM_CREATOR_API_KEY!;

async function tbmCreatorFetch(path: string, init: RequestInit = {}, actorEmail?: string) {
    const res = await fetch(`${BASE_URL}${path}`, {
        ...init,
        headers: {
            "Content-Type": "application/json",
            "X-API-Key": API_KEY,
            "X-Source-App": "campaign_panel",
            ...(actorEmail ? { "X-Actor-Email": actorEmail } : {}),
            ...(init.headers || {}),
        },
    });
    if (!res.ok) throw new Error(`TBM Creator API ${res.status}: ${await res.text()}`);
    return res.headers.get("content-type")?.includes("text/csv") ? res.text() : res.json();
}

export const tbmCreators = {
    search: (qs: Record<string, string>) => tbmCreatorFetch(`?${new URLSearchParams(qs)}`),
    facets: () => tbmCreatorFetch(`/facets`),
    get: (idOrHandle: string) => tbmCreatorFetch(`/${encodeURIComponent(idOrHandle)}`),
    exportCsv: (qs: Record<string, string>) => tbmCreatorFetch(`/export?format=csv&${new URLSearchParams(qs)}`),
    upsert: (payload: Record<string, any>, actorEmail?: string) =>
        tbmCreatorFetch(``, { method: "POST", body: JSON.stringify(payload) }, actorEmail),
    batchUpsert: (creators: Record<string, any>[], actorEmail?: string) =>
        tbmCreatorFetch(`/batch`, { method: "POST", body: JSON.stringify({ creators }) }, actorEmail),
    edit: (idOrHandle: string, patch: Record<string, any>, actorEmail?: string) =>
        tbmCreatorFetch(`/${encodeURIComponent(idOrHandle)}`, { method: "PATCH", body: JSON.stringify(patch) }, actorEmail),
};
```

---

## 5. Automated Verification (Already Passing Locally)

Run locally anytime with:
```bash
npx tsx scripts/test_partner_creators_api.ts
```
Verified **9/9 E2E tests passing**: missing/invalid key `401`, hard `DELETE` blocked `405`, URL handle normalization `201`, non-destructive upsert merge `200`, `PATCH` allowlist blocking `followersCount`/`workspaceId` tampering, single lookup, batch upsert, and CSV export.
