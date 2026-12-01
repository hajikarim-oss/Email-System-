from __future__ import annotations

import json
import re
from typing import Any, Dict, Optional, Tuple

import httpx
from bs4 import BeautifulSoup

from ai_engine.core.llm_client import MonkeyLLMClient
from ai_engine.schemas.models import DegradedReason, ProductAnalysis, TelemetryStats


BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def _extract_price_inr(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw)
    m = re.search(r"(\d[\d,]{2,7})", str(raw))
    if not m:
        return None
    val = int(m.group(1).replace(",", ""))
    return val if 50 <= val <= 10_000_000 else None


def _extract_json_ld_product(soup: BeautifulSoup) -> Dict[str, Any]:
    for tag in soup.find_all("script", attrs={"type": "application/ld+json"}):
        try:
            data = json.loads(tag.string or "")
        except Exception:
            continue
        items = data if isinstance(data, list) else [data]
        for item in items:
            if not isinstance(item, dict):
                continue
            graph = item.get("@graph")
            candidates = graph if isinstance(graph, list) else [item]
            for cand in candidates:
                if isinstance(cand, dict) and str(cand.get("@type", "")).lower() == "product":
                    return cand
    return {}


async def analyze_product_url(
    url: Optional[str],
    raw_brief: str,
    llm: Optional[MonkeyLLMClient] = None,
    session_cost_so_far: float = 0.0,
) -> Tuple[ProductAnalysis, TelemetryStats]:
    """Scrapes product URL (2s timeout, BS4 + JSON-LD) -> falls back to LLM inference -> never blocks brief."""
    if not url or not url.strip().startswith("http"):
        return ProductAnalysis(inferred=True), TelemetryStats()

    clean_url = url.strip().rstrip("),.")
    extracted: Dict[str, Any] = {}
    visible_text = ""

    try:
        async with httpx.AsyncClient(
            timeout=2.5,
            follow_redirects=True,
            headers={"User-Agent": BROWSER_UA, "Accept-Language": "en-IN,en;q=0.9"},
        ) as client:
            resp = await client.get(clean_url)
            if resp.status_code == 200 and resp.text:
                soup = BeautifulSoup(resp.text, "html.parser")

                def meta(prop: str) -> Optional[str]:
                    tag = soup.find("meta", attrs={"property": prop}) or soup.find("meta", attrs={"name": prop})
                    if tag and tag.get("content"):
                        return str(tag["content"]).strip()
                    return None

                ld = _extract_json_ld_product(soup)
                offers = ld.get("offers")
                if isinstance(offers, list) and offers:
                    offers = offers[0]
                ld_price = offers.get("price") if isinstance(offers, dict) else None

                title = meta("og:title") or ld.get("name") or (soup.title.string.strip() if soup.title and soup.title.string else None)
                desc = meta("og:description") or meta("description") or ld.get("description")
                price = _extract_price_inr(meta("og:price:amount") or meta("product:price:amount") or ld_price)
                category = meta("product:category") or ld.get("category")

                if title:
                    extracted["title"] = str(title)[:180]
                if desc:
                    extracted["description"] = str(desc)[:400]
                if price:
                    extracted["price_inr"] = price
                if category:
                    extracted["category"] = str(category)[:100]

                visible_text = re.sub(r"\s+", " ", soup.get_text(" ", strip=True))[:500]
    except Exception:
        return (
            ProductAnalysis(
                url=clean_url,
                inferred=True,
                degraded_reason=DegradedReason.PRODUCT_URL_UNREACHABLE.value,
            ),
            TelemetryStats(),
        )

    # If we extracted >= 2 structured fields, return immediately without extra LLM cost
    if len(extracted) >= 2:
        return (
            ProductAnalysis(
                url=clean_url,
                title=extracted.get("title"),
                description=extracted.get("description"),
                price_inr=extracted.get("price_inr"),
                category=extracted.get("category"),
                inferred=False,
            ),
            TelemetryStats(),
        )

    # Fallback: infer product details from URL slug + brief + first 500 chars via LLM
    if llm:
        try:
            parsed, tel = await llm.chat_json(
                system_prompt=(
                    "You are an Indian consumer product analyst. Extract product title, category, "
                    "approximate INR price (integer or null), target_buyer_persona, and 3 visual_hooks "
                    "for Instagram Reels. Return strict JSON."
                ),
                user_prompt=(
                    f"URL: {clean_url}\nBrief: {raw_brief[:500]}\n"
                    f"Page excerpt: {visible_text or '(JS-rendered / empty)'}"
                ),
                max_tokens=300,
                session_cost_so_far=session_cost_so_far,
            )
            return (
                ProductAnalysis(
                    url=clean_url,
                    title=parsed.get("title") or extracted.get("title"),
                    description=parsed.get("description") or extracted.get("description"),
                    price_inr=_extract_price_inr(parsed.get("price_inr")) or extracted.get("price_inr"),
                    category=parsed.get("category") or extracted.get("category"),
                    target_buyer_persona=parsed.get("target_buyer_persona"),
                    visual_hooks=list(parsed.get("visual_hooks") or [])[:4],
                    inferred=True,
                ),
                tel,
            )
        except Exception:
            pass

    return (
        ProductAnalysis(
            url=clean_url,
            title=extracted.get("title"),
            description=extracted.get("description"),
            inferred=True,
            degraded_reason=DegradedReason.PRODUCT_URL_UNREACHABLE.value if not extracted else None,
        ),
        TelemetryStats(),
    )
