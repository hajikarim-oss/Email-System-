# PostgreSQL → MongoDB (`monkey_ai`) Schema Mapping Notes

> Living schema archaeology log documenting exact column types, NULL rates, and deterministic transformations from read-only PostgreSQL `"Creator"` (`7,147` rows as of Dec 2026) into isolated MongoDB `monkey_ai.creator_vectors` & `creator_aliases`.

## Source Table Snapshot (`"Creator"`)
- Total rows: `7,147`
- `indiaSignal = true`: `2,940`
- `primaryEmail IS NOT NULL`: `4,555`
- `commercialRates IS NOT NULL`: `7,147` (note: many rows hold `{}` empty JSONB — must check non-empty numeric `reelRate` / `reel`!)
- `agencyName IS NOT NULL`: `155` (free-text `text` column, not a foreign key)
- Linked YouTube (`instagramInsights->>'youtubeChannelUrl'`): `2,200` (`2,193` hydrated via YouTube Data API v3)

## Deterministic Mapping Rules
1. **Canonical ID & Entity Resolution**:
   - Deterministic UUIDv5 (`uuid5(NAMESPACE_URL, f"tbm:creator:{normalized_ig_handle}")`) so repeated batch syncs produce identical `canonical_creator_id`s.
   - `creator_aliases` stores `(platform="instagram", handle_normalized)` AND `(platform="youtube", yt_channel_id_or_handle)` both pointing to the same `canonical_creator_id`.
2. **Metric Provenance (`avg_views_source`)**:
   - Meta Graph Business Discovery does **not** return third-party IG Reel `play_count`.
   - `ig_avg_engagement = avgLikes + avgComments` (verified from Meta Graph).
   - `yt_long_avg_views` & `yt_shorts_avg_views` = `verified_yt` from YouTube Data API v3.
   - `ig_est_views` = `instagramInsights.avgReelViews` (explicitly tagged `estimated_ig_benchmark` if > 0; never presented as verified).
   - `avg_views_source`: `"verified_yt"` if `yt_long_avg_views` or `yt_shorts_avg_views` exists, else `"estimated_ig_benchmark"` if `ig_est_views > 0`, else `"none"`.
3. **Rate Card Precedence (`display_rate`)**:
   - Check `commercialRates.reelRate` / `commercialRates.reel` (parse digits only if > 0).
   - If valid & `intakeStatus == "COMPLETED"` → `rate_source = "intake_form"`.
   - If `rate_card_history` has closed deals in MongoDB → `quoted_reel_inr = median(last 3)` and `rate_source = "verified_from_deal"` (preserved across Postgres syncs!).
   - Otherwise compute `estimated_reel_inr` deterministically from `agency_playbook.yaml` (`tier_bands × niche_multipliers`) with `rate_source = "estimated"`.
4. **Deterministic `dossier_short` (`dossier_short_version = 1`)**:
   - Built via Python template at sync time (**$0 LLM cost**):
     `"{full_name} (@{handle}) · {category} · {followers_fmt} · ER {er}% · {sub_genres[:3]} · {languages[:3]} · {city} · {bio[:120]}"`
5. **Inspectable `india_score_components`**:
   - Built from `indiaSignal`, `city`, `languages` (Indic languages), `instagramInsights.youtubeCountry == "IN"`, and `instagramInsights.indiaConfidenceScore`.
