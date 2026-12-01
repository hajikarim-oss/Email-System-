from __future__ import annotations

import asyncio
import csv
import io
import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

from ai_engine.config.settings import AI_ENGINE_DIR, get_settings
from ai_engine.core.llm_client import MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.graph.agent import MonkeyAIAgent
from ai_engine.rag.retriever import PurePythonHybridRetriever
from ai_engine.schemas.models import BriefRunRequest, FeedbackRequest, SwapCreatorRequest
from ai_engine.sync.postgres_sync import load_seed_fixture, sync_postgres_to_mongo


class AppContainer:
    mongo: MonkeyMongoDB
    llm: MonkeyLLMClient
    retriever: PurePythonHybridRetriever
    agent: MonkeyAIAgent


container = AppContainer()


def verify_api_key(x_monkey_api_key: Optional[str] = Header(default=None)) -> None:
    settings = get_settings()
    if settings.monkey_env == "development" and not x_monkey_api_key:
        return
    if x_monkey_api_key != settings.monkey_api_key:
        raise HTTPException(status_code=401, detail="Invalid or missing X-Monkey-API-Key")


@asynccontextmanager
async def lifespan(app: FastAPI):
    container.mongo = MonkeyMongoDB()
    await container.mongo.ensure_indexes()
    container.llm = MonkeyLLMClient()
    container.retriever = PurePythonHybridRetriever(container.mongo)

    # Auto-load local embedded seed fixture if monkey_ai.creator_vectors is empty
    existing_count = await container.mongo.creator_vectors.count_documents({})
    seed_path = AI_ENGINE_DIR / "seed" / "creators_india_embedded.json"
    if existing_count == 0 and seed_path.exists():
        await load_seed_fixture(container.mongo, seed_path)

    await container.retriever.rebuild_index()
    container.agent = MonkeyAIAgent(container.mongo, container.retriever, container.llm)
    yield


app = FastAPI(
    title="Monkey AI Engine",
    version="2.2.0",
    description="Python + FastAPI + LangGraph Hybrid RAG Creator Strategist (Isolated MongoDB)",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Health Endpoints (LB-Safe Separation: /health vs /ready vs /sync/health)
# ---------------------------------------------------------------------------


@app.get("/health")
async def health_liveness():
    return {"status": "ok", "service": "monkey_ai", "version": "2.2.0"}


@app.get("/ready")
async def health_readiness():
    mongo_ok = await container.mongo.ping()
    if not mongo_ok:
        return JSONResponse(status_code=503, content={"status": "not_ready", "mongo": False})
    return {
        "status": "ready",
        "mongo": True,
        "mongo_mode": "in_memory_mock" if container.mongo.is_mock else "mongodb",
        "indexed_creators": container.retriever.doc_count,
        "embedded_creators": container.retriever.embedded_count,
    }


@app.get("/sync/health")
async def sync_health():
    settings = get_settings()
    meta = await container.mongo.sync_metadata.find_one({"_id": "postgres_sync"}) or {}
    last_synced = meta.get("last_synced_at")
    stale_hours = 999.0
    if isinstance(last_synced, datetime):
        stale_hours = round((datetime.utcnow() - last_synced).total_seconds() / 3600.0, 2)
    payload = {
        "total_creators": container.retriever.doc_count,
        "embedded_creators": container.retriever.embedded_count,
        "last_synced_at": last_synced.isoformat() + "Z" if isinstance(last_synced, datetime) else None,
        "stale_hours": stale_hours,
        "stale_threshold_hours": settings.sync_stale_hours_threshold,
    }
    if stale_hours > settings.sync_stale_hours_threshold:
        return JSONResponse(status_code=503, content={**payload, "status": "stale"})
    return {**payload, "status": "fresh"}


@app.post("/sync/postgres", dependencies=[Depends(verify_api_key)])
async def trigger_postgres_sync(limit: int = Query(default=3500, ge=10, le=10000)):
    res = await sync_postgres_to_mongo(
        container.mongo,
        container.llm,
        limit=limit,
        only_india=True,
        embed_missing=True,
        export_seed_path=AI_ENGINE_DIR / "seed" / "creators_india_embedded.json",
    )
    await container.retriever.rebuild_index()
    return {**res, "indexed_creators": container.retriever.doc_count}


# ---------------------------------------------------------------------------
# Brief Execution, SSE v1 Streaming & Last-Event-ID Backfill
# ---------------------------------------------------------------------------


@app.post("/api/monkey-ai/briefs/run", dependencies=[Depends(verify_api_key)])
async def run_brief_sync(req: BriefRunRequest):
    session_id = req.session_id or f"sess_{uuid.uuid4().hex[:12]}"
    await container.mongo.create_session(
        tenant_id=req.tenant_id,
        session_id=session_id,
        raw_brief=req.raw_brief,
        product_url=req.product_url,
        mode=req.mode,
    )
    doc = await container.agent.run_brief(
        tenant_id=req.tenant_id,
        session_id=session_id,
        raw_brief=req.raw_brief,
        product_url=req.product_url,
        mode=req.mode,
    )
    return doc


@app.post("/api/monkey-ai/briefs/stream", dependencies=[Depends(verify_api_key)])
async def run_brief_stream(req: BriefRunRequest, request: Request):
    session_id = req.session_id or f"sess_{uuid.uuid4().hex[:12]}"
    last_event_id_hdr = request.headers.get("last-event-id")
    since_seq = int(last_event_id_hdr) if (last_event_id_hdr and last_event_id_hdr.isdigit()) else 0

    existing = await container.mongo.brief_sessions.find_one(
        {"tenant_id": req.tenant_id, "session_id": session_id}
    )
    if not existing:
        await container.mongo.create_session(
            tenant_id=req.tenant_id,
            session_id=session_id,
            raw_brief=req.raw_brief,
            product_url=req.product_url,
            mode=req.mode,
        )

    async def event_generator() -> AsyncGenerator[str, None]:
        # Launch agent in background task if this is a fresh session
        run_task = None
        if not existing:
            run_task = asyncio.create_task(
                container.agent.run_brief(
                    tenant_id=req.tenant_id,
                    session_id=session_id,
                    raw_brief=req.raw_brief,
                    product_url=req.product_url,
                    mode=req.mode,
                )
            )

        cursor_seq = since_seq
        while True:
            events = await container.mongo.get_events_since(req.tenant_id, session_id, since_seq=cursor_seq)
            done_seen = False
            for ev in events:
                seq = int(ev.get("seq", 0))
                cursor_seq = max(cursor_seq, seq)
                yield f"id: {seq}\nevent: {ev.get('type', 'thought')}\ndata: {json.dumps(ev)}\n\n"
                if ev.get("type") in ("done", "error"):
                    done_seen = True
            if done_seen:
                break
            if run_task and run_task.done():
                # Drain any final events
                final_events = await container.mongo.get_events_since(
                    req.tenant_id, session_id, since_seq=cursor_seq
                )
                for ev in final_events:
                    seq = int(ev.get("seq", 0))
                    cursor_seq = max(cursor_seq, seq)
                    yield f"id: {seq}\nevent: {ev.get('type', 'thought')}\ndata: {json.dumps(ev)}\n\n"
                break
            await asyncio.sleep(0.2)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Monkey-Session-Id": session_id,
        },
    )


@app.get("/api/monkey-ai/briefs/{session_id}", dependencies=[Depends(verify_api_key)])
async def get_brief_session(session_id: str, tenant_id: str = Query(default="tbm")):
    doc = await container.mongo.brief_sessions.find_one(
        {"tenant_id": tenant_id, "session_id": session_id}, {"_id": 0}
    )
    if not doc:
        raise HTTPException(status_code=404, detail="Brief session not found")
    return doc


@app.get("/api/monkey-ai/briefs/{session_id}/events", dependencies=[Depends(verify_api_key)])
async def replay_brief_events(
    session_id: str,
    since_seq: int = Query(default=0, ge=0),
    tenant_id: str = Query(default="tbm"),
):
    events = await container.mongo.get_events_since(tenant_id, session_id, since_seq=since_seq)
    return {"event_version": 1, "session_id": session_id, "events": events}


@app.post("/api/monkey-ai/briefs/{session_id}/feedback", dependencies=[Depends(verify_api_key)])
async def submit_feedback(session_id: str, req: FeedbackRequest):
    saved = await container.mongo.upsert_feedback(session_id, req)
    return {"ok": True, "feedback": saved}


@app.post("/api/monkey-ai/briefs/{session_id}/swap", dependencies=[Depends(verify_api_key)])
async def swap_creator(session_id: str, req: SwapCreatorRequest):
    try:
        updated = await container.agent.swap_creator(
            tenant_id=req.tenant_id,
            session_id=session_id,
            bucket_id=req.bucket_id,
            canonical_creator_id=req.canonical_creator_id,
            reason=req.reason,
        )
        return updated
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.get("/api/monkey-ai/briefs/{session_id}/export.csv", dependencies=[Depends(verify_api_key)])
async def export_tbm_csv(session_id: str, tenant_id: str = Query(default="tbm")):
    doc = await container.mongo.brief_sessions.find_one(
        {"tenant_id": tenant_id, "session_id": session_id}, {"_id": 0}
    )
    if not doc:
        raise HTTPException(status_code=404, detail="Brief session not found")

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "Bucket",
            "Profile",
            "Full Name",
            "Profile URL",
            "Followers",
            "IG Avg Engagement (Likes+Comments)",
            "IG ER %",
            "YT Avg Views (Verified)",
            "Avg Views Source",
            "Niche / Sub-Genres",
            "Language",
            "Location",
            "Display Rate (INR)",
            "Rate Source",
            "Quoted Rate (INR)",
            "Estimated Rate (INR)",
            "Email",
            "WhatsApp",
            "Agency",
            "AI Fit Score",
            "Why They Fit",
            "Evidence Quote",
        ]
    )
    for b_data in (doc.get("shortlist_buckets") or {}).values():
        b_name = b_data.get("name", "")
        for c in b_data.get("creators") or []:
            ps = c.get("platform_stats") or {}
            ct = c.get("contact") or {}
            writer.writerow(
                [
                    b_name,
                    c.get("primary_handle", ""),
                    c.get("full_name", ""),
                    c.get("profile_url", ""),
                    ps.get("ig_followers_raw") or ps.get("ig_followers", 0),
                    ps.get("ig_avg_engagement", 0),
                    ps.get("ig_er_pct", 0),
                    ps.get("yt_long_avg_views") or ps.get("yt_shorts_avg_views") or "",
                    ps.get("avg_views_source", "none"),
                    " | ".join(c.get("sub_genres") or [c.get("category", "")]),
                    ", ".join(c.get("languages") or []),
                    c.get("city") or "India",
                    c.get("display_rate_inr", ""),
                    c.get("display_rate_source", "estimated"),
                    c.get("quoted_reel_inr") or "",
                    c.get("estimated_reel_inr") or "",
                    ct.get("email") or "",
                    ct.get("whatsapp") or "",
                    ct.get("agency") or "",
                    c.get("fit_score", 0),
                    c.get("fit_reason", ""),
                    c.get("evidence_quote") or "",
                ]
            )

    buf.seek(0)
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="monkey_ai_{session_id}.csv"'},
    )


@app.post("/api/monkey-ai/admin/dpdp-scrub", dependencies=[Depends(verify_api_key)])
async def run_dpdp_scrub(retention_days: int = Query(default=90, ge=1, le=365)):
    scrubbed = await container.mongo.run_dpdp_pii_scrub(retention_days=retention_days)
    return {"ok": True, "scrubbed_docs": scrubbed, "retention_days": retention_days}
