/**
 * End-to-End Automated Test Suite for External Partner Creator API (/api/v1/external/creators)
 * Runs 100% locally against an in-memory QueryFn mock (zero mutations to production PostgreSQL!).
 *
 * Run: npx tsx scripts/test_partner_creators_api.ts
 */
import * as assert from "node:assert";
import * as http from "node:http";
import { createPartnerCreatorsHandler } from "../api/v1/partner-creators";
import type { QueryFn } from "../server/types";

const TEST_API_KEY = "tbm_cp_test_key_9f8e7d6c5b4a3210";
process.env.CAMPAIGN_PANEL_API_KEY = TEST_API_KEY;

// Minimal in-memory Creator table backing QueryFn for deterministic zero-DB tests
const store = new Map<string, any>();

const mockQuery: QueryFn = async <T = any>(sql: string, params: any[] = []): Promise<T[]> => {
    const q = sql.replace(/\s+/g, " ").trim();

    if (/^ALTER TABLE|^CREATE INDEX|^CREATE EXTENSION/i.test(q)) {
        return [];
    }

    // SELECT * FROM "Creator" WHERE "workspaceId" = $1 AND LOWER(REPLACE("handle", '@', '')) = $2
    if (/SELECT \* FROM "Creator" WHERE "workspaceId" = \$1 AND LOWER\(REPLACE\("handle", '@', ''\)\) = \$2/i.test(q)) {
        const [ws, clean] = params;
        for (const row of store.values()) {
            if (row.workspaceId === ws && row.handle.replace(/^@/, "").toLowerCase() === clean) {
                return [{ ...row }] as T[];
            }
        }
        return [];
    }

    // getCreatorById: SELECT * FROM "Creator" WHERE "id" = $1
    if (/SELECT \* FROM "Creator" WHERE "id" = \$1/i.test(q)) {
        const row = store.get(params[0]);
        return row ? ([{ ...row }] as T[]) : [];
    }

    // INSERT INTO "Creator" (...)
    if (/^INSERT INTO "Creator"/i.test(q)) {
        const [
            id, workspaceId, handle, fullName, profileUrl,
            primaryEmail, whatsappNumber, city, state, pincode, shippingAddress,
            category, subGenres, languages, collabType, commercialRates,
            managementType, agencyName, brandAffinity, contentDescription, upiId,
            discoveryKeyword, intakeToken,
        ] = params;
        const row = {
            id,
            workspaceId,
            handle,
            platform: "instagram",
            fullName,
            profileUrl,
            primaryEmail,
            whatsappNumber,
            city,
            state,
            pincode,
            shippingAddress,
            category,
            subGenres,
            languages,
            collabType,
            commercialRates: commercialRates ? JSON.parse(commercialRates) : null,
            managementType,
            agencyName,
            brandAffinity,
            contentDescription,
            upiId,
            discoveryKeyword,
            intakeToken,
            intakeStatus: "SCRAPED_BASELINE",
            intakeCompletionPct: 25,
            followersCount: 42000,
            indiaSignal: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        store.set(id, row);
        return [row] as T[];
    }

    // UPDATE "Creator" SET ... WHERE "id" = $1
    if (/^UPDATE "Creator" SET /i.test(q)) {
        const id = params[0];
        const row = store.get(id);
        if (!row) return [];
        const setPart = q.slice(q.indexOf("SET ") + 4, q.lastIndexOf(" WHERE"));
        const assignments = setPart.split(",").map((s) => s.trim());
        for (const a of assignments) {
            const m = a.match(/^"([^"]+)"\s*=\s*\$(\d+)(::jsonb)?$/);
            if (m) {
                const col = m[1];
                const val = params[Number(m[2]) - 1];
                row[col] = m[3] ? JSON.parse(val) : val;
            }
        }
        row.updatedAt = new Date().toISOString();
        store.set(id, row);
        return [row] as T[];
    }

    // searchCreators count & list queries
    if (/SELECT COUNT\(\*\)/i.test(q)) {
        return [{ total: store.size, count: store.size } as any];
    }
    if (/FROM "Creator"/i.test(q)) {
        return Array.from(store.values()) as T[];
    }

    return [];
};

async function runTests() {
    const handler = createPartnerCreatorsHandler(mockQuery, { disableEnrich: true });
    const server = http.createServer((req, res) => {
        void handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/v1/external/creators`;

    const headers = {
        "Content-Type": "application/json",
        "X-API-Key": TEST_API_KEY,
        "X-Source-App": "campaign_panel",
        "X-Actor-Email": "pm@theboredmonkey.com",
    };

    try {
        // 1. Auth rejection (missing key)
        const rUnauth = await fetch(base);
        assert.strictEqual(rUnauth.status, 401, "Missing key must return 401");

        // 2. Auth rejection (wrong key)
        const rBadKey = await fetch(base, { headers: { "X-API-Key": "wrong_key" } });
        assert.strictEqual(rBadKey.status, 401, "Wrong key must return 401");

        // 3. Hard DELETE blocked
        const rDel = await fetch(`${base}/@testcreator`, { method: "DELETE", headers });
        assert.strictEqual(rDel.status, 405, "DELETE must return 405");

        // 4. POST create new creator from full Instagram URL
        const rCreate = await fetch(base, {
            method: "POST",
            headers,
            body: JSON.stringify({
                handle: "https://www.instagram.com/Ananya.StyleGuide/?hl=en",
                fullName: "Ananya Sharma",
                primaryEmail: "Ananya@Example.com",
                category: "Fashion",
                city: "Mumbai",
                languages: ["English", "Hinglish"],
                commercialRates: { reelInr: 18000 },
            }),
        });
        assert.strictEqual(rCreate.status, 201, "New creator should return 201");
        const jCreate: any = await rCreate.json();
        assert.strictEqual(jCreate.action, "created");
        assert.strictEqual(jCreate.creator.handle, "@ananya.styleguide");
        assert.strictEqual(jCreate.creator.primaryEmail, "ananya@example.com");

        // 5. POST same handle again -> non-destructive merge (no duplicate, preserves email, adds WhatsApp)
        const rMerge = await fetch(base, {
            method: "POST",
            headers,
            body: JSON.stringify({
                handle: "@ananya.styleguide",
                primaryEmail: "",
                whatsappNumber: "+919876543210",
                agencyName: "Chtrbox Talent",
                languages: ["Hindi"],
            }),
        });
        assert.strictEqual(rMerge.status, 200, "Existing creator upsert should return 200");
        const jMerge: any = await rMerge.json();
        assert.strictEqual(jMerge.action, "merged");
        assert.strictEqual(store.size, 1, "Must NOT create duplicate row");
        assert.strictEqual(jMerge.creator.primaryEmail, "ananya@example.com", "Blank email must NOT erase existing email");
        assert.strictEqual(jMerge.creator.whatsappNumber, "+919876543210");
        assert.deepStrictEqual(jMerge.creator.languages, ["English", "Hinglish", "Hindi"]);

        // 6. PATCH allowlist enforcement (blocks followersCount & workspaceId tampering)
        const rPatch = await fetch(`${base}/ananya.styleguide`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({
                city: "Bengaluru",
                followersCount: 9999999,
                workspaceId: "hacked_ws",
                commercialRates: { storyInr: 5000 },
            }),
        });
        assert.strictEqual(rPatch.status, 200);
        const jPatch: any = await rPatch.json();
        assert.strictEqual(jPatch.creator.city, "Bengaluru");
        assert.strictEqual(jPatch.creator.followersCount, 42000, "followersCount must NOT be overwritten");
        assert.strictEqual(jPatch.creator.workspaceId, "org_troops_outreach", "workspaceId must NOT be overwritten");
        assert.strictEqual(jPatch.creator.commercialRates.reelInr, 18000);
        assert.strictEqual(jPatch.creator.commercialRates.storyInr, 5000);

        // 7. GET single creator by handle
        const rGet = await fetch(`${base}/@ananya.styleguide`, { headers });
        assert.strictEqual(rGet.status, 200);
        const jGet: any = await rGet.json();
        assert.strictEqual(jGet.creator.city, "Bengaluru");

        // 8. POST /batch upsert
        const rBatch = await fetch(`${base}/batch`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                creators: [
                    { handle: "ananya.styleguide", state: "Karnataka" },
                    { handle: "rohan_tech_in", fullName: "Rohan Tech", category: "Tech", city: "Delhi" },
                    { handle: "!!!invalid", fullName: "Bad Row" },
                ],
            }),
        });
        assert.strictEqual(rBatch.status, 200);
        const jBatch: any = await rBatch.json();
        assert.strictEqual(jBatch.created, 1);
        assert.strictEqual(jBatch.merged, 1);
        assert.strictEqual(jBatch.failed, 1);
        assert.strictEqual(store.size, 2);

        // 9. GET /export?format=csv
        const rCsv = await fetch(`${base}/export?format=csv`, { headers });
        assert.strictEqual(rCsv.status, 200);
        const csvText = await rCsv.text();
        assert.ok(csvText.includes("@ananya.styleguide"), "CSV must include @ananya.styleguide");
        assert.ok(csvText.includes("@rohan_tech_in"), "CSV must include @rohan_tech_in");

        console.log("✅ ALL 9 PARTNER CREATOR API E2E TESTS PASSED!");
    } finally {
        server.close();
    }
}

runTests().catch((err) => {
    console.error("❌ Partner Creator API Test Failed:", err);
    process.exit(1);
});
