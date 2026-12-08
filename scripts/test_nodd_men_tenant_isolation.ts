/**
 * Phase 1 CI Cross-Tenant Leak Test (scripts/test_nodd_men_tenant_isolation.ts)
 * ----------------------------------------------------------------------------
 * Proves PostgreSQL Row-Level Security (RLS) + `withTenantTransaction` enforces
 * zero cross-tenant leakage between `org_troops_outreach` and `org_nodd_men`,
 * EVEN WHEN queries omit a `WHERE "workspaceId" = ...` predicate.
 */

import assert from "node:assert/strict";
import { pgQuery, withTenantTransaction } from "../server/pg";

async function run() {
    const suffix = Date.now().toString(36);
    const troopsCreatorId = `ci_troops_${suffix}`;
    const noddCreatorId = `ci_nodd_${suffix}`;
    const troopsHandle = `@ci_troops_leak_${suffix}`;
    const noddHandle = `@ci_nodd_leak_${suffix}`;
    const troopsBatchId = `ci_batch_troops_${suffix}`;
    const noddBatchId = `ci_batch_nodd_${suffix}`;

    console.log("=== Phase 1 CI Cross-Tenant Leak Test (org_troops_outreach <-> org_nodd_men) ===");

    try {
        // 1. Verify team_nodd_men exists
        const teams = await pgQuery<{ id: string; name: string }>(
            `SELECT "id", "name" FROM "Team" WHERE "id" = 'team_nodd_men'`
        );
        assert.equal(teams.length, 1, "team_nodd_men must exist in Team table");
        assert.equal(teams[0].name, "NODD MEN");
        console.log("PASS 1: team_nodd_men ('NODD MEN') provisioned in Team table");

        // 2. Seed sentinel records in org_troops_outreach
        await withTenantTransaction("org_troops_outreach", async (tx) => {
            await tx(
                `INSERT INTO "DiscoveryBatch" ("id", "workspaceId", "channel", "status")
                 VALUES ($1, 'org_troops_outreach', 'brand_tagged', 'COMPLETED')`,
                [troopsBatchId]
            );
            await tx(
                `INSERT INTO "Creator" (
                    "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "category", "intakeToken",
                    "primaryEmail", "emailSource", "smtpStatus", "discoveryChannel", "discoveryBatchId",
                    "rawHandle", "followersCount", "createdAt", "updatedAt"
                 ) VALUES (
                    $1, 'org_troops_outreach', $2, 'instagram', 'CI Troops Sentinel', 'https://instagram.com/ci_troops', 'Lifestyle', $4,
                    'troops.sentinel@example.com', 'bio_regex', 'VALID', 'brand_tagged', $3,
                    $2, 25000, NOW(), NOW()
                 )`,
                [troopsCreatorId, troopsHandle, troopsBatchId, `tok_ci_t_${suffix}`]
            );
            await tx(
                `INSERT INTO "CreatorIdentity" (
                    "id", "workspaceId", "creatorId", "canonicalKey", "platform", "platformHandle", "rawHandle", "discoveryChannel", "discoveryBatchId"
                 ) VALUES ($1, 'org_troops_outreach', $2, $3, 'instagram', $3, $4, 'brand_tagged', $5)`,
                [`ci_id_t_${suffix}`, troopsCreatorId, `ci_troops_leak_${suffix}`, troopsHandle, troopsBatchId]
            );
            await tx(
                `INSERT INTO "CreatorAdmissionEvent" ("id", "workspaceId", "creatorId", "handle", "action", "reason", "actor")
                 VALUES ($1, 'org_troops_outreach', $2, $3, 'ADMITTED', 'ci_seed', 'ci_test')`,
                [`ci_ev_t_${suffix}`, troopsCreatorId, troopsHandle]
            );
        });
        console.log("PASS 2: Seeded sentinel rows in org_troops_outreach (Creator + Identity + Batch + AdmissionEvent)");

        // 3. Authenticate as org_nodd_men and query WITHOUT ANY WHERE workspaceId clause!
        await withTenantTransaction("org_nodd_men", async (tx) => {
            const leakedCreators = await tx(`SELECT "id" FROM "Creator" WHERE "id" = $1`, [troopsCreatorId]);
            const leakedBatches = await tx(`SELECT "id" FROM "DiscoveryBatch" WHERE "id" = $1`, [troopsBatchId]);
            const leakedIds = await tx(`SELECT "id" FROM "CreatorIdentity" WHERE "creatorId" = $1`, [troopsCreatorId]);
            const leakedEvents = await tx(`SELECT "id" FROM "CreatorAdmissionEvent" WHERE "creatorId" = $1`, [troopsCreatorId]);

            assert.equal(leakedCreators.length, 0, "RLS VIOLATION: org_nodd_men saw org_troops_outreach Creator!");
            assert.equal(leakedBatches.length, 0, "RLS VIOLATION: org_nodd_men saw org_troops_outreach DiscoveryBatch!");
            assert.equal(leakedIds.length, 0, "RLS VIOLATION: org_nodd_men saw org_troops_outreach CreatorIdentity!");
            assert.equal(leakedEvents.length, 0, "RLS VIOLATION: org_nodd_men saw org_troops_outreach CreatorAdmissionEvent!");
        });
        console.log("PASS 3: org_nodd_men saw 0/4 sentinel rows from org_troops_outreach (PostgreSQL RLS enforced!)");

        // 4. Verify org_nodd_men CANNOT insert a row tagged with org_troops_outreach
        let crossInsertBlocked = false;
        try {
            await withTenantTransaction("org_nodd_men", async (tx) => {
                await tx(
                    `INSERT INTO "DiscoveryBatch" ("id", "workspaceId", "channel", "status")
                     VALUES ($1, 'org_troops_outreach', 'brand_tagged', 'RUNNING')`,
                    [`ci_illegal_${suffix}`]
                );
            });
        } catch (err: any) {
            if (String(err?.message || "").toLowerCase().includes("row-level security")) {
                crossInsertBlocked = true;
            }
        }
        assert.equal(crossInsertBlocked, true, "RLS VIOLATION: org_nodd_men was allowed to INSERT into org_troops_outreach!");
        console.log("PASS 4: Cross-tenant INSERT blocked by PostgreSQL RLS WITH CHECK policy");

        // 5. Seed sentinel in org_nodd_men and verify org_troops_outreach cannot see it
        await withTenantTransaction("org_nodd_men", async (tx) => {
            await tx(
                `INSERT INTO "DiscoveryBatch" ("id", "workspaceId", "channel", "status")
                 VALUES ($1, 'org_nodd_men', 'hashtag', 'COMPLETED')`,
                [noddBatchId]
            );
            await tx(
                `INSERT INTO "Creator" (
                    "id", "workspaceId", "handle", "platform", "fullName", "profileUrl", "category", "intakeToken",
                    "primaryEmail", "emailSource", "smtpStatus", "discoveryChannel", "discoveryBatchId",
                    "rawHandle", "followersCount", "createdAt", "updatedAt"
                 ) VALUES (
                    $1, 'org_nodd_men', $2, 'instagram', 'CI NODD MEN Sentinel', 'https://instagram.com/ci_nodd', 'Skincare', $4,
                    'nodd.sentinel@example.com', 'external_link_crawl', 'VALID', 'hashtag', $3,
                    $2, 42000, NOW(), NOW()
                 )`,
                [noddCreatorId, noddHandle, noddBatchId, `tok_ci_n_${suffix}`]
            );
            const own = await tx(`SELECT "id" FROM "Creator" WHERE "id" = $1`, [noddCreatorId]);
            assert.equal(own.length, 1, "org_nodd_men must read its own Creator row");
        });

        await withTenantTransaction("org_troops_outreach", async (tx) => {
            const leakedFromNodd = await tx(`SELECT "id" FROM "Creator" WHERE "id" = $1`, [noddCreatorId]);
            assert.equal(leakedFromNodd.length, 0, "RLS VIOLATION: org_troops_outreach saw org_nodd_men Creator!");
        });
        console.log("PASS 5: org_nodd_men reads its own rows; org_troops_outreach sees 0 org_nodd_men rows");

        console.log("\nALL 5/5 PHASE 1 CROSS-TENANT RLS ISOLATION TESTS PASSED!");
    } finally {
        // Cleanup sentinels cleanly inside each respective tenant context
        await withTenantTransaction("org_troops_outreach", async (tx) => {
            await tx(`DELETE FROM "CreatorAdmissionEvent" WHERE "creatorId" = $1`, [troopsCreatorId]).catch(() => {});
            await tx(`DELETE FROM "CreatorIdentity" WHERE "creatorId" = $1`, [troopsCreatorId]).catch(() => {});
            await tx(`DELETE FROM "Creator" WHERE "id" = $1`, [troopsCreatorId]).catch(() => {});
            await tx(`DELETE FROM "DiscoveryBatch" WHERE "id" = $1`, [troopsBatchId]).catch(() => {});
        }).catch(() => {});
        await withTenantTransaction("org_nodd_men", async (tx) => {
            await tx(`DELETE FROM "Creator" WHERE "id" = $1`, [noddCreatorId]).catch(() => {});
            await tx(`DELETE FROM "DiscoveryBatch" WHERE "id" = $1`, [noddBatchId]).catch(() => {});
        }).catch(() => {});
    }
    process.exit(0);
}

run().catch((err) => {
    console.error("LEAK TEST FAILED:", err);
    process.exit(1);
});
