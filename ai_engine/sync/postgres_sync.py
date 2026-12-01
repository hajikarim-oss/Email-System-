from __future__ import annotations

import json
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import psycopg2
import psycopg2.extras
import yaml

from ai_engine.config.settings import AI_ENGINE_DIR, get_settings
from ai_engine.core.circuit_breaker import postgres_breaker
from ai_engine.core.llm_client import MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.schemas.models import (
    AvgViewsSource,
    CreatorContact,
    CreatorVectorDoc,
    IndiaScoreComponent,
    PlatformStats,
    RateCard,
    RateSource,
)


def normalize_handle(handle: str) -> str:
    return re.sub(r"^@+", "", str(handle or "").strip().lower())


def canonical_id_for_handle(handle: str) -> str:
    norm = normalize_handle(handle)
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"tbm:creator:{norm}"))


def load_playbook() -> Dict[str, Any]:
    path = AI_ENGINE_DIR / "config" / "agency_playbook.yaml"
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


PLAYBOOK = load_playbook()


def estimate_reel_rate_inr(followers: int, category: str) -> int:
    """Deterministic Indian market Reel rate benchmark from agency_playbook.yaml (never LLM math)."""
    bands = PLAYBOOK.get("tier_bands", {})
    multipliers = PLAYBOOK.get("niche_multipliers", {})

    base_mid = 18_000
    for band in bands.values():
        mn = int(band.get("min_followers", 0))
        mx = int(band.get("max_followers", 10**9))
        if mn <= followers < mx:
            lo, hi = band.get("base_rate_range_inr", [10_000, 25_000])
            # Linear interpolation within tier band
            ratio = min(1.0, max(0.0, (followers - mn) / max(1, mx - mn)))
            base_mid = int(lo + (hi - lo) * (ratio ** 0.65))
            break

    cat_low = (category or "").lower()
    mult = 1.0
    for k, v in multipliers.items():
        if k in cat_low:
            mult = max(mult, float(v))

    # Round to nearest ₹1,000
    return max(3_000, int(round((base_mid * mult) / 1000.0) * 1000))


def parse_inr_amount(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw)
    digits = re.sub(r"[^\d]", "", str(raw))
    if not digits:
        return None
    val = int(digits)
    return val if 500 <= val <= 50_000_000 else None


def format_compact(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}".rstrip("0").rstrip(".") + "M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}".rstrip("0").rstrip(".") + "K"
    return str(n)


def build_india_score_components(row: Dict[str, Any], ig: Dict[str, Any]) -> Tuple[float, List[IndiaScoreComponent]]:
    components: List[IndiaScoreComponent] = []
    if row.get("indiaSignal"):
        components.append(IndiaScoreComponent(signal="india_signal_verified", weight=0.4, value=1.0, source="postgres"))
    if row.get("city"):
        components.append(IndiaScoreComponent(signal=f"indian_city:{row['city']}", weight=0.25, value=1.0, source="profile"))
    if str(ig.get("youtubeCountry") or "").upper() == "IN":
        components.append(IndiaScoreComponent(signal="youtube_country_IN", weight=0.2, value=1.0, source="youtube_api_v3"))
    langs = [str(l) for l in (row.get("languages") or [])]
    indic = [l for l in langs if l.lower() in {"hindi", "hinglish", "tamil", "telugu", "kannada", "malayalam", "marathi", "bengali", "punjabi", "gujarati"}]
    if indic:
        components.append(IndiaScoreComponent(signal=f"indic_language:{','.join(indic[:2])}", weight=0.15, value=1.0, source="ai_lang"))

    raw_conf = ig.get("indiaConfidenceScore")
    if isinstance(raw_conf, (int, float)) and raw_conf > 0:
        score = float(raw_conf)
    else:
        score = min(100.0, round(sum(c.weight * c.value for c in components) * 100.0, 1)) or 70.0
    return score, components


def map_pg_row_to_creator_doc(
    row: Dict[str, Any], existing_mongo: Optional[Dict[str, Any]] = None
) -> Tuple[CreatorVectorDoc, List[Dict[str, Any]]]:
    """Deterministic mapping from read-only Postgres row -> CreatorVectorDoc + aliases."""
    handle_norm = normalize_handle(row.get("handle") or "")
    canonical_id = canonical_id_for_handle(handle_norm)
    ig = row.get("instagramInsights") if isinstance(row.get("instagramInsights"), dict) else {}
    rates_json = row.get("commercialRates") if isinstance(row.get("commercialRates"), dict) else {}

    followers = int(row.get("followersCount") or 0)
    category = str(row.get("category") or "Lifestyle").strip()
    sub_genres = [str(s).strip() for s in (row.get("subGenres") or []) if str(s).strip()]
    languages = [str(l).strip() for l in (row.get("languages") or []) if str(l).strip()]
    city = str(row.get("city") or "").strip() or None
    state = str(row.get("state") or "").strip() or None
    bio = str(row.get("publicBio") or ig.get("biography") or "").strip()
    content_desc = str(row.get("contentDescription") or ig.get("agencyPitchSummary") or "").strip()

    # Metric Provenance (IG does not expose Reel views via Business Discovery)
    avg_likes = int(ig.get("avgLikes") or 0)
    avg_comments = int(ig.get("avgComments") or 0)
    ig_avg_engagement = avg_likes + avg_comments
    ig_er_pct = float(ig.get("engagementRatePct") or 0.0)
    ig_est_views = int(ig.get("avgReelViews") or 0)

    yt_long = ig.get("youtubeLongStats") if isinstance(ig.get("youtubeLongStats"), dict) else {}
    yt_shorts = ig.get("youtubeShortsStats") if isinstance(ig.get("youtubeShortsStats"), dict) else {}
    yt_long_views = int(yt_long.get("avgViews") or 0)
    yt_shorts_views = int(yt_shorts.get("avgViews") or 0)
    yt_subs = int(ig.get("youtubeSubscribersCount") or 0)

    if yt_long_views > 0 or yt_shorts_views > 0 or int(ig.get("youtubeAvgViews") or 0) > 0:
        avg_views_source = AvgViewsSource.VERIFIED_YT
    elif ig_est_views > 0:
        avg_views_source = AvgViewsSource.ESTIMATED_IG_BENCHMARK
    else:
        avg_views_source = AvgViewsSource.NONE

    stats = PlatformStats(
        ig_followers=followers,
        ig_followers_raw=str(row.get("followersRaw") or format_compact(followers)),
        ig_er_pct=round(ig_er_pct, 2),
        ig_avg_likes=avg_likes,
        ig_avg_comments=avg_comments,
        ig_avg_engagement=ig_avg_engagement,
        ig_est_views=ig_est_views,
        yt_channel_url=ig.get("youtubeChannelUrl") or row.get("mediaKitUrl") or None,
        yt_channel_title=ig.get("youtubeChannelTitle") or None,
        yt_subscribers=yt_subs,
        yt_long_avg_views=yt_long_views or int(ig.get("youtubeAvgViews") or 0),
        yt_long_er_pct=float(yt_long.get("engagementRatePct") or ig.get("youtubeEngagementRatePct") or 0.0),
        yt_shorts_avg_views=yt_shorts_views,
        yt_shorts_er_pct=float(yt_shorts.get("engagementRatePct") or 0.0),
        avg_views_source=avg_views_source,
    )

    # Rate card: preserve verified_from_deal history in MongoDB across syncs
    est_rate = estimate_reel_rate_inr(followers, category)
    intake_rate = parse_inr_amount(rates_json.get("reelRate") or rates_json.get("reel"))
    existing_rc = (existing_mongo or {}).get("rate_card") or {}
    existing_hist = existing_rc.get("rate_card_history") or []

    if existing_hist and existing_rc.get("quoted_reel_inr"):
        rate_card = RateCard(
            quoted_reel_inr=int(existing_rc["quoted_reel_inr"]),
            estimated_reel_inr=est_rate,
            rate_source=RateSource.VERIFIED_FROM_DEAL,
            rate_card_history=existing_hist,
        )
    elif intake_rate and str(row.get("intakeStatus") or "").upper() == "COMPLETED":
        rate_card = RateCard(
            quoted_reel_inr=intake_rate,
            estimated_reel_inr=est_rate,
            rate_source=RateSource.INTAKE_FORM,
        )
    else:
        rate_card = RateCard(
            quoted_reel_inr=intake_rate,
            estimated_reel_inr=est_rate,
            rate_source=RateSource.INTAKE_FORM if intake_rate else RateSource.ESTIMATED,
        )

    india_score, india_components = build_india_score_components(row, ig)

    # Extract recent IG captions & YT titles for semantic embedding + grounded quote verification
    ig_captions = [
        str(m.get("caption") or "").strip()[:140]
        for m in (ig.get("recentMedia") or [])[:8]
        if isinstance(m, dict) and m.get("caption")
    ]
    yt_titles = [str(t).strip()[:100] for t in (ig.get("youtubeRecentVideos") or [])[:8] if t]

    full_name = str(row.get("fullName") or f"@{handle_norm}").strip()
    dossier_parts = [
        f"Creator: {full_name} (@{handle_norm})",
        f"Category: {category}",
        f"Sub-Niches: {', '.join(sub_genres)}" if sub_genres else "",
        f"Languages: {', '.join(languages)}" if languages else "",
        f"Location: {', '.join(filter(None, [city, state]))}" if (city or state) else "",
        f"Bio: {bio[:260]}" if bio else "",
        f"Style Summary: {content_desc[:280]}" if content_desc else "",
        f"YouTube: {stats.yt_channel_title} | Videos: {' ; '.join(yt_titles)}" if yt_titles else "",
        f"Recent Reels: {' ; '.join(ig_captions)}" if ig_captions else "",
    ]
    dossier_text = "\n".join(p for p in dossier_parts if p)

    # Deterministic ~150-token dossier_short (0 LLM cost)
    dossier_short = (
        f"{full_name} (@{handle_norm}) | {category} | {stats.ig_followers_raw} | ER {stats.ig_er_pct}% | "
        f"Niches: {', '.join(sub_genres[:4]) or category} | Lang: {', '.join(languages[:3]) or 'English'} | "
        f"City: {city or 'India'} | {(content_desc or bio)[:140]}"
    )

    doc = CreatorVectorDoc(
        canonical_creator_id=canonical_id,
        postgres_id=str(row.get("id") or ""),
        primary_handle=f"@{handle_norm}",
        full_name=full_name,
        profile_url=str(row.get("profileUrl") or f"https://www.instagram.com/{handle_norm}/"),
        avatar_url=row.get("avatarUrl") or ig.get("profilePictureUrl") or None,
        sample_reel_url=row.get("sampleReelUrl") or None,
        platform_stats=stats,
        category=category,
        sub_genres=sub_genres,
        languages=languages or ["English"],
        city=city,
        state=state,
        india_signal=bool(row.get("indiaSignal", True)),
        india_score=india_score,
        india_score_components=india_components,
        contact=CreatorContact(
            email=row.get("primaryEmail") or None,
            whatsapp=row.get("whatsappNumber") or row.get("phone") or None,
            agency=row.get("agencyName") or None,
        ),
        rate_card=rate_card,
        thumbnails=[t for t in [row.get("avatarUrl")] if t],
        dossier_text=dossier_text,
        dossier_short=dossier_short,
        dossier_short_version=1,
        embedding=(existing_mongo or {}).get("embedding") or [],
        source="postgres_sync",
        synced_at=datetime.utcnow(),
    )

    aliases = [
        {
            "platform": "instagram",
            "platform_id": str(row.get("igUserId") or handle_norm),
            "handle_normalized": handle_norm,
            "canonical_creator_id": canonical_id,
        }
    ]
    if stats.yt_channel_url:
        yt_id = str(ig.get("youtubeChannelId") or "").strip()
        yt_handle = normalize_handle(stats.yt_channel_url.rstrip("/").split("/")[-1])
        if yt_handle:
            aliases.append(
                {
                    "platform": "youtube",
                    "platform_id": yt_id or yt_handle,
                    "handle_normalized": yt_handle,
                    "canonical_creator_id": canonical_id,
                }
            )
    return doc, aliases


async def sync_postgres_to_mongo(
    mongo: MonkeyMongoDB,
    llm: Optional[MonkeyLLMClient] = None,
    *,
    limit: int = 3500,
    only_india: bool = True,
    embed_missing: bool = True,
    export_seed_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Read-only batch sync from PostgreSQL -> isolated MongoDB monkey_ai.creator_vectors."""
    settings = get_settings()
    pg_url = settings.effective_pg_url
    if not pg_url:
        raise RuntimeError("DATABASE_URL / POSTGRES_READONLY_URL not configured")

    postgres_breaker.ensure_closed()
    try:
        conn = psycopg2.connect(pg_url, connect_timeout=10)
        conn.set_session(readonly=True, autocommit=True)
        cur = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
        where_clause = 'WHERE "indiaSignal" = true' if only_india else ""
        cur.execute(
            f"""
            SELECT
                "id", "handle", "fullName", "profileUrl", "avatarUrl",
                "primaryEmail", "phone", "whatsappNumber",
                "followersRaw", "followersCount", "followingCount", "postsCount",
                "publicBio", "category", "subGenres", "languages", "brandAffinity",
                "sampleReelUrl", "isVerified", "indiaSignal",
                "intakeStatus", "intakeCompletionPct", "city", "state",
                "contentDescription", "commercialRates", "mediaKitUrl",
                "managementType", "agencyName", "instagramInsights", "igUserId"
            FROM "Creator"
            {where_clause}
            ORDER BY "followersCount" DESC NULLS LAST
            LIMIT %s
            """,
            (limit,),
        )
        rows = [dict(r) for r in cur.fetchall()]
        cur.close()
        conn.close()
        postgres_breaker.record_success()
    except Exception:
        postgres_breaker.record_failure()
        raise

    synced = 0
    docs_needing_embed: List[CreatorVectorDoc] = []
    exported_seed: List[Dict[str, Any]] = []

    for row in rows:
        handle_norm = normalize_handle(row.get("handle") or "")
        if not handle_norm:
            continue
        cid = canonical_id_for_handle(handle_norm)
        existing = await mongo.creator_vectors.find_one({"canonical_creator_id": cid})
        doc, aliases = map_pg_row_to_creator_doc(row, existing_mongo=existing)
        if not doc.embedding or len(doc.embedding) != settings.embedding_dim:
            docs_needing_embed.append(doc)

        await mongo.creator_vectors.update_one(
            {"canonical_creator_id": doc.canonical_creator_id},
            {"$set": doc.model_dump()},
            upsert=True,
        )
        for alias in aliases:
            await mongo.creator_aliases.update_one(
                {"platform": alias["platform"], "handle_normalized": alias["handle_normalized"]},
                {"$set": alias},
                upsert=True,
            )
        synced += 1

    embedded_now = 0
    embed_cost_usd = 0.0
    if embed_missing and llm and docs_needing_embed:
        batch_size = 100
        for i in range(0, len(docs_needing_embed), batch_size):
            chunk = docs_needing_embed[i : i + batch_size]
            texts = [d.dossier_text[:2500] or d.dossier_short for d in chunk]
            vecs, tel = await llm.embed_texts(texts, session_cost_so_far=0.0)
            embed_cost_usd += tel.cost_usd
            for d, vec in zip(chunk, vecs):
                d.embedding = vec
                await mongo.creator_vectors.update_one(
                    {"canonical_creator_id": d.canonical_creator_id},
                    {"$set": {"embedding": vec}},
                )
                embedded_now += 1

    if export_seed_path:
        export_seed_path.parent.mkdir(parents=True, exist_ok=True)
        cursor = mongo.creator_vectors.find({}, {"_id": 0}).limit(limit)
        async for item in cursor:
            if isinstance(item.get("synced_at"), datetime):
                item["synced_at"] = item["synced_at"].isoformat() + "Z"
            exported_seed.append(item)
        with open(export_seed_path, "w", encoding="utf-8") as f:
            json.dump(exported_seed, f)

    now = datetime.utcnow()
    await mongo.sync_metadata.update_one(
        {"_id": "postgres_sync"},
        {
            "$set": {
                "last_synced_at": now,
                "total_synced": synced,
                "embedded_now": embedded_now,
                "embed_cost_usd": round(embed_cost_usd, 6),
            }
        },
        upsert=True,
    )
    return {
        "synced": synced,
        "embedded_now": embedded_now,
        "embed_cost_usd": round(embed_cost_usd, 6),
        "last_synced_at": now.isoformat() + "Z",
    }


async def load_seed_fixture(mongo: MonkeyMongoDB, seed_path: Path) -> int:
    """Loads local JSON seed fixture (with embeddings) so demos work even if Postgres is offline."""
    if not seed_path.exists():
        return 0
    with open(seed_path, "r", encoding="utf-8") as f:
        items = json.load(f)
    loaded = 0
    for item in items:
        cid = item.get("canonical_creator_id")
        if not cid:
            continue
        await mongo.creator_vectors.update_one(
            {"canonical_creator_id": cid},
            {"$set": item},
            upsert=True,
        )
        loaded += 1
    await mongo.sync_metadata.update_one(
        {"_id": "postgres_sync"},
        {"$set": {"last_synced_at": datetime.utcnow(), "total_synced": loaded, "source": "seed_fixture"}},
        upsert=True,
    )
    return loaded
