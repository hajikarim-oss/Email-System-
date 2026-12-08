/**
 * Gemini 3 Flash Audit & Prune of Existing `org_nodd_men` Roster ($0)
 * -------------------------------------------------------------------
 * Evaluates every active creator in `org_nodd_men` that has NOT yet been
 * graded by Gemini 3 Flash Vision (`source !== 'nodd_precision_v3_gemini'`),
 * archives any creator scoring < 78 or graded MASS_GENERIC / LOW_EFFORT,
 * and stores Gemini's fitScore + aestheticGrade + reasoning on admitted rows.
 */

import { withTenantTransaction } from "../server/pg";
import { NODD_MEN_WORKSPACE_ID } from "../server/nodd_discovery_pipeline";
import { evaluateCreatorWithGemini } from "../server/nodd_gemini_decision_maker";

async function main() {
    const rows = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<any>(
            `SELECT "id", "handle", "fullName", "publicBio", "followersCount", "category",
                    "brandAffinity", "avatarUrl", "primaryEmail", "instagramInsights"
             FROM "Creator"
             WHERE "workspaceId" = $1
               AND "archivedAt" IS NULL
               AND COALESCE("instagramInsights"->>'source', '') <> 'nodd_precision_v3_gemini'
             ORDER BY "followersCount" DESC`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    console.log(`=== Gemini 3 Flash Audit on ${rows.length} existing org_nodd_men creators ===`);
    let kept = 0;
    let archived = 0;
    let errors = 0;

    for (let i = 0; i < rows.length; i += 10) {
        const chunk = rows.slice(i, i + 10);
        const results = await Promise.all(
            chunk.map(async (r) => {
                try {
                    const verdict = await evaluateCreatorWithGemini({
                        handle: String(r.handle || "").replace(/^@/, ""),
                        fullName: String(r.fullName || r.handle || ""),
                        biography: String(r.publicBio || ""),
                        followersCount: Number(r.followersCount || 0),
                        businessCategoryName: r.category || undefined,
                        sourceBrand: r.brandAffinity || undefined,
                        recentCaptions: [],
                        profilePictureUrl: r.avatarUrl || undefined,
                    });
                    return { r, verdict };
                } catch (e: any) {
                    errors++;
                    return null;
                }
            })
        );

        await withTenantTransaction(NODD_MEN_WORKSPACE_ID, async (tx) => {
            for (const item of results) {
                if (!item) continue;
                const { r, verdict } = item;
                const mergedInsights = {
                    ...(r.instagramInsights && typeof r.instagramInsights === "object" ? r.instagramInsights : {}),
                    geminiFitScore: verdict.fitScore,
                    aestheticGrade: verdict.aestheticGrade,
                    geminiReasoning: verdict.reasoning,
                    source: "nodd_precision_v3_gemini",
                };
                if (verdict.decision === "ADMIT") {
                    kept++;
                    await tx(
                        `UPDATE "Creator"
                         SET "category" = $1,
                             "instagramInsights" = $2::jsonb,
                             "updatedAt" = NOW()
                         WHERE "id" = $3`,
                        [verdict.category, JSON.stringify(mergedInsights), r.id]
                    );
                } else {
                    archived++;
                    await tx(
                        `UPDATE "Creator"
                         SET "archivedAt" = NOW(),
                             "instagramInsights" = $1::jsonb,
                             "updatedAt" = NOW()
                         WHERE "id" = $2`,
                        [JSON.stringify(mergedInsights), r.id]
                    );
                }
            }
        });

        if ((i + 5) % 40 === 0 || i + 5 >= rows.length) {
            console.log(`  Progress: ${Math.min(i + 5, rows.length)}/${rows.length} | kept=${kept} | archived=${archived} | errors=${errors}`);
        }
    }

    const finalCount = await withTenantTransaction(NODD_MEN_WORKSPACE_ID, (tx) =>
        tx<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM "Creator" WHERE "workspaceId" = $1 AND "archivedAt" IS NULL`,
            [NODD_MEN_WORKSPACE_ID]
        )
    );

    console.log("\n=== GEMINI AUDIT COMPLETE ===");
    console.log(JSON.stringify({ audited: rows.length, kept, archived, errors, remainingActiveInNoddMen: finalCount[0]?.cnt || 0 }, null, 2));
    process.exit(0);
}

main().catch((e) => {
    console.error("AUDIT FAILED:", e);
    process.exit(1);
});
