# TheBoredMonkey Outreach Engine — Architectural & Governance Decisions (`DECISIONS.md`)

**Status:** Active & Enforced in Code (`server/automation/brain/pie/**`, `api/brain.ts`, `web/src/**`)  
**Last Updated:** November 26, 2026  

---

## Decision 1: Non-Negotiable Human Approval & Bulk-Approval Policy for PIE Emails

> **Bulk approval is permitted ONLY for `GAP_DERIVED` emails with `validatorPass = true`, zero HARD violations, and no `data_inconsistency` / `category_uncertain` / `enterprise_tier` flags.**
>
> **Fast-fallback (`FAST_FALLBACK_ASSEMBLY`) emails always require individual review, regardless of validator status.**  
> *Rationale:* Fallback is template-shaped, and templates look clean even when the personalization is wrong. The 10-point validator checks facts, not fit. A fallback email to the wrong persona at the right company will pass the validator and still be wrong.
>
> **Held (`HELD`) leads are never bulk-approvable.** That is the definition of held.

---

## Decision 2: Strict Proof Hygiene & Anti-Fabrication Contract (`CapabilityProof`)

1. **No Unapproved Case Studies in Any Path:** Neither the `GAP_DERIVED` primary writer nor the `FAST_FALLBACK_ASSEMBLY` fallback path may cite a case study unless it exists in `"CapabilityProof"` with `"approvedToMention" = true`.
2. **Strength Contract:** Every approved proof must have a named client (`clientName`), a numeric metric (`metricValue`), a verbatim approved metric string (`metricRaw`), and a canonical category (`categoryKey`). Qualitative-only references (e.g., *GarbhaGudi IVF*, *Neeman's*, *Blue Tyga*, *PNG Jewellers*) must remain `approvedToMention = false` until the owner verifies and approves a quantitative metric in `/app/brain/approvals`.
3. **Current 10 Approved Proofs Across 6 Named Clients (`approvedToMention = true`):**
   - **Atomberg** (`3` proofs across 3 capabilities in `consumer_tech`):
     1. `youtube_sov_seeding`: *"15% to 64% YouTube SOV (100M+ views, 6x return)"*
     2. `retail_activation`: *"12,000+ retail store registrations via creator store-visit cuts"*
     3. `south_india_creator_influencer`: *"15% to 64% YouTube SOV via Tamil/Telugu/Kannada/Malayalam/Hindi regional creators"*
   - **F&B Growth Collective (Prasuma, Anveshan, Tagz)** (`2` proofs in `food_beverages`):
     4. `short_form_perf_video`: *"2.38M+ views, 11.63% ER, Rs 0.13 CPV (Prasuma, Anveshan, Tagz)"*
     5. `south_india_creator_influencer`: *"2.38M+ views, 11.63% ER, Rs 0.13 CPV via South/West India regional F&B creators (Prasuma, Anveshan, Tagz)"*
   - **Wakefit** (`2` proofs in `general_b2c`):
     6. `youtube_sov_seeding`: *"Rs 1.5 Cr organic revenue at 5.4x ROI, zero paid media"*
     7. `south_india_creator_influencer`: *"Rs 1.5 Cr organic revenue at 5.4x ROI via South India vernacular creator seeding, zero paid media"*
   - **Boult** (`1` proof in `consumer_tech`):
     8. `short_form_perf_video`: *"3 simultaneous audio product launches, multi-tier push"*
   - **Eclipse Solaire** (`1` proof in `beauty_personal_care`):
     9. `ai_film_production`: *"3 AI films in 15 days, zero shoot days"*
   - **Aditya Birla Health Insurance** (`1` proof in `general_b2c`):
     10. `ai_film_production`: *"4 concept films from 1 shoot day, dubbed into 6 languages"*
4. **5 Gated Proofs (`approvedToMention = false` until owner approves):**
   - *Assembly Travel* (`luggage_travel`), *Curapod* (`fitness_wellness`), *Forever 52* (`beauty_personal_care`), *Setu Nutrition* (`fitness_wellness`), *Superbottoms* (`general_b2c`).

---

## Decision 3: Dual-Source Enterprise Tier Guard (`enterprise_domains.json` OR `Brand.tier`)

A brand trips the `[HOLD:enterprise_tier]` pre-generation guard if **either**:
1. Its database row in `"Brand"` has `tier IN ('LARGE', 'ENTERPRISE')` (including any brand with `totalContacts >= 25`), **OR**
2. Its domain or normalized company name matches `server/automation/brain/pie/enterprise_domains.json` (`215+` canonical Indian & global enterprises, conglomerates, listed FMCG/retail companies, and unicorns).

---

## Decision 4: Learning Loop Segmentation by `PIE_SOURCE` (`GAP_DERIVED` vs. `FAST_FALLBACK_ASSEMBLY`)

Every pitch written to `DraftGeneration` or `Lead.customData` records `pie_source` (`experimentVariant = 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY'`). The L7 Learning Loop (`server/automation/brain/pie/learningLoop.ts`) aggregates engaged and positive (`INTERESTED`) reply rates by `PIE_SOURCE` alongside `BENCHMARK_DIM`, `CATEGORY`, and `PROOF` so production conversion can be compared directly between gap-derived diagnosis and fast fallback assembly.
