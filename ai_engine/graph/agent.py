from __future__ import annotations

import operator
import re
from typing import Annotated, Any, Dict, List, Optional, Set, Tuple, TypedDict

import numpy as np
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send

from ai_engine.core.circuit_breaker import CircuitOpenError
from ai_engine.core.llm_client import CostCapExceededError, MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.rag.retriever import CreatorRetriever, RetrievalFilters, RetrievedCandidate
from ai_engine.schemas.models import (
    AvgViewsSource,
    BriefConstraints,
    BucketConstraint,
    BucketResult,
    CreatorContact,
    DegradedReason,
    PlatformStats,
    PortfolioOption,
    ProductAnalysis,
    RankedCreator,
    RateCard,
    TelemetryStats,
)
from ai_engine.sync.postgres_sync import load_playbook
from ai_engine.tools.budget_optimizer import apply_diversity_constraints, optimize_budget_portfolios
from ai_engine.tools.live_discovery import discover_and_ingest_gap
from ai_engine.tools.product_scraper import analyze_product_url


def merge_dicts(left: Dict[str, Any], right: Dict[str, Any]) -> Dict[str, Any]:
    merged = dict(left or {})
    merged.update(right or {})
    return merged


class MonkeyAgentState(TypedDict, total=False):
    tenant_id: str
    session_id: str
    raw_brief: str
    product_url: Optional[str]
    mode: str
    product_analysis: Dict[str, Any]
    parsed_constraints: Dict[str, Any]
    brief_embedding: List[float]
    memory_excluded_ids: List[str]
    memory_boosted_ids: List[str]
    memory_negative_reasons: List[str]
    excluded_creator_ids: List[str]
    shortlist_buckets: Annotated[Dict[str, Dict[str, Any]], merge_dicts]
    recommended_portfolios: List[Dict[str, Any]]
    degraded_reasons: Annotated[List[str], operator.add]
    total_cost_usd: Annotated[float, operator.add]


class BucketWorkerInput(TypedDict):
    tenant_id: str
    session_id: str
    mode: str
    bucket: Dict[str, Any]
    product_analysis: Dict[str, Any]
    parsed_constraints: Dict[str, Any]
    excluded_creator_ids: List[str]
    memory_boosted_ids: List[str]
    memory_negative_reasons: List[str]
    total_cost_usd: float


def _doc_to_ranked_creator(
    doc: Dict[str, Any],
    *,
    rrf_score: float,
    fit_score: float,
    fit_reason: str,
    evidence_quote: Optional[str],
    quote_verified: bool,
    memory_boost: bool,
) -> RankedCreator:
    ps_raw = doc.get("platform_stats") or {}
    rc_raw = doc.get("rate_card") or {}
    rc = RateCard(**rc_raw) if rc_raw else RateCard(estimated_reel_inr=18_000)
    ps = PlatformStats(
        **{
            **ps_raw,
            "avg_views_source": ps_raw.get("avg_views_source") or AvgViewsSource.NONE.value,
        }
    )
    return RankedCreator(
        canonical_creator_id=doc["canonical_creator_id"],
        primary_handle=doc["primary_handle"],
        full_name=doc["full_name"],
        profile_url=doc["profile_url"],
        avatar_url=doc.get("avatar_url"),
        sample_reel_url=doc.get("sample_reel_url"),
        category=doc.get("category") or "Lifestyle",
        sub_genres=list(doc.get("sub_genres") or []),
        languages=list(doc.get("languages") or []),
        city=doc.get("city"),
        india_score=float(doc.get("india_score") or 75.0),
        platform_stats=ps,
        contact=CreatorContact(**(doc.get("contact") or {})),
        display_rate_inr=rc.display_rate_inr,
        display_rate_source=rc.display_rate_source,
        quoted_reel_inr=rc.quoted_reel_inr,
        estimated_reel_inr=rc.estimated_reel_inr,
        rrf_score=round(rrf_score, 6),
        fit_score=round(min(1.0, max(0.0, fit_score)), 4),
        fit_reason=fit_reason,
        evidence_quote=evidence_quote,
        quote_verified=quote_verified,
        memory_boost=memory_boost,
    )


def verify_evidence_quote(quote: Optional[str], dossier_text: str) -> bool:
    """Deterministic substring grounding verification: ensures LLM fit_reason quotes real dossier text."""
    if not quote or len(quote.strip()) < 4:
        return False
    norm_q = re.sub(r"\s+", " ", quote.strip().lower())
    norm_d = re.sub(r"\s+", " ", (dossier_text or "").lower())
    if norm_q in norm_d:
        return True
    # Allow minor punctuation variance by checking alphanumeric tokens sequence
    q_tokens = re.findall(r"[a-z0-9]+", norm_q)
    if len(q_tokens) >= 2:
        d_tokens_str = " ".join(re.findall(r"[a-z0-9]+", norm_d))
        if " ".join(q_tokens) in d_tokens_str:
            return True
    return False


def _fallback_parse_brief(raw_brief: str, product_url: Optional[str]) -> BriefConstraints:
    """Deterministic fallback brief parser when OpenAI is unreachable or cost cap is hit."""
    budget_match = re.search(r"(\d+(?:\.\d+)?)\s*(?:lacs?|lakhs?)", raw_brief, re.I)
    budget_inr = int(float(budget_match.group(1)) * 100_000) if budget_match else 200_000
    url_match = re.search(r"https?://[^\s,)]+", raw_brief)
    url = product_url or (url_match.group(0) if url_match else None)
    return BriefConstraints(
        brand_name="Brand Brief",
        product_name="Featured Product",
        product_url=url,
        deliverables="IG Normal Reel",
        geo="PAN India",
        budget_inr=budget_inr,
        target_closures_min=5,
        target_closures_max=7,
        buckets=[
            BucketConstraint(
                bucket_id="bucket_1",
                name="Primary Creators",
                description=raw_brief[:250],
                target_count=15,
                min_followers=10_000,
                max_followers=1_000_000,
                semantic_queries=[raw_brief[:250]],
            )
        ],
    )


class MonkeyAIAgent:
    """v2.2 Production LangGraph Agent for Monkey AI."""

    def __init__(self, mongo: MonkeyMongoDB, retriever: CreatorRetriever, llm: MonkeyLLMClient):
        self.mongo = mongo
        self.retriever = retriever
        self.llm = llm
        self.playbook = load_playbook()
        self.graph = self._build_graph()

    def _build_graph(self):
        builder = StateGraph(MonkeyAgentState)

        builder.add_node("product_analysis", self._node_product_analysis)
        builder.add_node("parse_brief", self._node_parse_brief)
        builder.add_node("plan_queries", self._node_plan_queries)
        builder.add_node("memory_retrieve", self._node_memory_retrieve)
        builder.add_node("bucket_worker", self._node_bucket_worker)
        builder.add_node("assemble_and_optimize", self._node_assemble_and_optimize)

        builder.add_edge(START, "product_analysis")
        builder.add_edge("product_analysis", "parse_brief")
        builder.add_edge("parse_brief", "plan_queries")
        builder.add_edge("plan_queries", "memory_retrieve")
        builder.add_conditional_edges("memory_retrieve", self._fan_out_buckets, ["bucket_worker"])
        builder.add_edge("bucket_worker", "assemble_and_optimize")
        builder.add_edge("assemble_and_optimize", END)

        return builder.compile()

    async def _node_product_analysis(self, state: MonkeyAgentState) -> Dict[str, Any]:
        tenant_id = state["tenant_id"]
        session_id = state["session_id"]
        raw_brief = state["raw_brief"]
        url = state.get("product_url")
        if not url:
            m = re.search(r"https?://[^\s,)]+", raw_brief)
            url = m.group(0) if m else None

        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_call",
            node="product_analysis",
            payload={"message": f"Analyzing product URL: {url}" if url else "No product URL provided — inferring from brief"},
        )

        pa, tel = await analyze_product_url(url, raw_brief, self.llm, session_cost_so_far=state.get("total_cost_usd", 0.0))
        degraded = [pa.degraded_reason] if pa.degraded_reason else []

        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {"$set": {"product_analysis": pa.model_dump()}},
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_result",
            node="product_analysis",
            payload={"title": pa.title, "price_inr": pa.price_inr, "degraded_reason": pa.degraded_reason},
            telemetry=tel,
        )
        return {
            "product_analysis": pa.model_dump(),
            "degraded_reasons": degraded,
            "total_cost_usd": tel.cost_usd,
        }

    async def _node_parse_brief(self, state: MonkeyAgentState) -> Dict[str, Any]:
        tenant_id = state["tenant_id"]
        session_id = state["session_id"]
        raw_brief = state["raw_brief"]
        pa = state.get("product_analysis") or {}
        cost_so_far = state.get("total_cost_usd", 0.0)

        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="thought",
            node="parse_brief",
            payload={"message": "Decomposing brand brief into structured buckets, follower tiers, geo, and ₹ budget..."},
        )

        degraded: List[str] = []
        total_tel = TelemetryStats()
        constraints: BriefConstraints

        try:
            parsed, tel = await self.llm.chat_json(
                system_prompt=(
                    "You are a Principal Indian Influencer Marketing Strategist at The Bored Monkey (TBM). "
                    "Decompose any brand brief into strict JSON matching:\n"
                    "{\n"
                    '  "brand_name": str, "product_name": str, "product_url": str|null,\n'
                    '  "deliverables": str, "geo": str, "is_barter": bool, "target_avg_views": int|null,\n'
                    '  "budget_inr": int|null, "max_rate_per_creator_inr": int|null,\n'
                    '  "target_closures_min": int, "target_closures_max": int, "tier_mix_note": str,\n'
                    '  "buckets": [{\n'
                    '    "bucket_id": "snake_case_id", "name": str, "description": str,\n'
                    '    "target_count": int (default 15), "min_followers": int, "max_followers": int,\n'
                    '    "max_rate_per_creator_inr": int|null,\n'
                    '    "languages": [str], "cities": [str], "strict_city": bool\n'
                    "  }]\n"
                    "}\n"
                    "CRITICAL RULES:\n"
                    "1. Convert Indian Lakhs/Lacs accurately ('2 Lacs' = 200000; '15-20K' = 20000; '35k' = 35000).\n"
                    "2. BARTER DEALS: If brief mentions 'barter' or 'keep the product/WP' + small cash (e.g. '2k-2.5k'), set is_barter=true, "
                    "min_followers=5000, max_followers=120000 (nano/micro who accept product barter + small cash!), and set max_rate_per_creator_inr=null "
                    "(do NOT filter out creators whose cash rate card is ₹10K-₹25K, because the barter product covers the value!).\n"
                    "3. NON-BARTER PER-CREATOR BUDGET: If brief says '15-20K per creator' and '10-20 closures', "
                    "set max_rate_per_creator_inr=20000 AND budget_inr=20000*target_closures_max (e.g. 300000). Never put 20000 as total budget!\n"
                    "4. If brief says '<City>-based creators only' (e.g. 'Bangalore-based creators only'), set cities=['Bangalore'] and strict_city=true. "
                    "If brief lists multiple cities (e.g. Bangalore, Hyderabad, Chennai, Delhi NCR, Pune, Mumbai), put all of them in cities[] and strict_city=false.\n"
                    "5. If 'PAN India', leave cities=[] and strict_city=false.\n"
                    "6. If the brief names distinct creator groups/niches, create separate buckets."
                ),
                user_prompt=f"RAW BRIEF:\n{raw_brief}\n\nPRODUCT CONTEXT:\n{pa}",
                max_tokens=1100,
                session_cost_so_far=cost_so_far,
            )
            total_tel = tel
            # Sanitize null fields from LLM JSON before Pydantic validation
            sanitized = {
                "brand_name": parsed.get("brand_name") or "Brand Brief",
                "product_name": parsed.get("product_name") or "Campaign",
                "product_url": parsed.get("product_url"),
                "deliverables": parsed.get("deliverables") or "IG Normal Reel",
                "geo": parsed.get("geo") or "PAN India",
                "is_barter": bool(parsed.get("is_barter")),
                "target_avg_views": parsed.get("target_avg_views"),
                "budget_inr": parsed.get("budget_inr"),
                "max_rate_per_creator_inr": parsed.get("max_rate_per_creator_inr"),
                "target_closures_min": int(parsed.get("target_closures_min") or 5),
                "target_closures_max": int(parsed.get("target_closures_max") or 7),
                "tier_mix_note": parsed.get("tier_mix_note") or "Mix of Nano/Micro and Macro",
                "buckets": [
                    {
                        "bucket_id": b.get("bucket_id") or f"bucket_{i+1}",
                        "name": b.get("name") or f"Bucket {i+1}",
                        "description": b.get("description") or raw_brief[:200],
                        "target_count": int(b.get("target_count") or 15),
                        "min_followers": int(b.get("min_followers") or 5_000),
                        "max_followers": int(b.get("max_followers") or 500_000),
                        "max_rate_per_creator_inr": b.get("max_rate_per_creator_inr"),
                        "languages": [str(x) for x in (b.get("languages") or []) if x],
                        "cities": [str(x) for x in (b.get("cities") or []) if x],
                        "strict_city": bool(b.get("strict_city")),
                    }
                    for i, b in enumerate(parsed.get("buckets") or [])
                    if isinstance(b, dict)
                ],
            }
            constraints = BriefConstraints(**sanitized)
            # Detect barter briefs deterministically as a safety net so cash-rate filters never wipe out nano/micro creators
            if "barter" in raw_brief.lower() or "keep the " in raw_brief.lower():
                constraints.is_barter = True
                constraints.max_rate_per_creator_inr = None
            for b in constraints.buckets:
                if constraints.is_barter:
                    b.max_rate_per_creator_inr = None
                    b.min_followers = min(b.min_followers, 5_000)
                    b.max_followers = max(min(b.max_followers, 150_000), 100_000)
                elif not b.max_rate_per_creator_inr and constraints.max_rate_per_creator_inr:
                    b.max_rate_per_creator_inr = constraints.max_rate_per_creator_inr
                if b.cities and len(b.cities) == 1 and "only" in raw_brief.lower():
                    b.strict_city = True
            if not constraints.buckets:
                constraints = _fallback_parse_brief(raw_brief, state.get("product_url"))
        except CostCapExceededError:
            degraded.append(DegradedReason.COST_CAP_EXCEEDED.value)
            constraints = _fallback_parse_brief(raw_brief, state.get("product_url"))
        except CircuitOpenError as e:
            degraded.append(e.reason.value)
            constraints = _fallback_parse_brief(raw_brief, state.get("product_url"))
        except Exception:
            degraded.append("parse_brief_llm_fallback")
            constraints = _fallback_parse_brief(raw_brief, state.get("product_url"))

        # Compute brief_embedding ONCE and persist on brief_sessions
        brief_vec: List[float] = []
        norm_brief_text = (
            f"{constraints.brand_name} {constraints.product_name} {constraints.deliverables} "
            f"{constraints.geo} " + " | ".join(f"{b.name}: {b.description}" for b in constraints.buckets)
        )
        try:
            vecs, e_tel = await self.llm.embed_texts(
                [norm_brief_text], session_cost_so_far=cost_so_far + total_tel.cost_usd
            )
            if vecs:
                brief_vec = vecs[0]
            total_tel.tokens_in += e_tel.tokens_in
            total_tel.cost_usd = round(total_tel.cost_usd + e_tel.cost_usd, 6)
            total_tel.latency_ms += e_tel.latency_ms
        except Exception:
            pass

        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {
                "$set": {
                    "parsed_constraints": constraints.model_dump(),
                    "brief_embedding": brief_vec,
                }
            },
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_result",
            node="parse_brief",
            payload={
                "brand_name": constraints.brand_name,
                "budget_inr": constraints.budget_inr,
                "buckets": [{"bucket_id": b.bucket_id, "name": b.name, "target_count": b.target_count} for b in constraints.buckets],
            },
            telemetry=total_tel,
        )
        return {
            "parsed_constraints": constraints.model_dump(),
            "brief_embedding": brief_vec,
            "degraded_reasons": degraded,
            "total_cost_usd": total_tel.cost_usd,
        }

    async def _node_plan_queries(self, state: MonkeyAgentState) -> Dict[str, Any]:
        tenant_id = state["tenant_id"]
        session_id = state["session_id"]
        constraints = BriefConstraints(**state["parsed_constraints"])
        pa = state.get("product_analysis") or {}
        cost_so_far = state.get("total_cost_usd", 0.0)

        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="thought",
            node="plan_queries",
            payload={"message": f"Planning semantic retrieval queries for {len(constraints.buckets)} creator bucket(s)..."},
        )

        tel = TelemetryStats()
        degraded: List[str] = []
        try:
            parsed, tel = await self.llm.chat_json(
                system_prompt=(
                    "You are a Search & RAG Query Planner for Indian Instagram & YouTube creators. "
                    "For each bucket, generate 3 rich semantic_queries (describing creator bios, reel captions, "
                    "YouTube video themes, and micro-niches) and 5 must_have_keywords. Return JSON:\n"
                    '{"buckets": [{"bucket_id": str, "semantic_queries": [str], "must_have_keywords": [str]}]}'
                ),
                user_prompt=(
                    f"Brand: {constraints.brand_name} | Product: {constraints.product_name} ({pa.get('description') or ''})\n"
                    f"Buckets: {[b.model_dump() for b in constraints.buckets]}"
                ),
                max_tokens=700,
                session_cost_so_far=cost_so_far,
            )
            by_id = {b["bucket_id"]: b for b in (parsed.get("buckets") or []) if isinstance(b, dict) and b.get("bucket_id")}
            for b in constraints.buckets:
                if b.bucket_id in by_id:
                    b.semantic_queries = list(by_id[b.bucket_id].get("semantic_queries") or [])[:4]
                    b.must_have_keywords = list(by_id[b.bucket_id].get("must_have_keywords") or [])[:8]
                if not b.semantic_queries:
                    b.semantic_queries = [f"{b.name} {b.description} India creator"]
        except CostCapExceededError:
            degraded.append(DegradedReason.COST_CAP_EXCEEDED.value)
            for b in constraints.buckets:
                b.semantic_queries = [f"{b.name} {b.description}"]
        except Exception:
            for b in constraints.buckets:
                b.semantic_queries = [f"{b.name} {b.description}"]

        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {"$set": {"parsed_constraints": constraints.model_dump()}},
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_result",
            node="plan_queries",
            payload={
                "planned": {b.bucket_id: b.semantic_queries for b in constraints.buckets},
            },
            telemetry=tel,
        )
        return {
            "parsed_constraints": constraints.model_dump(),
            "degraded_reasons": degraded,
            "total_cost_usd": tel.cost_usd,
        }

    async def _node_memory_retrieve(self, state: MonkeyAgentState) -> Dict[str, Any]:
        """HITL Read Path: retrieves top-5 similar past brief decisions from feedback_memory."""
        tenant_id = state["tenant_id"]
        session_id = state["session_id"]
        brief_vec = state.get("brief_embedding") or []

        excluded_ids: List[str] = []
        boosted_ids: List[str] = []
        neg_reasons: List[str] = []

        if brief_vec:
            q_arr = np.asarray(brief_vec, dtype=np.float32)
            q_norm = float(np.linalg.norm(q_arr))
            if q_norm > 1e-8:
                q_unit = q_arr / q_norm
                scored_rows: List[Tuple[float, Dict[str, Any]]] = []
                cursor = self.mongo.feedback_memory.find(
                    {"tenant_id": tenant_id, "decision": {"$ne": None}},
                    {"_id": 0},
                )
                async for fb in cursor:
                    if fb.get("session_id") == session_id:
                        continue
                    emb = fb.get("brief_embedding")
                    if isinstance(emb, list) and len(emb) == len(brief_vec):
                        v = np.asarray(emb, dtype=np.float32)
                        vn = float(np.linalg.norm(v))
                        if vn > 1e-8:
                            sim = float(np.dot(q_unit, v / vn))
                            if sim >= 0.45:
                                scored_rows.append((sim, fb))

                scored_rows.sort(key=lambda x: x[0], reverse=True)
                # Group by top-5 most similar past sessions
                top_sessions: List[str] = []
                for _, fb in scored_rows:
                    sid = fb.get("session_id")
                    if sid and sid not in top_sessions:
                        top_sessions.append(sid)
                    if len(top_sessions) >= 5:
                        break
                top_set = set(top_sessions)

                reject_counts: Dict[str, int] = {}
                for _, fb in scored_rows:
                    if fb.get("session_id") not in top_set:
                        continue
                    cid = fb.get("canonical_creator_id")
                    dec = fb.get("decision")
                    reason = (fb.get("reason") or "").strip()
                    if dec == "rejected" and cid:
                        reject_counts[cid] = reject_counts.get(cid, 0) + 1
                        if reason and reason not in neg_reasons:
                            neg_reasons.append(reason)
                    elif dec == "closed" and cid and cid not in boosted_ids:
                        boosted_ids.append(cid)

                excluded_ids = [cid for cid, cnt in reject_counts.items() if cnt >= 2]

        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_result",
            node="memory_retrieve",
            payload={
                "excluded_from_past_rejections": len(excluded_ids),
                "boosted_from_past_closures": len(boosted_ids),
                "negative_vocab_count": len(neg_reasons),
            },
        )
        return {
            "memory_excluded_ids": excluded_ids,
            "memory_boosted_ids": boosted_ids,
            "memory_negative_reasons": neg_reasons[:8],
        }

    def _fan_out_buckets(self, state: MonkeyAgentState) -> List[Send]:
        constraints = BriefConstraints(**state["parsed_constraints"])
        all_excluded = list(
            set(state.get("excluded_creator_ids") or []) | set(state.get("memory_excluded_ids") or [])
        )
        sends: List[Send] = []
        for b in constraints.buckets:
            sends.append(
                Send(
                    "bucket_worker",
                    {
                        "tenant_id": state["tenant_id"],
                        "session_id": state["session_id"],
                        "mode": state.get("mode", "fast"),
                        "bucket": b.model_dump(),
                        "product_analysis": state.get("product_analysis") or {},
                        "parsed_constraints": state["parsed_constraints"],
                        "excluded_creator_ids": all_excluded,
                        "memory_boosted_ids": state.get("memory_boosted_ids") or [],
                        "memory_negative_reasons": state.get("memory_negative_reasons") or [],
                        "total_cost_usd": state.get("total_cost_usd", 0.0),
                    },
                )
            )
        return sends

    async def _run_single_bucket(self, inp: BucketWorkerInput) -> Tuple[BucketResult, List[str], float]:
        """Executes Hybrid RAG Retrieval -> Grounded Reranker (with rrf_only fallback) -> Diversity for 1 bucket."""
        tenant_id = inp["tenant_id"]
        session_id = inp["session_id"]
        bucket = BucketConstraint(**inp["bucket"])
        pa = inp.get("product_analysis") or {}
        constraints = inp.get("parsed_constraints") or {}
        excluded_set: Set[str] = set(inp.get("excluded_creator_ids") or [])
        boosted_set: Set[str] = set(inp.get("memory_boosted_ids") or [])
        neg_reasons = inp.get("memory_negative_reasons") or []
        cost_so_far = float(inp.get("total_cost_usd") or 0.0)

        degraded: List[str] = []
        added_cost = 0.0
        query_text = " ".join(bucket.semantic_queries or [bucket.name, bucket.description])
        if bucket.must_have_keywords:
            query_text += " " + " ".join(bucket.must_have_keywords)

        # 1. Embed bucket query
        q_emb: Optional[List[float]] = None
        try:
            vecs, e_tel = await self.llm.embed_texts([query_text], session_cost_so_far=cost_so_far)
            if vecs:
                q_emb = vecs[0]
            added_cost += e_tel.cost_usd
        except (CostCapExceededError, CircuitOpenError) as e:
            degraded.append(e.reason.value if isinstance(e, CircuitOpenError) else DegradedReason.COST_CAP_EXCEEDED.value)
        except Exception:
            pass

        # 2. Pure-Python Hybrid Retrieval (NumPy Cosine + BM25 + RRF)
        is_barter = bool(constraints.get("is_barter"))
        effective_max_rate = None if is_barter else (bucket.max_rate_per_creator_inr or constraints.get("max_rate_per_creator_inr"))
        filters = RetrievalFilters(
            min_followers=bucket.min_followers,
            max_followers=bucket.max_followers,
            max_rate_inr=effective_max_rate,
            india_only=True,
            languages=bucket.languages or None,
            cities=bucket.cities or None,
            excluded_creator_ids=excluded_set,
        )
        candidates: List[RetrievedCandidate] = self.retriever.search(
            query_text=query_text,
            query_embedding=q_emb,
            filters=filters,
            top_k=40,
        )

        # Widen follower range if needed, but ALWAYS preserve strict_city, is_barter cap, and max_rate_inr!
        wider_max_followers = min(150_000, bucket.max_followers) if is_barter else max(2_000_000, bucket.max_followers * 2)
        if len(candidates) < bucket.target_count:
            wider = self.retriever.search(
                query_text=query_text,
                query_embedding=q_emb,
                filters=RetrievalFilters(
                    min_followers=max(3_000, bucket.min_followers // 2),
                    max_followers=wider_max_followers,
                    max_rate_inr=effective_max_rate,
                    india_only=True,
                    cities=bucket.cities if bucket.strict_city else None,
                    excluded_creator_ids=excluded_set,
                ),
                top_k=40,
            )
            seen = {c.doc["canonical_creator_id"] for c in candidates}
            for w in wider:
                if w.doc["canonical_creator_id"] not in seen:
                    candidates.append(w)
                    seen.add(w.doc["canonical_creator_id"])

        # 2b. Deep Mode Live Discovery (Corrective RAG, cycle_limit=1, capped at 100 total across buckets!)
        if inp.get("mode") == "deep":
            per_bucket_cap = max(15, 100 // max(1, len(constraints.get("buckets") or [1])))
            seed_handles = [c.doc["primary_handle"] for c in candidates[:3]]
            await self.mongo.emit_event(
                tenant_id=tenant_id,
                session_id=session_id,
                event_type="tool_call",
                node=f"live_discover:{bucket.bucket_id}",
                payload={"message": f"Deep Mode: scraping fresh {bucket.name} creators via SocialCrawl + YouTube (cap {per_bucket_cap})..."},
            )
            newly_ingested, disc_degraded, disc_cost = await discover_and_ingest_gap(
                mongo=self.mongo,
                llm=self.llm,
                bucket_name=bucket.name,
                queries=bucket.semantic_queries or [bucket.name],
                seed_handles=seed_handles,
                cities=bucket.cities,
                max_new_creators=per_bucket_cap,
                session_cost_so_far=cost_so_far + added_cost,
            )
            added_cost += disc_cost
            degraded.extend(disc_degraded)
            if newly_ingested > 0:
                await self.retriever.rebuild_index()
                refreshed = self.retriever.search(
                    query_text=query_text,
                    query_embedding=q_emb,
                    filters=RetrievalFilters(
                        min_followers=max(3_000, bucket.min_followers // 2),
                        max_followers=wider_max_followers,
                        max_rate_inr=effective_max_rate,
                        india_only=True,
                        cities=bucket.cities if bucket.strict_city else None,
                        excluded_creator_ids=excluded_set,
                    ),
                    top_k=40,
                )
                candidates = refreshed
            await self.mongo.emit_event(
                tenant_id=tenant_id,
                session_id=session_id,
                event_type="tool_result",
                node=f"live_discover:{bucket.bucket_id}",
                payload={"message": f"Deep Mode ingested +{newly_ingested} fresh creators into monkey_ai DB & re-indexed!"},
            )

        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="tool_result",
            node=f"retrieve:{bucket.bucket_id}",
            payload={"bucket": bucket.name, "candidates_retrieved": len(candidates)},
        )

        if not candidates:
            degraded.append(f"{DegradedReason.BUCKET_UNDERFILLED.value}:{bucket.bucket_id}")
            return BucketResult(
                bucket_id=bucket.bucket_id,
                name=bucket.name,
                target_count=bucket.target_count,
                creators=[],
                confidence=0.2,
                degraded_reasons=degraded,
            ), degraded, added_cost

        # 3. Grounded Dossier Reranker with Substring Evidence Verification + rrf_only Fallback
        cand_by_id = {c.doc["canonical_creator_id"]: c for c in candidates}
        ranked_creators: List[RankedCreator] = []

        # Use compact 1-based integer indices (1..20) instead of 36-char UUIDs -> cuts LLM output tokens & latency by 60%!
        top_cands = candidates[:20]
        dossier_lines = [
            f"[{idx+1}] {c.doc.get('dossier_short', '')[:190]}"
            for idx, c in enumerate(top_cands)
        ]
        neg_clause = (
            f"\nAvoid creators matching these past rejection reasons: {', '.join(neg_reasons)}"
            if neg_reasons
            else ""
        )

        try:
            rr_json, rr_tel = await self.llm.chat_json(
                system_prompt=(
                    "You are a fast, strict Indian Influencer Marketing Reranker. "
                    f"Rank the BEST {min(bucket.target_count, len(top_cands))} creators for this bucket.\n"
                    "RULES:\n"
                    "1. 'idx' MUST be the integer number in brackets [1..N] from the input list.\n"
                    "2. 'quote' MUST be copied CHARACTER-FOR-CHARACTER VERBATIM from that creator's line (e.g. an exact sub-niche after 'Niches:' or bio phrase). NEVER paraphrase.\n"
                    "3. 'score' MUST be a float between 0.50 and 0.98 (highest first).\n"
                    "4. 'reason' must be <=8 words.\n"
                    'Return JSON: {"ranked": [{"idx": int, "score": float, "reason": str, "quote": str}]}'
                ),
                user_prompt=(
                    f"Brand: {constraints.get('brand_name')} | Product: {constraints.get('product_name')}\n"
                    f"Bucket: {bucket.name} — {bucket.description}{neg_clause}\n\n"
                    + "\n".join(dossier_lines)
                ),
                max_tokens=1200,
                timeout_sec=20.0,
                session_cost_so_far=cost_so_far + added_cost,
            )
            added_cost += rr_tel.cost_usd

            seen_ids: Set[str] = set()
            for item in rr_json.get("ranked") or []:
                if not isinstance(item, dict):
                    continue
                cand = None
                raw_idx = item.get("idx")
                if isinstance(raw_idx, int) and 1 <= raw_idx <= len(top_cands):
                    cand = top_cands[raw_idx - 1]
                else:
                    cid_str = str(item.get("id") or item.get("canonical_creator_id") or "")
                    cand = cand_by_id.get(cid_str)
                if not cand:
                    continue
                cid = cand.doc["canonical_creator_id"]
                if cid in seen_ids:
                    continue
                seen_ids.add(cid)
                quote = item.get("quote") or item.get("q") or item.get("evidence_quote")
                full_dossier = f"{cand.doc.get('dossier_short', '')}\n{cand.doc.get('dossier_text', '')}"
                q_ok = verify_evidence_quote(quote, full_dossier)
                raw_score = item.get("score") if item.get("score") is not None else item.get("fit_score")
                base_score = float(raw_score) if raw_score is not None and float(raw_score) > 0 else 0.72
                if base_score > 1.0:
                    base_score = min(1.0, base_score / 100.0)
                if not q_ok:
                    base_score = max(0.1, base_score - 0.12)
                is_boosted = cid in boosted_set
                if is_boosted:
                    base_score = min(1.0, base_score + 0.05)

                ranked_creators.append(
                    _doc_to_ranked_creator(
                        cand.doc,
                        rrf_score=cand.rrf_score,
                        fit_score=base_score,
                        fit_reason=str(item.get("reason") or item.get("r") or item.get("fit_reason") or "Strong niche & audience match"),
                        evidence_quote=str(quote) if quote else None,
                        quote_verified=q_ok,
                        memory_boost=is_boosted,
                    )
                )

            await self.mongo.emit_event(
                tenant_id=tenant_id,
                session_id=session_id,
                event_type="tool_result",
                node=f"rerank:{bucket.bucket_id}",
                payload={
                    "bucket": bucket.name,
                    "reranked_count": len(ranked_creators),
                    "quote_verified_count": sum(1 for r in ranked_creators if r.quote_verified),
                },
                telemetry=rr_tel,
            )
        except (CostCapExceededError, CircuitOpenError) as e:
            degraded.append(e.reason.value if isinstance(e, CircuitOpenError) else DegradedReason.COST_CAP_EXCEEDED.value)
            degraded.append(DegradedReason.RERANKER_LLM_FAILED_FALLBACK_RRF.value)
            ranked_creators = []
        except Exception:
            degraded.append(DegradedReason.RERANKER_LLM_FAILED_FALLBACK_RRF.value)
            ranked_creators = []

        # Deterministic rrf_only fallback if reranker failed or returned empty
        if not ranked_creators:
            max_rrf = max((c.rrf_score for c in candidates), default=1.0) or 1.0
            for cand in candidates[: bucket.target_count + 5]:
                cid = cand.doc["canonical_creator_id"]
                norm_score = min(0.95, max(0.35, (cand.rrf_score / max_rrf) * 0.85))
                is_boosted = cid in boosted_set
                if is_boosted:
                    norm_score = min(1.0, norm_score + 0.05)
                ranked_creators.append(
                    _doc_to_ranked_creator(
                        cand.doc,
                        rrf_score=cand.rrf_score,
                        fit_score=norm_score,
                        fit_reason="reranker_unavailable_ranked_by_retrieval",
                        evidence_quote=None,
                        quote_verified=False,
                        memory_boost=is_boosted,
                    )
                )

        # Sort & apply deterministic diversity constraints
        ranked_creators.sort(key=lambda r: (r.fit_score, r.rrf_score), reverse=True)
        final_list = apply_diversity_constraints(ranked_creators, bucket.target_count)
        if len(final_list) < bucket.target_count:
            degraded.append(f"{DegradedReason.BUCKET_UNDERFILLED.value}:{bucket.bucket_id}")

        result = BucketResult(
            bucket_id=bucket.bucket_id,
            name=bucket.name,
            target_count=bucket.target_count,
            creators=final_list,
            confidence=round(0.9 if not degraded else 0.6, 2),
            degraded_reasons=degraded,
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="bucket_complete",
            node=f"bucket:{bucket.bucket_id}",
            payload={
                "bucket_id": bucket.bucket_id,
                "name": bucket.name,
                "count": len(final_list),
                "degraded_reasons": degraded,
            },
        )
        return result, degraded, added_cost

    async def _node_bucket_worker(self, inp: BucketWorkerInput) -> Dict[str, Any]:
        """Per-branch exception containment so one failing bucket NEVER crashes the parallel Send graph."""
        bucket_id = inp["bucket"].get("bucket_id", "unknown")
        bucket_name = inp["bucket"].get("name", bucket_id)
        try:
            result, degraded, added_cost = await self._run_single_bucket(inp)
            return {
                "shortlist_buckets": {bucket_id: result.model_dump()},
                "degraded_reasons": degraded,
                "total_cost_usd": added_cost,
            }
        except Exception as exc:
            err_tag = f"bucket_{bucket_id}_failed:{type(exc).__name__}"
            fallback = BucketResult(
                bucket_id=bucket_id,
                name=bucket_name,
                target_count=int(inp["bucket"].get("target_count") or 15),
                creators=[],
                confidence=0.0,
                degraded_reasons=[err_tag],
            )
            return {
                "shortlist_buckets": {bucket_id: fallback.model_dump()},
                "degraded_reasons": [err_tag],
                "total_cost_usd": 0.0,
            }

    async def _node_assemble_and_optimize(self, state: MonkeyAgentState) -> Dict[str, Any]:
        tenant_id = state["tenant_id"]
        session_id = state["session_id"]
        constraints = BriefConstraints(**state["parsed_constraints"])
        raw_buckets = state.get("shortlist_buckets") or {}

        # Deduplicate creators across buckets (keep in highest fit_score bucket)
        creator_best_bucket: Dict[str, Tuple[float, str]] = {}
        for b_id, b_data in raw_buckets.items():
            for c in b_data.get("creators") or []:
                cid = c["canonical_creator_id"]
                sc = float(c.get("fit_score") or 0.0)
                if cid not in creator_best_bucket or sc > creator_best_bucket[cid][0]:
                    creator_best_bucket[cid] = (sc, b_id)

        cleaned_buckets: Dict[str, Dict[str, Any]] = {}
        typed_bucket_creators: Dict[str, List[RankedCreator]] = {}
        for b_id, b_data in raw_buckets.items():
            kept = [
                RankedCreator(**c)
                for c in (b_data.get("creators") or [])
                if creator_best_bucket.get(c["canonical_creator_id"], (0.0, b_id))[1] == b_id
            ]
            typed_bucket_creators[b_id] = kept
            cleaned_buckets[b_id] = {**b_data, "creators": [c.model_dump() for c in kept]}

        # Deterministic Python Budget Portfolio Optimization (never LLM math!)
        portfolios: List[PortfolioOption] = optimize_budget_portfolios(
            typed_bucket_creators,
            budget_inr=constraints.budget_inr,
            target_min=constraints.target_closures_min,
            target_max=constraints.target_closures_max,
        )
        portfolio_dicts = [p.model_dump() for p in portfolios]
        unique_degraded = list(dict.fromkeys(state.get("degraded_reasons") or []))

        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {
                "$set": {
                    "shortlist_buckets": cleaned_buckets,
                    "recommended_portfolios": portfolio_dicts,
                    "degraded_reasons": unique_degraded,
                }
            },
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="artifact_update",
            node="optimize_budget_mix",
            payload={
                "buckets_ready": list(cleaned_buckets.keys()),
                "portfolios_count": len(portfolio_dicts),
                "degraded_reasons": unique_degraded,
            },
        )
        await self.mongo.emit_event(
            tenant_id=tenant_id,
            session_id=session_id,
            event_type="done",
            node="persist_artifact",
            payload={"session_id": session_id, "degraded_reasons": unique_degraded},
        )
        return {
            "shortlist_buckets": cleaned_buckets,
            "recommended_portfolios": portfolio_dicts,
            "degraded_reasons": [],
        }

    async def run_brief(
        self,
        *,
        tenant_id: str,
        session_id: str,
        raw_brief: str,
        product_url: Optional[str] = None,
        mode: str = "fast",
    ) -> Dict[str, Any]:
        initial: MonkeyAgentState = {
            "tenant_id": tenant_id,
            "session_id": session_id,
            "raw_brief": raw_brief,
            "product_url": product_url,
            "mode": mode,
            "excluded_creator_ids": [],
            "shortlist_buckets": {},
            "degraded_reasons": [],
            "total_cost_usd": 0.0,
        }
        await self.graph.ainvoke(initial)
        doc = await self.mongo.brief_sessions.find_one(
            {"tenant_id": tenant_id, "session_id": session_id}, {"_id": 0}
        )
        return doc or {}

    async def swap_creator(
        self,
        *,
        tenant_id: str,
        session_id: str,
        bucket_id: str,
        canonical_creator_id: str,
        reason: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Single-bucket Swap: unions excluded_creator_ids with rejected and re-runs ONLY that bucket."""
        session = await self.mongo.brief_sessions.find_one(
            {"tenant_id": tenant_id, "session_id": session_id}
        )
        if not session:
            raise ValueError("Session not found")

        # Persist exclusion (union with any already-rejected creators in this session)
        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {"$addToSet": {"excluded_creator_ids": canonical_creator_id}},
        )
        updated_session = await self.mongo.brief_sessions.find_one(
            {"tenant_id": tenant_id, "session_id": session_id}
        )
        excluded_ids = list(updated_session.get("excluded_creator_ids") or [])

        constraints = BriefConstraints(**(updated_session.get("parsed_constraints") or {}))
        bucket_obj = next((b for b in constraints.buckets if b.bucket_id == bucket_id), None)
        if not bucket_obj:
            raise ValueError(f"Bucket '{bucket_id}' not found")

        result, degraded, _ = await self._run_single_bucket(
            {
                "tenant_id": tenant_id,
                "session_id": session_id,
                "mode": "fast",
                "bucket": bucket_obj.model_dump(),
                "product_analysis": updated_session.get("product_analysis") or {},
                "parsed_constraints": updated_session.get("parsed_constraints") or {},
                "excluded_creator_ids": excluded_ids,
                "memory_boosted_ids": [],
                "memory_negative_reasons": [reason] if reason else [],
                "total_cost_usd": float((updated_session.get("telemetry") or {}).get("cost_usd") or 0.0),
            }
        )

        if len(result.creators) < bucket_obj.target_count:
            degraded.append(f"{DegradedReason.BUCKET_UNDERFILLED_AFTER_SWAP.value}:{bucket_id}")

        buckets = dict(updated_session.get("shortlist_buckets") or {})
        buckets[bucket_id] = result.model_dump()
        typed_map = {
            bid: [RankedCreator(**c) for c in (bdata.get("creators") or [])]
            for bid, bdata in buckets.items()
        }
        portfolios = optimize_budget_portfolios(
            typed_map,
            budget_inr=constraints.budget_inr,
            target_min=constraints.target_closures_min,
            target_max=constraints.target_closures_max,
        )

        await self.mongo.brief_sessions.update_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {
                "$set": {
                    "shortlist_buckets": buckets,
                    "recommended_portfolios": [p.model_dump() for p in portfolios],
                },
                "$addToSet": {"degraded_reasons": {"$each": degraded}},
            },
        )
        return await self.mongo.brief_sessions.find_one(
            {"tenant_id": tenant_id, "session_id": session_id}, {"_id": 0}
        ) or {}
