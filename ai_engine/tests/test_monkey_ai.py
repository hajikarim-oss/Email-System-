from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
import pytest

from ai_engine.core.circuit_breaker import openai_breaker
from ai_engine.core.llm_client import CostCapExceededError, MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.graph.agent import MonkeyAIAgent, verify_evidence_quote
from ai_engine.rag.retriever import PurePythonHybridRetriever, RetrievalFilters
from ai_engine.schemas.models import (
    AvgViewsSource,
    CreatorContact,
    CreatorVectorDoc,
    DegradedReason,
    FeedbackRequest,
    PlatformStats,
    RateCard,
    RateSource,
    TelemetryStats,
)
from ai_engine.tools.product_scraper import analyze_product_url


def _make_creator(idx: int, handle: str, cat: str, sub: str, followers: int, rate: int, agency: str = None) -> dict:
    return CreatorVectorDoc(
        canonical_creator_id=f"cid_{idx}",
        primary_handle=f"@{handle}",
        full_name=f"Creator {idx}",
        profile_url=f"https://www.instagram.com/{handle}/",
        platform_stats=PlatformStats(
            ig_followers=followers,
            ig_followers_raw=f"{followers // 1000}K",
            ig_er_pct=3.5,
            ig_avg_likes=int(followers * 0.03),
            ig_avg_engagement=int(followers * 0.035),
            avg_views_source=AvgViewsSource.ESTIMATED_IG_BENCHMARK,
        ),
        category=cat,
        sub_genres=[sub],
        languages=["English", "Hinglish"],
        city="Bengaluru",
        contact=CreatorContact(email=f"{handle}@example.com", agency=agency),
        rate_card=RateCard(estimated_reel_inr=rate, rate_source=RateSource.ESTIMATED),
        dossier_text=f"Creator {idx} (@{handle}) | {cat} | {sub} | WFH desk setup and productivity reels in Bengaluru",
        dossier_short=f"Creator {idx} (@{handle}) | {cat} | {followers // 1000}K | {sub} | WFH desk setup",
        embedding=[0.1] * 8,
        source="seed_fixture",
    ).model_dump()


class FailingLLM(MonkeyLLMClient):
    """Simulates OpenAI 500 failure for the Degradation Drill."""

    def __init__(self):
        super().__init__(api_key="fake_key", cost_cap_usd=0.15)

    async def chat_json(self, *args, **kwargs):
        raise RuntimeError("Simulated OpenAI 500 Internal Server Error")

    async def embed_texts(self, texts, *args, **kwargs):
        return [[0.1] * 8 for _ in texts], TelemetryStats()


@pytest.mark.asyncio
async def test_display_rate_precedence_all_three_sources():
    est = RateCard(estimated_reel_inr=20_000, rate_source=RateSource.ESTIMATED)
    assert est.display_rate_inr == 20_000
    assert est.display_rate_source == "estimated"

    intake = RateCard(quoted_reel_inr=25_000, estimated_reel_inr=20_000, rate_source=RateSource.INTAKE_FORM)
    assert intake.display_rate_inr == 25_000
    assert intake.display_rate_source == "intake"

    verified = RateCard(quoted_reel_inr=30_000, estimated_reel_inr=20_000, rate_source=RateSource.VERIFIED_FROM_DEAL)
    assert verified.display_rate_inr == 30_000
    assert verified.display_rate_source == "verified"


@pytest.mark.asyncio
async def test_sse_atomic_seq_parallel_no_gaps_or_dups():
    mongo = MonkeyMongoDB(force_mock=True)
    await mongo.ensure_indexes()
    await mongo.create_session(tenant_id="tbm", session_id="s_seq", raw_brief="test")

    # Fire 20 concurrent SSE emits (simulating parallel Send() branches)
    events = await asyncio.gather(
        *[
            mongo.emit_event(
                tenant_id="tbm",
                session_id="s_seq",
                event_type="thought",
                node=f"worker_{i % 2}",
                payload={"i": i},
            )
            for i in range(20)
        ]
    )
    seqs = sorted(e.seq for e in events)
    assert seqs == list(range(1, 21))

    # Replay Last-Event-ID = 12
    replayed = await mongo.get_events_since("tbm", "s_seq", since_seq=12)
    assert [e["seq"] for e in replayed] == list(range(13, 21))


@pytest.mark.asyncio
async def test_feedback_idempotency_median_of_3_writeback_and_dpdp_scrub():
    mongo = MonkeyMongoDB(force_mock=True)
    await mongo.ensure_indexes()
    c_doc = _make_creator(1, "deskcreator", "Tech", "Desk Setup", 60_000, 18_000)
    await mongo.creator_vectors.insert_one(c_doc)
    await mongo.create_session(tenant_id="tbm", session_id="s1", raw_brief="desk brief")

    # Approve then reject same creator in same session -> must remain 1 doc with 2 history entries
    await mongo.upsert_feedback("s1", FeedbackRequest(canonical_creator_id="cid_1", decision="approved", poc="Pavani"))
    fb = await mongo.upsert_feedback("s1", FeedbackRequest(canonical_creator_id="cid_1", decision="rejected", reason="too salesy", poc="Pavani"))
    assert await mongo.feedback_memory.count_documents({"session_id": "s1"}) == 1
    assert fb["decision"] == "rejected"
    assert len(fb["decision_history"]) == 2

    # Close 3 deals -> median(20000, 35000, 26000) == 26000
    for sid, rate in [("s2", 20_000), ("s3", 35_000), ("s4", 26_000)]:
        await mongo.create_session(tenant_id="tbm", session_id=sid, raw_brief="desk brief")
        await mongo.upsert_feedback(
            sid,
            FeedbackRequest(canonical_creator_id="cid_1", decision="closed", closed_rate_inr=rate, poc="Rajdeep"),
        )
    updated_creator = await mongo.creator_vectors.find_one({"canonical_creator_id": "cid_1"})
    assert updated_creator["rate_card"]["quoted_reel_inr"] == 26_000
    assert updated_creator["rate_card"]["rate_source"] == RateSource.VERIFIED_FROM_DEAL.value
    assert len(updated_creator["rate_card"]["rate_card_history"]) == 3

    # DPDP scrub: backdate s1 feedback > 90 days -> poc unset, decision preserved!
    await mongo.feedback_memory.update_one(
        {"session_id": "s1"}, {"$set": {"created_at": datetime.utcnow() - timedelta(days=95)}}
    )
    scrubbed = await mongo.run_dpdp_pii_scrub(retention_days=90)
    assert scrubbed == 1
    old_fb = await mongo.feedback_memory.find_one({"session_id": "s1"})
    assert "poc" not in old_fb
    assert old_fb["decision"] == "rejected"


@pytest.mark.asyncio
async def test_degradation_drill_openai_500_falls_back_to_rrf_and_dead_url():
    openai_breaker.reset()
    mongo = MonkeyMongoDB(force_mock=True)
    await mongo.ensure_indexes()
    for i in range(1, 12):
        await mongo.creator_vectors.insert_one(
            _make_creator(i, f"tech_{i}", "Tech", f"Setup {i % 4}", 50_000 + i * 5000, 20_000)
        )
    ret = PurePythonHybridRetriever(mongo)
    await ret.rebuild_index()

    # Dead product URL must degrade cleanly without throwing
    pa, _ = await analyze_product_url("http://127.0.0.1:1/dead-product", "desk brief", llm=None)
    assert pa.degraded_reason == DegradedReason.PRODUCT_URL_UNREACHABLE.value

    # OpenAI 500 during brief -> must still return RRF-ranked creators + degraded banner
    agent = MonkeyAIAgent(mongo, ret, FailingLLM())
    await mongo.create_session(tenant_id="tbm", session_id="s_deg", raw_brief="Tech WFH desk setup, budget 2 Lacs")
    session = await agent.run_brief(tenant_id="tbm", session_id="s_deg", raw_brief="Tech WFH desk setup, budget 2 Lacs")

    assert DegradedReason.RERANKER_LLM_FAILED_FALLBACK_RRF.value in session["degraded_reasons"]
    buckets = list(session["shortlist_buckets"].values())
    assert len(buckets) >= 1
    assert len(buckets[0]["creators"]) > 0
    assert buckets[0]["creators"][0]["fit_reason"] == "reranker_unavailable_ranked_by_retrieval"
    assert len(session["recommended_portfolios"]) >= 1


def test_evidence_quote_substring_grounding():
    dossier = "Creator 1 (@tech) | Tech | Desk Setup | WFH desk setup and productivity reels"
    assert verify_evidence_quote("WFH desk setup", dossier) is True
    assert verify_evidence_quote("luxury car reviews", dossier) is False


@pytest.mark.asyncio
async def test_cost_cap_guardrail_blocks_llm_call():
    client = MonkeyLLMClient(api_key="test", cost_cap_usd=0.05)
    with pytest.raises(CostCapExceededError):
        await client.chat_json("sys", "usr", session_cost_so_far=0.06)
