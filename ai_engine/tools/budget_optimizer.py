from __future__ import annotations

from collections import Counter
from typing import Dict, List, Optional, Tuple

from ai_engine.schemas.models import PortfolioOption, RankedCreator


def apply_diversity_constraints(
    creators: List[RankedCreator],
    target_count: int,
    *,
    max_per_agency: int = 2,
    max_sub_genre_share: float = 0.40,
) -> List[RankedCreator]:
    """Deterministic shortlist diversity filter: max 2 per agency & max 40% from the same primary sub-genre."""
    if not creators:
        return []
    max_sub_count = max(2, int(round(target_count * max_sub_genre_share)))
    agency_counts: Counter = Counter()
    sub_counts: Counter = Counter()
    selected: List[RankedCreator] = []
    overflow: List[RankedCreator] = []

    for c in creators:
        agency_key = (c.contact.agency or "").strip().lower()
        primary_sub = (c.sub_genres[0].strip().lower() if c.sub_genres else c.category.strip().lower())

        agency_ok = (not agency_key) or (agency_counts[agency_key] < max_per_agency)
        sub_ok = sub_counts[primary_sub] < max_sub_count

        if agency_ok and sub_ok:
            selected.append(c)
            if agency_key:
                agency_counts[agency_key] += 1
            sub_counts[primary_sub] += 1
            if len(selected) >= target_count:
                break
        else:
            overflow.append(c)

    # Backfill if strict diversity left fewer than target_count
    for c in overflow:
        if len(selected) >= target_count:
            break
        selected.append(c)

    return selected[:target_count]


def _est_reach_for_creator(c: RankedCreator) -> int:
    ps = c.platform_stats
    if ps.yt_long_avg_views > 0:
        return ps.yt_long_avg_views
    if ps.yt_shorts_avg_views > 0:
        return ps.yt_shorts_avg_views
    if ps.ig_est_views > 0:
        return ps.ig_est_views
    # Conservative 25% follower reach fallback for portfolio CPV comparison
    return int(ps.ig_followers * 0.25)


def _build_portfolio_option(
    name: str,
    note: str,
    picked: List[RankedCreator],
    budget_inr: int,
) -> PortfolioOption:
    total_cost = sum(c.display_rate_inr for c in picked)
    total_followers = sum(c.platform_stats.ig_followers for c in picked)
    est_reach = sum(_est_reach_for_creator(c) for c in picked)
    cpv = round(total_cost / est_reach, 3) if est_reach > 0 else None
    util = round((total_cost / max(1, budget_inr)) * 100.0, 1)
    return PortfolioOption(
        option_name=name,
        strategy_note=note,
        creator_ids=[c.canonical_creator_id for c in picked],
        creators=picked,
        total_cost_inr=total_cost,
        budget_inr=budget_inr,
        utilization_pct=util,
        total_followers=total_followers,
        est_total_reach_views=est_reach,
        est_cpv_inr=cpv,
    )


def optimize_budget_portfolios(
    all_bucket_creators: Dict[str, List[RankedCreator]],
    budget_inr: Optional[int],
    target_min: int = 5,
    target_max: int = 7,
) -> List[PortfolioOption]:
    """Deterministic Python portfolio optimizer (never LLM math).

    Builds up to 3 distinct creator mixes within budget_inr across all buckets:
    1. Balanced Mix (Macro + Micro across every bucket, maximizing Fit Score / ₹)
    2. High-Reach Mix (Maximizing total estimated reach within budget)
    3. High-Volume Micro Mix (Maximizing number of closures within budget)
    """
    if not budget_inr or budget_inr <= 0:
        return []

    # Deduplicate across buckets by canonical_creator_id
    pool_map: Dict[str, Tuple[str, RankedCreator]] = {}
    for b_id, clist in all_bucket_creators.items():
        for c in clist:
            if c.canonical_creator_id not in pool_map:
                pool_map[c.canonical_creator_id] = (b_id, c)

    pool = list(pool_map.values())
    if not pool:
        return []

    def greedy_select(
        scored_pool: List[Tuple[float, str, RankedCreator]],
        max_count: int,
        prefer_bucket_balance: bool = True,
    ) -> List[RankedCreator]:
        picked: List[RankedCreator] = []
        spent = 0
        bucket_counts: Counter = Counter()
        ordered = sorted(scored_pool, key=lambda x: x[0], reverse=True)

        # Pass 1: if balanced, try picking at least 2 from each bucket first
        if prefer_bucket_balance and len(all_bucket_creators) > 1:
            for b_id in all_bucket_creators.keys():
                for _, cid_b, c in ordered:
                    if cid_b != b_id:
                        continue
                    if c in picked:
                        continue
                    if spent + c.display_rate_inr <= budget_inr and len(picked) < max_count:
                        picked.append(c)
                        spent += c.display_rate_inr
                        bucket_counts[b_id] += 1
                        if bucket_counts[b_id] >= max(1, target_min // len(all_bucket_creators)):
                            break

        # Pass 2: fill remaining slots up to max_count within budget
        for _, b_id, c in ordered:
            if len(picked) >= max_count:
                break
            if c in picked:
                continue
            if spent + c.display_rate_inr <= budget_inr:
                picked.append(c)
                spent += c.display_rate_inr
                bucket_counts[b_id] += 1

        return picked

    options: List[PortfolioOption] = []

    # Option 1: Balanced Fit-per-Rupee Mix across all buckets
    bal_scored = [
        ((c.fit_score * 100.0) / max(5_000, c.display_rate_inr) ** 0.35, b_id, c)
        for b_id, c in pool
    ]
    bal_picked = greedy_select(bal_scored, target_max, prefer_bucket_balance=True)
    if bal_picked:
        options.append(
            _build_portfolio_option(
                "Balanced Multi-Bucket Mix (Recommended)",
                f"Balances {len(all_bucket_creators)} brief buckets with high AI fit score & Micro+Macro reach within ₹{budget_inr:,}.",
                bal_picked,
                budget_inr,
            )
        )

    # Option 2: High-Reach Anchor Mix (favors Macros + highest est reach within budget)
    reach_scored = [
        ((_est_reach_for_creator(c) * (0.5 + c.fit_score)) / max(5_000, c.display_rate_inr) ** 0.25, b_id, c)
        for b_id, c in pool
    ]
    reach_picked = greedy_select(reach_scored, target_max, prefer_bucket_balance=True)
    if reach_picked and [c.canonical_creator_id for c in reach_picked] != [c.canonical_creator_id for c in bal_picked]:
        options.append(
            _build_portfolio_option(
                "High-Reach Macro + Micro Mix",
                "Maximizes total projected views & brand awareness using anchor Macro creators paired with efficient Micros.",
                reach_picked,
                budget_inr,
            )
        )

    # Option 3: High-Volume Micro Mix (maximizes creator count / lowest CPV)
    micro_scored = [
        ((c.fit_score * 1000.0) / max(3_000, c.display_rate_inr), b_id, c)
        for b_id, c in pool
    ]
    micro_picked = greedy_select(micro_scored, target_max + 2, prefer_bucket_balance=True)
    existing_sets = {tuple(o.creator_ids) for o in options}
    if micro_picked and tuple(c.canonical_creator_id for c in micro_picked) not in existing_sets:
        options.append(
            _build_portfolio_option(
                "High-Volume Micro Value Mix",
                "Maximizes total creator deliverables & lowest cost-per-view using high-engagement Micro creators.",
                micro_picked,
                budget_inr,
            )
        )

    return options
