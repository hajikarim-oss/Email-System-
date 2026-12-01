from __future__ import annotations

import os
import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

import httpx

from ai_engine.config.settings import ROOT_DIR, get_settings
from ai_engine.core.circuit_breaker import meta_breaker, yt_breaker
from ai_engine.core.llm_client import MonkeyLLMClient
from ai_engine.db.mongo import MonkeyMongoDB
from ai_engine.schemas.models import (
    AvgViewsSource,
    CreatorContact,
    CreatorVectorDoc,
    DegradedReason,
    IndiaScoreComponent,
    PlatformStats,
    RateCard,
    RateSource,
)
from ai_engine.sync.postgres_sync import (
    canonical_id_for_handle,
    estimate_reel_rate_inr,
    format_compact,
    normalize_handle,
)


BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def _read_root_env(key: str) -> str:
    val = os.getenv(key, "").strip()
    if val:
        return val
    env_path = ROOT_DIR / ".env"
    if env_path.exists():
        text = env_path.read_text(encoding="utf-8", errors="ignore")
        m = re.search(rf"^\s*{re.escape(key)}\s*=\s*(.+)\s*$", text, re.M)
        if m:
            return m.group(1).strip().strip('"').strip("'")
    return ""


async def _socialcrawl_similar_handles(seed_handle: str, limit: int = 35) -> List[str]:
    """Fetches lookalike Instagram handles from SocialCrawl /v1/instagram/similar?handle=."""
    sc_key = _read_root_env("SOCIALCRAWL_API_KEY")
    if not sc_key:
        return []
    clean = normalize_handle(seed_handle)
    try:
        async with httpx.AsyncClient(timeout=14.0) as client:
            resp = await client.get(
                f"https://www.socialcrawl.dev/v1/instagram/similar?handle={clean}",
                headers={"x-api-key": sc_key},
            )
            if resp.status_code != 200:
                return []
            data = resp.json()
            raw_list = (
                data.get("similar")
                or data.get("accounts")
                or data.get("users")
                or data.get("data")
                or []
            )
            if isinstance(raw_list, dict):
                raw_list = raw_list.get("similar") or raw_list.get("accounts") or raw_list.get("users") or []
            handles: List[str] = []
            for item in raw_list:
                if isinstance(item, str):
                    h = normalize_handle(item)
                elif isinstance(item, dict):
                    h = normalize_handle(item.get("username") or item.get("handle") or "")
                else:
                    h = ""
                if h and h not in handles:
                    handles.append(h)
                if len(handles) >= limit:
                    break
            return handles
    except Exception:
        return []


async def _socialcrawl_search_profiles(query: str, limit: int = 20) -> List[str]:
    """Searches Instagram directly via SocialCrawl /v1/instagram/search/profiles?query=."""
    sc_key = _read_root_env("SOCIALCRAWL_API_KEY")
    if not sc_key:
        return []
    try:
        async with httpx.AsyncClient(timeout=14.0) as client:
            resp = await client.get(
                "https://www.socialcrawl.dev/v1/instagram/search/profiles",
                params={"query": query},
                headers={"x-api-key": sc_key},
            )
            if resp.status_code != 200:
                return []
            data = resp.json()
            raw_list = data.get("profiles") or data.get("users") or data.get("data") or []
            handles: List[str] = []
            for item in raw_list:
                h = normalize_handle(item.get("username") or item.get("handle") or "") if isinstance(item, dict) else ""
                if h and h not in handles:
                    handles.append(h)
                if len(handles) >= limit:
                    break
            return handles
    except Exception:
        return []


async def _hydrate_ig_via_meta_graph(handle: str) -> Optional[Dict[str, Any]]:
    """Hydrates an IG Business/Creator profile via $0 Meta Graph Business Discovery."""
    token = _read_root_env("IG_ACCESS_TOKEN")
    biz_id = _read_root_env("IG_BUSINESS_ACCOUNT_ID")
    if not token or not biz_id:
        return None
    meta_breaker.ensure_closed()
    clean = normalize_handle(handle)
    fields = (
        f"business_discovery.username({clean})"
        "{username,name,biography,website,followers_count,follows_count,media_count,"
        "profile_picture_url,media.limit(12){caption,like_count,comments_count,permalink}}"
    )
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                f"https://graph.facebook.com/v21.0/{biz_id}",
                params={"fields": fields, "access_token": token},
            )
            if resp.status_code == 200:
                meta_breaker.record_success()
                bd = (resp.json() or {}).get("business_discovery")
                return bd if isinstance(bd, dict) else None
            if resp.status_code in (429, 403):
                meta_breaker.record_failure()
    except Exception:
        meta_breaker.record_failure()
    return None


async def _youtube_search_handles(query: str, limit: int = 15) -> List[Dict[str, Any]]:
    """Best-effort $0 YouTube ytInitialData search extracting channel titles & linked IG handles."""
    yt_breaker.ensure_closed()
    results: List[Dict[str, Any]] = []
    try:
        async with httpx.AsyncClient(
            timeout=6.0,
            headers={"User-Agent": BROWSER_UA, "Accept-Language": "en-IN,en;q=0.9"},
        ) as client:
            resp = await client.get("https://www.youtube.com/results", params={"search_query": query})
            if resp.status_code != 200:
                return []
            m = re.search(r"var\s+ytInitialData\s*=\s*(\{.*?\});</script>", resp.text)
            if not m:
                return []
            import json

            data = json.loads(m.group(1))
            sections = (
                data.get("contents", {})
                .get("twoColumnSearchResultsRenderer", {})
                .get("primaryContents", {})
                .get("sectionListRenderer", {})
                .get("contents", [])
            )
            seen = set()
            for sec in sections:
                for it in (sec.get("itemSectionRenderer") or {}).get("contents") or []:
                    vr = it.get("videoRenderer")
                    cr = it.get("channelRenderer")
                    if cr:
                        base = cr.get("navigationEndpoint", {}).get("browseEndpoint", {}).get("canonicalBaseUrl", "")
                        title = cr.get("title", {}).get("simpleText", "")
                        h = normalize_handle(base.lstrip("/"))
                        if h and h not in seen and not h.startswith("channel/"):
                            seen.add(h)
                            results.append({"handle": h, "title": title, "yt_url": f"https://www.youtube.com{base}"})
                    elif vr:
                        runs = vr.get("ownerText", {}).get("runs") or []
                        if runs:
                            base = runs[0].get("navigationEndpoint", {}).get("browseEndpoint", {}).get("canonicalBaseUrl", "")
                            title = runs[0].get("text", "")
                            h = normalize_handle(base.lstrip("/"))
                            if h and h not in seen and not h.startswith("channel/"):
                                seen.add(h)
                                results.append({"handle": h, "title": title, "yt_url": f"https://www.youtube.com{base}"})
                    if len(results) >= limit:
                        return results
            yt_breaker.record_success()
    except Exception:
        yt_breaker.record_failure()
    return results


async def discover_and_ingest_gap(
    *,
    mongo: MonkeyMongoDB,
    llm: MonkeyLLMClient,
    bucket_name: str,
    queries: List[str],
    seed_handles: List[str],
    cities: List[str],
    max_new_creators: int = 35,
    session_cost_so_far: float = 0.0,
) -> Tuple[int, List[str], float]:
    """Deep Mode Live Discovery:
    1. Checks 7-day discovery_cache first.
    2. Expands lookalikes via SocialCrawl from top seed handles + YouTube niche search.
    3. Hydrates new handles via $0 Meta Graph Business Discovery, embeds, and upserts into monkey_ai.creator_vectors!
    """
    degraded: List[str] = []
    candidate_handles: List[str] = []
    seen_handles = set()

    # 1. SocialCrawl lookalikes from top 2 matching seeds
    for seed in seed_handles[:2]:
        q_norm = f"similar:{normalize_handle(seed)}"
        cached = await mongo.discovery_cache.find_one({"provider": "socialcrawl", "query_normalized": q_norm})
        if cached and cached.get("results"):
            found = list(cached["results"])
        else:
            found = await _socialcrawl_similar_handles(seed, limit=40)
            if found:
                await mongo.discovery_cache.update_one(
                    {"provider": "socialcrawl", "query_normalized": q_norm},
                    {
                        "$set": {
                            "results": found,
                            "expires_at": datetime.utcnow() + timedelta(days=7),
                        }
                    },
                    upsert=True,
                )
        for h in found:
            if h not in seen_handles:
                seen_handles.add(h)
                candidate_handles.append(h)

    # 1b. Direct SocialCrawl Instagram profile search for niche + city
    search_q = f"{bucket_name} {cities[0] if cities else 'India'}".strip()
    sc_search_found = await _socialcrawl_search_profiles(search_q, limit=20)
    for h in sc_search_found:
        if h not in seen_handles:
            seen_handles.add(h)
            candidate_handles.append(h)

    # 2. YouTube niche discovery (capped at 2 queries per bucket)
    for q in queries[:2]:
        city_hint = f" {cities[0]}" if cities else " India"
        full_q = f"{q}{city_hint}".strip()
        q_norm = re.sub(r"\s+", " ", full_q.lower())
        cached = await mongo.discovery_cache.find_one({"provider": "youtube_ytinitial", "query_normalized": q_norm})
        if cached and cached.get("results"):
            yt_found = list(cached["results"])
        else:
            yt_found = await _youtube_search_handles(full_q, limit=15)
            if yt_found:
                await mongo.discovery_cache.update_one(
                    {"provider": "youtube_ytinitial", "query_normalized": q_norm},
                    {
                        "$set": {
                            "results": yt_found,
                            "expires_at": datetime.utcnow() + timedelta(days=7),
                        }
                    },
                    upsert=True,
                )
        for item in yt_found:
            h = normalize_handle(item.get("handle") or "")
            if h and h not in seen_handles:
                seen_handles.add(h)
                candidate_handles.append(h)

    if not candidate_handles:
        return 0, degraded, 0.0

    # Filter out handles already in monkey_ai.creator_vectors
    new_handles: List[str] = []
    for h in candidate_handles:
        cid = canonical_id_for_handle(h)
        exists = await mongo.creator_vectors.find_one({"canonical_creator_id": cid}, {"_id": 1})
        if not exists:
            new_handles.append(h)
        if len(new_handles) >= max_new_creators:
            break

    # 3. Hydrate new handles via $0 Meta Graph Business Discovery
    new_docs: List[CreatorVectorDoc] = []
    for h in new_handles[:25]:
        try:
            bd = await _hydrate_ig_via_meta_graph(h)
        except Exception:
            degraded.append(DegradedReason.META_CIRCUIT_OPEN.value)
            break
        if not bd:
            continue
        followers = int(bd.get("followers_count") or 0)
        if followers < 2_000:
            continue

        bio = str(bd.get("biography") or "")
        media_items = (bd.get("media") or {}).get("data") or []
        likes = [int(m.get("like_count") or 0) for m in media_items if m.get("like_count") is not None]
        comments = [int(m.get("comments_count") or 0) for m in media_items if m.get("comments_count") is not None]
        avg_likes = int(sum(likes) / len(likes)) if likes else 0
        avg_comments = int(sum(comments) / len(comments)) if comments else 0
        er_pct = round(((avg_likes + avg_comments) / max(1, followers)) * 100.0, 2) if (avg_likes or avg_comments) else 3.0
        captions = [str(m.get("caption") or "").strip()[:140] for m in media_items[:6] if m.get("caption")]

        email_m = re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", bio)
        full_name = str(bd.get("name") or f"@{h}").strip()
        detected_city = None
        bio_low = f"{bio} {' '.join(captions)}".lower()
        for city_name in ["Bengaluru", "Bangalore", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune", "Kolkata", "Gurugram", "Noida"]:
            if city_name.lower() in bio_low:
                detected_city = "Bengaluru" if city_name == "Bangalore" else city_name
                break

        est_rate = estimate_reel_rate_inr(followers, bucket_name)
        dossier_text = (
            f"Creator: {full_name} (@{h})\nCategory: {bucket_name}\nLocation: {detected_city or 'India'}\n"
            f"Bio: {bio[:260]}\nRecent Reels: {' ; '.join(captions)}"
        )
        dossier_short = (
            f"{full_name} (@{h}) | {bucket_name} | {format_compact(followers)} | ER {er_pct}% | "
            f"Niches: {bucket_name} | Lang: English, Hindi | City: {detected_city or 'India'} | {bio[:130]}"
        )
        cid = canonical_id_for_handle(h)
        new_docs.append(
            CreatorVectorDoc(
                canonical_creator_id=cid,
                primary_handle=f"@{h}",
                full_name=full_name,
                profile_url=f"https://www.instagram.com/{h}/",
                avatar_url=bd.get("profile_picture_url") or None,
                platform_stats=PlatformStats(
                    ig_followers=followers,
                    ig_followers_raw=format_compact(followers),
                    ig_er_pct=er_pct,
                    ig_avg_likes=avg_likes,
                    ig_avg_comments=avg_comments,
                    ig_avg_engagement=avg_likes + avg_comments,
                    ig_est_views=int(followers * 0.35),
                    avg_views_source=AvgViewsSource.ESTIMATED_IG_BENCHMARK,
                ),
                category=bucket_name,
                sub_genres=[bucket_name],
                languages=["English", "Hindi"],
                city=detected_city,
                india_signal=True,
                india_score=80.0,
                india_score_components=[
                    IndiaScoreComponent(signal="live_discovery_meta_graph", weight=1.0, value=0.8, source="meta_graph")
                ],
                contact=CreatorContact(email=email_m.group(0) if email_m else None),
                rate_card=RateCard(estimated_reel_inr=est_rate, rate_source=RateSource.ESTIMATED),
                dossier_text=dossier_text,
                dossier_short=dossier_short,
                source="live_ig_tree",
            )
        )

    if not new_docs:
        return 0, degraded, 0.0

    # 4. Embed newly hydrated creators and store in monkey_ai.creator_vectors
    added_cost = 0.0
    try:
        vecs, tel = await llm.embed_texts(
            [d.dossier_text[:2000] for d in new_docs],
            session_cost_so_far=session_cost_so_far,
        )
        added_cost = tel.cost_usd
        for d, v in zip(new_docs, vecs):
            d.embedding = v
    except Exception:
        pass

    for d in new_docs:
        await mongo.creator_vectors.update_one(
            {"canonical_creator_id": d.canonical_creator_id},
            {"$set": d.model_dump()},
            upsert=True,
        )
        await mongo.creator_aliases.update_one(
            {"platform": "instagram", "handle_normalized": normalize_handle(d.primary_handle)},
            {
                "$set": {
                    "platform": "instagram",
                    "platform_id": normalize_handle(d.primary_handle),
                    "handle_normalized": normalize_handle(d.primary_handle),
                    "canonical_creator_id": d.canonical_creator_id,
                }
            },
            upsert=True,
        )

    return len(new_docs), degraded, added_cost
