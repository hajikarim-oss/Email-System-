from __future__ import annotations

import asyncio
import statistics
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from motor.motor_asyncio import AsyncIOMotorClient
from pymongo import ASCENDING, ReturnDocument

from ai_engine.config.settings import get_settings
from ai_engine.schemas.models import FeedbackRequest, RateSource, SSEEvent, TelemetryStats


class MonkeyMongoDB:
    """Isolated MongoDB repository for Monkey AI (database: monkey_ai).

    Supports both real MongoDB (Atlas M0 / local / VPS via MONGODB_URI) and
    mongomock_motor in-memory fallback for zero-infra local testing & CI.
    """

    def __init__(self, uri: Optional[str] = None, db_name: Optional[str] = None, force_mock: bool = False):
        settings = get_settings()
        self.uri = uri if uri is not None else settings.mongodb_uri
        self.db_name = db_name or settings.mongodb_db_name
        self.is_mock = force_mock or not bool(self.uri)
        self._session_locks: Dict[str, asyncio.Lock] = {}

        if self.is_mock:
            from mongomock_motor import AsyncMongoMockClient

            self.client = AsyncMongoMockClient()
        else:
            self.client = AsyncIOMotorClient(self.uri, serverSelectionTimeoutMS=5000)

        self.db = self.client[self.db_name]
        self.creator_vectors = self.db["creator_vectors"]
        self.creator_aliases = self.db["creator_aliases"]
        self.brief_sessions = self.db["brief_sessions"]
        self.feedback_memory = self.db["feedback_memory"]
        self.discovery_cache = self.db["discovery_cache"]
        self.agency_playbook = self.db["agency_playbook"]
        self.sync_metadata = self.db["sync_metadata"]

    def _lock_for(self, session_id: str) -> asyncio.Lock:
        if session_id not in self._session_locks:
            self._session_locks[session_id] = asyncio.Lock()
        return self._session_locks[session_id]

    async def ensure_indexes(self) -> None:
        await self.creator_vectors.create_index([("canonical_creator_id", ASCENDING)], unique=True)
        await self.creator_vectors.create_index([("primary_handle", ASCENDING)])
        await self.creator_aliases.create_index(
            [("platform", ASCENDING), ("handle_normalized", ASCENDING)], unique=True
        )
        await self.brief_sessions.create_index(
            [("tenant_id", ASCENDING), ("session_id", ASCENDING)], unique=True
        )
        await self.feedback_memory.create_index(
            [("tenant_id", ASCENDING), ("session_id", ASCENDING), ("canonical_creator_id", ASCENDING)],
            unique=True,
        )
        await self.discovery_cache.create_index(
            [("provider", ASCENDING), ("query_normalized", ASCENDING)], unique=True
        )
        try:
            await self.discovery_cache.create_index([("expires_at", ASCENDING)], expireAfterSeconds=0)
        except Exception:
            pass

    async def ping(self) -> bool:
        try:
            await self.client.admin.command("ping")
            return True
        except Exception:
            return self.is_mock

    async def create_session(
        self,
        *,
        tenant_id: str,
        session_id: str,
        raw_brief: str,
        product_url: Optional[str] = None,
        mode: str = "fast",
    ) -> Dict[str, Any]:
        now = datetime.utcnow()
        doc = {
            "tenant_id": tenant_id,
            "session_id": session_id,
            "event_version": 1,
            "next_seq": 0,
            "raw_brief": raw_brief,
            "product_url": product_url,
            "mode": mode,
            "brief_embedding": [],
            "product_analysis": None,
            "parsed_constraints": None,
            "messages": [{"role": "user", "content": raw_brief, "ts": now.isoformat() + "Z"}],
            "events": [],
            "shortlist_buckets": {},
            "recommended_portfolios": [],
            "excluded_creator_ids": [],
            "degraded_reasons": [],
            "telemetry": {"latency_ms": 0, "tokens_in": 0, "tokens_out": 0, "cost_usd": 0.0},
            "created_at": now,
            "updated_at": now,
        }
        await self.brief_sessions.insert_one(doc)
        return doc

    async def emit_event(
        self,
        *,
        tenant_id: str,
        session_id: str,
        event_type: str,
        node: str,
        payload: Dict[str, Any],
        telemetry: Optional[TelemetryStats] = None,
    ) -> SSEEvent:
        """Atomic monotonic seq assignment via per-session asyncio.Lock + $inc."""
        async with self._lock_for(f"{tenant_id}:{session_id}"):
            updated = await self.brief_sessions.find_one_and_update(
                {"tenant_id": tenant_id, "session_id": session_id},
                {"$inc": {"next_seq": 1}, "$set": {"updated_at": datetime.utcnow()}},
                return_document=ReturnDocument.AFTER,
            )
            seq = int(updated["next_seq"]) if updated else 1
            ev = SSEEvent(
                event_version=1,
                seq=seq,
                session_id=session_id,
                type=event_type,  # type: ignore[arg-type]
                node=node,
                payload=payload,
                telemetry=telemetry,
            )
            update_ops: Dict[str, Any] = {"$push": {"events": ev.model_dump()}}
            if telemetry:
                update_ops["$inc"] = {
                    "telemetry.latency_ms": telemetry.latency_ms,
                    "telemetry.tokens_in": telemetry.tokens_in,
                    "telemetry.tokens_out": telemetry.tokens_out,
                    "telemetry.cost_usd": telemetry.cost_usd,
                }
            await self.brief_sessions.update_one(
                {"tenant_id": tenant_id, "session_id": session_id}, update_ops
            )
            return ev

    async def get_events_since(self, tenant_id: str, session_id: str, since_seq: int = 0) -> List[Dict[str, Any]]:
        doc = await self.brief_sessions.find_one(
            {"tenant_id": tenant_id, "session_id": session_id},
            {"events": 1, "event_version": 1},
        )
        if not doc:
            return []
        return [e for e in doc.get("events", []) if int(e.get("seq", 0)) > since_seq]

    async def upsert_feedback(self, session_id: str, req: FeedbackRequest) -> Dict[str, Any]:
        """Idempotent single-doc feedback with decision_history[] + median-of-3 closed rate write-back."""
        now = datetime.utcnow()
        session = await self.brief_sessions.find_one(
            {"tenant_id": req.tenant_id, "session_id": session_id}
        )
        brief_embedding = session.get("brief_embedding", []) if session else []
        brief_summary = (session.get("raw_brief", "")[:400]) if session else ""

        history_entry = {
            "decision": req.decision,
            "reason": req.reason,
            "poc": req.poc,
            "closed_rate_inr": req.closed_rate_inr,
            "ts": now.isoformat() + "Z",
        }

        await self.feedback_memory.update_one(
            {
                "tenant_id": req.tenant_id,
                "session_id": session_id,
                "canonical_creator_id": req.canonical_creator_id,
            },
            {
                "$set": {
                    "decision": req.decision,
                    "reason": req.reason,
                    "closed_rate_inr": req.closed_rate_inr,
                    "poc": req.poc,
                    "brief_summary": brief_summary,
                    "brief_embedding": brief_embedding,
                    "updated_at": now,
                },
                "$setOnInsert": {"created_at": now},
                "$push": {"decision_history": history_entry},
            },
            upsert=True,
        )

        # If rejected, also add to session.excluded_creator_ids so Swap never resurfaces them
        if req.decision == "rejected":
            await self.brief_sessions.update_one(
                {"tenant_id": req.tenant_id, "session_id": session_id},
                {"$addToSet": {"excluded_creator_ids": req.canonical_creator_id}},
            )

        # Write-back hook: append closed rate to rate_card_history[] and recompute median of last 3
        if req.decision == "closed" and req.closed_rate_inr and req.closed_rate_inr > 0:
            creator = await self.creator_vectors.find_one(
                {"canonical_creator_id": req.canonical_creator_id}
            )
            if creator:
                rc = creator.get("rate_card") or {}
                hist = list(rc.get("rate_card_history") or [])
                hist.append(
                    {
                        "closed_rate_inr": int(req.closed_rate_inr),
                        "brief_id": session_id,
                        "session_id": session_id,
                        "closed_at": now.isoformat() + "Z",
                        "poc": req.poc,
                    }
                )
                last_three = [int(h["closed_rate_inr"]) for h in hist[-3:] if h.get("closed_rate_inr")]
                median_rate = int(round(statistics.median(last_three)))
                await self.creator_vectors.update_one(
                    {"canonical_creator_id": req.canonical_creator_id},
                    {
                        "$set": {
                            "rate_card.rate_card_history": hist,
                            "rate_card.quoted_reel_inr": median_rate,
                            "rate_card.rate_source": RateSource.VERIFIED_FROM_DEAL.value,
                        }
                    },
                )

        return await self.feedback_memory.find_one(
            {
                "tenant_id": req.tenant_id,
                "session_id": session_id,
                "canonical_creator_id": req.canonical_creator_id,
            },
            {"_id": 0},
        ) or {}

    async def run_dpdp_pii_scrub(self, retention_days: int = 90) -> int:
        """Nightly DPDP Act 2023 scrubber: unsets PII (poc) on feedback >90d while preserving anonymized RLHF data."""
        cutoff = datetime.utcnow() - timedelta(days=retention_days)
        res = await self.feedback_memory.update_many(
            {"created_at": {"$lt": cutoff}, "poc": {"$exists": True}},
            {"$unset": {"poc": ""}},
        )
        return int(res.modified_count)
