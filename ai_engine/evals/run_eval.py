from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List

import numpy as np

from ai_engine.config.settings import AI_ENGINE_DIR
from ai_engine.core.llm_client import MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.graph.agent import MonkeyAIAgent
from ai_engine.rag.retriever import PurePythonHybridRetriever
from ai_engine.sync.postgres_sync import load_seed_fixture


SLEEP_COMPANY_BRIEF = """Brand - Sleep Company
Product - AeroPlus Adjustable Desk (https://thesleepcompany.in/products/adjustable-desk)
Deliverables - IG Normal Reel
Location & Language - PAN India
Niches:
1) Tech and Gaming (tech and coding, WFH and productivity, gaming setup) - 15 profiles
2) WFH lifestyle creators (Desk setup and home office, day-in-the-life, DIY) - 15 profiles
A mix of micro (10K to 100K) and macro (100K to 500K+)
Budget - 2 Lacs - need to close 6-7 creators"""


def _norm_handle(h: str) -> str:
    return str(h or "").strip().lower().lstrip("@")


def compute_bucket_relevance(creator: Dict[str, Any], keywords: List[str], expected_handles: List[str]) -> bool:
    """Checks if a creator is either in hand-curated expected_handles OR matches bucket domain signals."""
    h = _norm_handle(creator.get("primary_handle", ""))
    if h in {_norm_handle(x) for x in expected_handles}:
        return True
    hay = " ".join(
        [
            str(creator.get("category") or ""),
            " ".join(creator.get("sub_genres") or []),
            str(creator.get("fit_reason") or ""),
            str(creator.get("evidence_quote") or ""),
        ]
    ).lower()
    return any(kw.lower() in hay for kw in keywords)


def print_diff(current: Dict[str, Any], baseline: Dict[str, Any]) -> None:
    print("\n================ RETRIEVAL & RERANK DIFF (--diff) ================")
    cur_buckets = current.get("buckets") or {}
    base_buckets = baseline.get("buckets") or {}
    for b_id, b_cur in cur_buckets.items():
        b_base = base_buckets.get(b_id) or {}
        cur_map = {c["handle"]: c for c in (b_cur.get("top_15") or [])}
        base_map = {c["handle"]: c for c in (b_base.get("top_15") or [])}
        entered = [h for h in cur_map if h not in base_map]
        exited = [h for h in base_map if h not in cur_map]
        p_delta = b_cur.get("precision_at_15", 0) - b_base.get("precision_at_15", 0)
        print(f"\nBucket: {b_id} | Precision@15: {b_base.get('precision_at_15', 0):.2f} -> {b_cur.get('precision_at_15', 0):.2f} ({p_delta:+.2f})")
        print(f"  + Entered Top-15 ({len(entered)}): {', '.join(entered[:8]) or 'none'}")
        print(f"  - Exited  Top-15 ({len(exited)}): {', '.join(exited[:8]) or 'none'}")
        for h in list(cur_map.keys())[:5]:
            if h in base_map:
                d_fit = cur_map[h]["fit_score"] - base_map[h]["fit_score"]
                if abs(d_fit) >= 0.01:
                    print(f"  ~ {h}: fit {base_map[h]['fit_score']:.2f} -> {cur_map[h]['fit_score']:.2f} ({d_fit:+.2f})")
    print("==================================================================\n")


async def run_eval(golden_path: Path, save_out: Path | None, diff_path: Path | None) -> int:
    with open(golden_path, "r", encoding="utf-8") as f:
        golden = json.load(f)

    thresholds = golden.get("thresholds") or {
        "precision_at_15": 0.60,
        "quote_grounding_rate": 0.90,
        "p95_latency_ms": 25000,
        "cost_usd_per_brief": 0.06,
    }

    mongo = MonkeyMongoDB(force_mock=True)
    await mongo.ensure_indexes()
    seed_path = AI_ENGINE_DIR / "seed" / "creators_india_embedded.json"
    loaded = await load_seed_fixture(mongo, seed_path)
    if loaded == 0:
        print(f"ERROR: Seed fixture missing at {seed_path}. Run Postgres sync first.")
        return 2

    retriever = PurePythonHybridRetriever(mongo)
    await retriever.rebuild_index()
    llm = MonkeyLLMClient()
    agent = MonkeyAIAgent(mongo, retriever, llm)

    latencies_ms: List[int] = []
    precisions: List[float] = []
    grounding_rates: List[float] = []
    costs_usd: List[float] = []
    report: Dict[str, Any] = {"indexed_creators": loaded, "briefs": [], "buckets": {}}

    for brief_cfg in golden.get("briefs") or []:
        sid = f"eval_{brief_cfg['id']}"
        await mongo.create_session(
            tenant_id="tbm",
            session_id=sid,
            raw_brief=brief_cfg["raw_brief"],
            product_url=brief_cfg.get("product_url"),
            mode="fast",
        )
        t0 = time.perf_counter()
        session = await agent.run_brief(
            tenant_id="tbm",
            session_id=sid,
            raw_brief=brief_cfg["raw_brief"],
            product_url=brief_cfg.get("product_url"),
            mode="fast",
        )
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        latencies_ms.append(elapsed_ms)
        cost = float((session.get("telemetry") or {}).get("cost_usd") or 0.0)
        costs_usd.append(cost)

        expected_buckets = brief_cfg.get("expected_buckets") or []
        actual_buckets = list((session.get("shortlist_buckets") or {}).values())

        for idx, b_data in enumerate(actual_buckets):
            exp = expected_buckets[idx] if idx < len(expected_buckets) else {"keywords": [], "expected_handles": []}
            creators = b_data.get("creators") or []
            top15 = creators[:15]
            rel_hits = sum(
                1
                for c in top15
                if compute_bucket_relevance(c, exp.get("keywords") or [], exp.get("expected_handles") or [])
            )
            p15 = round(rel_hits / max(1, len(top15)), 4)
            q_ver = sum(1 for c in top15 if c.get("quote_verified"))
            q_rate = round(q_ver / max(1, len(top15)), 4)
            precisions.append(p15)
            grounding_rates.append(q_rate)

            b_key = f"{brief_cfg['id']}::{b_data.get('bucket_id')}"
            report["buckets"][b_key] = {
                "name": b_data.get("name"),
                "count": len(creators),
                "precision_at_15": p15,
                "quote_grounding_rate": q_rate,
                "top_15": [
                    {
                        "handle": c.get("primary_handle"),
                        "category": c.get("category"),
                        "followers": (c.get("platform_stats") or {}).get("ig_followers_raw"),
                        "display_rate_inr": c.get("display_rate_inr"),
                        "fit_score": c.get("fit_score"),
                        "rrf_score": c.get("rrf_score"),
                        "quote_verified": c.get("quote_verified"),
                    }
                    for c in top15
                ],
            }

        report["briefs"].append(
            {
                "id": brief_cfg["id"],
                "elapsed_ms": elapsed_ms,
                "cost_usd": round(cost, 6),
                "portfolios_generated": len(session.get("recommended_portfolios") or []),
                "degraded_reasons": session.get("degraded_reasons") or [],
            }
        )

    avg_p15 = round(float(np.mean(precisions)) if precisions else 0.0, 4)
    avg_qrate = round(float(np.mean(grounding_rates)) if grounding_rates else 0.0, 4)
    p95_ms = int(np.percentile(latencies_ms, 95)) if latencies_ms else 0
    avg_cost = round(float(np.mean(costs_usd)) if costs_usd else 0.0, 6)

    report["summary"] = {
        "precision_at_15": avg_p15,
        "quote_grounding_rate": avg_qrate,
        "p95_latency_ms": p95_ms,
        "cost_usd_per_brief": avg_cost,
        "thresholds": thresholds,
    }

    print(json.dumps(report["summary"], indent=2))
    for b_key, b_val in report["buckets"].items():
        print(f"\n[{b_key}] ({b_val['name']}) -> count={b_val['count']} | P@15={b_val['precision_at_15']:.2f} | QuoteGrounded={b_val['quote_grounding_rate']:.2f}")
        for row in b_val["top_15"][:5]:
            print(f"   {row['handle']:24s} {row['category']:16s} {str(row['followers']):8s} ₹{row['display_rate_inr']:<7d} fit={row['fit_score']:.2f} quoted={row['quote_verified']}")

    if save_out:
        save_out.parent.mkdir(parents=True, exist_ok=True)
        with open(save_out, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)

    if diff_path and diff_path.exists():
        with open(diff_path, "r", encoding="utf-8") as f:
            baseline = json.load(f)
        print_diff(report, baseline)

    # CI Pass/Fail Gate
    failures: List[str] = []
    if avg_p15 < float(thresholds.get("precision_at_15", 0.60)):
        failures.append(f"precision_at_15 {avg_p15} < {thresholds['precision_at_15']}")
    if avg_qrate < float(thresholds.get("quote_grounding_rate", 0.90)):
        failures.append(f"quote_grounding_rate {avg_qrate} < {thresholds['quote_grounding_rate']}")
    if p95_ms > int(thresholds.get("p95_latency_ms", 25000)):
        failures.append(f"p95_latency_ms {p95_ms} > {thresholds['p95_latency_ms']}")
    if avg_cost > float(thresholds.get("cost_usd_per_brief", 0.06)):
        failures.append(f"cost_usd_per_brief {avg_cost} > {thresholds['cost_usd_per_brief']}")

    if failures:
        print("\n❌ EVAL GATE FAILED:", "; ".join(failures))
        return 1
    print("\n✅ EVAL GATE PASSED ALL THRESHOLDS!")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Monkey AI Eval Harness with CI thresholds & --diff")
    parser.add_argument("--golden", default=str(AI_ENGINE_DIR / "evals" / "golden_briefs.json"))
    parser.add_argument("--save", default=None, help="Save eval report JSON for future --diff")
    parser.add_argument("--diff", default=None, help="Compare against baseline JSON report")
    args = parser.parse_args()
    code = asyncio.run(
        run_eval(
            Path(args.golden),
            Path(args.save) if args.save else None,
            Path(args.diff) if args.diff else None,
        )
    )
    sys.exit(code)


if __name__ == "__main__":
    main()
