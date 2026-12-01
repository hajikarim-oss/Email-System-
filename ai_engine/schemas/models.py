from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field


class AvgViewsSource(str, Enum):
    VERIFIED_YT = "verified_yt"
    ESTIMATED_IG_BENCHMARK = "estimated_ig_benchmark"
    NONE = "none"


class RateSource(str, Enum):
    VERIFIED_FROM_DEAL = "verified_from_deal"
    INTAKE_FORM = "intake_form"
    ESTIMATED = "estimated"


class DegradedReason(str, Enum):
    OPENAI_CIRCUIT_OPEN = "openai_circuit_open"
    META_CIRCUIT_OPEN = "meta_circuit_open"
    YT_CIRCUIT_OPEN = "yt_circuit_open"
    POSTGRES_SYNC_UNAVAILABLE = "postgres_sync_unavailable"
    RERANKER_LLM_FAILED_FALLBACK_RRF = "reranker_llm_failed_fallback_rrf"
    PRODUCT_URL_UNREACHABLE = "product_url_unreachable"
    YT_SCRAPER_DEGRADED = "yt_scraper_degraded"
    YT_QUOTA_EXHAUSTED = "yt_quota_exhausted"
    COST_CAP_EXCEEDED = "cost_cap_exceeded"
    BUCKET_UNDERFILLED = "bucket_underfilled"
    BUCKET_UNDERFILLED_AFTER_SWAP = "bucket_underfilled_after_swap"


class IndiaScoreComponent(BaseModel):
    signal: str
    weight: float
    value: float
    source: str


class RateHistoryEntry(BaseModel):
    closed_rate_inr: int
    brief_id: Optional[str] = None
    session_id: str
    closed_at: datetime
    poc: Optional[str] = None


class RateCard(BaseModel):
    quoted_reel_inr: Optional[int] = None
    estimated_reel_inr: int
    rate_source: RateSource = RateSource.ESTIMATED
    rate_card_history: List[RateHistoryEntry] = Field(default_factory=list)

    @property
    def display_rate_inr(self) -> int:
        if self.rate_source in (RateSource.INTAKE_FORM, RateSource.VERIFIED_FROM_DEAL) and self.quoted_reel_inr:
            return self.quoted_reel_inr
        return self.estimated_reel_inr

    @property
    def display_rate_source(self) -> Literal["verified", "intake", "estimated"]:
        if self.rate_source == RateSource.VERIFIED_FROM_DEAL and self.quoted_reel_inr:
            return "verified"
        if self.rate_source == RateSource.INTAKE_FORM and self.quoted_reel_inr:
            return "intake"
        return "estimated"


class PlatformStats(BaseModel):
    ig_followers: int = 0
    ig_followers_raw: str = ""
    ig_er_pct: float = 0.0
    ig_avg_likes: int = 0
    ig_avg_comments: int = 0
    ig_avg_engagement: int = 0
    ig_est_views: int = 0
    yt_channel_url: Optional[str] = None
    yt_channel_title: Optional[str] = None
    yt_subscribers: int = 0
    yt_long_avg_views: int = 0
    yt_long_er_pct: float = 0.0
    yt_shorts_avg_views: int = 0
    yt_shorts_er_pct: float = 0.0
    avg_views_source: AvgViewsSource = AvgViewsSource.NONE


class CreatorContact(BaseModel):
    email: Optional[str] = None
    whatsapp: Optional[str] = None
    agency: Optional[str] = None


class CreatorVectorDoc(BaseModel):
    canonical_creator_id: str
    postgres_id: Optional[str] = None
    primary_handle: str
    full_name: str
    profile_url: str
    avatar_url: Optional[str] = None
    sample_reel_url: Optional[str] = None
    platform_stats: PlatformStats = Field(default_factory=PlatformStats)
    category: str = "Lifestyle"
    sub_genres: List[str] = Field(default_factory=list)
    languages: List[str] = Field(default_factory=list)
    city: Optional[str] = None
    state: Optional[str] = None
    india_signal: bool = True
    india_score: float = 75.0
    india_score_components: List[IndiaScoreComponent] = Field(default_factory=list)
    contact: CreatorContact = Field(default_factory=CreatorContact)
    rate_card: RateCard
    thumbnails: List[str] = Field(default_factory=list)
    dossier_text: str = ""
    dossier_short: str = ""
    dossier_short_version: int = 1
    embedding: List[float] = Field(default_factory=list)
    source: Literal["postgres_sync", "live_youtube", "live_ig_tree", "seed_fixture"] = "postgres_sync"
    synced_at: datetime = Field(default_factory=datetime.utcnow)


class BucketConstraint(BaseModel):
    bucket_id: str
    name: str
    description: str
    target_count: int = 15
    min_followers: int = 10_000
    max_followers: int = 1_000_000
    max_rate_per_creator_inr: Optional[int] = None
    languages: List[str] = Field(default_factory=list)
    cities: List[str] = Field(default_factory=list)
    strict_city: bool = False
    semantic_queries: List[str] = Field(default_factory=list)
    must_have_keywords: List[str] = Field(default_factory=list)


class ProductAnalysis(BaseModel):
    url: Optional[str] = None
    title: Optional[str] = None
    description: Optional[str] = None
    price_inr: Optional[int] = None
    category: Optional[str] = None
    target_buyer_persona: Optional[str] = None
    visual_hooks: List[str] = Field(default_factory=list)
    inferred: bool = False
    degraded_reason: Optional[str] = None


class BriefConstraints(BaseModel):
    brand_name: str
    product_name: str
    product_url: Optional[str] = None
    deliverables: str = "IG Normal Reel"
    geo: str = "PAN India"
    is_barter: bool = False
    target_avg_views: Optional[int] = None
    budget_inr: Optional[int] = None
    max_rate_per_creator_inr: Optional[int] = None
    target_closures_min: int = 5
    target_closures_max: int = 7
    tier_mix_note: str = "Mix of Micro (10K-100K) and Macro (100K-500K+)"
    buckets: List[BucketConstraint] = Field(default_factory=list)


class RankedCreator(BaseModel):
    canonical_creator_id: str
    primary_handle: str
    full_name: str
    profile_url: str
    avatar_url: Optional[str] = None
    sample_reel_url: Optional[str] = None
    category: str
    sub_genres: List[str] = Field(default_factory=list)
    languages: List[str] = Field(default_factory=list)
    city: Optional[str] = None
    india_score: float = 75.0
    platform_stats: PlatformStats
    contact: CreatorContact
    display_rate_inr: int
    display_rate_source: Literal["verified", "intake", "estimated"]
    quoted_reel_inr: Optional[int] = None
    estimated_reel_inr: int
    rrf_score: float = 0.0
    fit_score: float = 0.0
    fit_reason: str = ""
    evidence_quote: Optional[str] = None
    quote_verified: bool = False
    memory_boost: bool = False
    vision_score: Optional[float] = None
    visual_notes: Optional[str] = None


class BucketResult(BaseModel):
    bucket_id: str
    name: str
    target_count: int
    creators: List[RankedCreator] = Field(default_factory=list)
    confidence: float = 1.0
    degraded_reasons: List[str] = Field(default_factory=list)


class PortfolioOption(BaseModel):
    option_name: str
    strategy_note: str
    creator_ids: List[str]
    creators: List[RankedCreator] = Field(default_factory=list)
    total_cost_inr: int
    budget_inr: int
    utilization_pct: float
    total_followers: int
    est_total_reach_views: int
    est_cpv_inr: Optional[float] = None


class TelemetryStats(BaseModel):
    latency_ms: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0


class SSEEvent(BaseModel):
    event_version: int = 1
    seq: int
    session_id: str
    type: Literal["thought", "tool_call", "tool_result", "bucket_complete", "artifact_update", "error", "done"]
    node: str
    payload: Dict[str, Any] = Field(default_factory=dict)
    telemetry: Optional[TelemetryStats] = None
    ts: str = Field(default_factory=lambda: datetime.utcnow().isoformat() + "Z")


class BriefRunRequest(BaseModel):
    raw_brief: str
    product_url: Optional[str] = None
    mode: Literal["fast", "deep"] = "fast"
    session_id: Optional[str] = None
    tenant_id: str = "tbm"


class FeedbackRequest(BaseModel):
    canonical_creator_id: str
    decision: Literal["approved", "rejected", "closed"]
    reason: Optional[str] = None
    closed_rate_inr: Optional[int] = None
    poc: Optional[str] = None
    tenant_id: str = "tbm"


class SwapCreatorRequest(BaseModel):
    bucket_id: str
    canonical_creator_id: str
    reason: Optional[str] = None
    tenant_id: str = "tbm"
