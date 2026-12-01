from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import yaml
from openai import AsyncOpenAI

from ai_engine.config.settings import AI_ENGINE_DIR, get_settings
from ai_engine.core.circuit_breaker import CircuitOpenError, openai_breaker
from ai_engine.schemas.models import TelemetryStats


class CostCapExceededError(RuntimeError):
    """Raised before an LLM call when a session has reached SESSION_COST_CAP_USD."""

    def __init__(self, current_cost: float, cap: float):
        self.current_cost = current_cost
        self.cap = cap
        super().__init__(f"Session cost cap exceeded (${current_cost:.4f} >= ${cap:.4f})")


def load_model_pricing() -> Dict[str, Dict[str, float]]:
    pricing_path = AI_ENGINE_DIR / "config" / "model_pricing.yaml"
    with open(pricing_path, "r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    return data.get("models", {})


MODEL_PRICING = load_model_pricing()


def compute_cost_usd(model: str, tokens_in: int, tokens_out: int) -> float:
    rates = MODEL_PRICING.get(model) or MODEL_PRICING.get("gpt-4o-mini", {"input_per_1m": 0.15, "output_per_1m": 0.60})
    in_cost = (tokens_in * float(rates.get("input_per_1m", 0.0))) / 1_000_000.0
    out_cost = (tokens_out * float(rates.get("output_per_1m", 0.0))) / 1_000_000.0
    return round(in_cost + out_cost, 6)


class MonkeyLLMClient:
    """Centralized async OpenAI wrapper with pricing telemetry, circuit breaker, and session cost cap."""

    def __init__(self, api_key: Optional[str] = None, cost_cap_usd: Optional[float] = None):
        settings = get_settings()
        self.api_key = api_key if api_key is not None else settings.openai_api_key
        self.cost_cap_usd = cost_cap_usd if cost_cap_usd is not None else settings.session_cost_cap_usd
        self._client: Optional[AsyncOpenAI] = AsyncOpenAI(api_key=self.api_key) if self.api_key else None

    def _ensure_ready(self, session_cost_so_far: float) -> AsyncOpenAI:
        if session_cost_so_far >= self.cost_cap_usd:
            raise CostCapExceededError(session_cost_so_far, self.cost_cap_usd)
        openai_breaker.ensure_closed()
        if not self._client:
            raise RuntimeError("OPENAI_API_KEY is not configured")
        return self._client

    async def chat_json(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        model: Optional[str] = None,
        temperature: float = 0.15,
        max_tokens: int = 1800,
        timeout_sec: float = 20.0,
        session_cost_so_far: float = 0.0,
    ) -> Tuple[Dict[str, Any], TelemetryStats]:
        client = self._ensure_ready(session_cost_so_far)
        chosen_model = model or get_settings().llm_model
        t0 = time.perf_counter()
        try:
            resp = await client.chat.completions.create(
                model=chosen_model,
                temperature=temperature,
                max_tokens=max_tokens,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                timeout=timeout_sec,
            )
            openai_breaker.record_success()
            latency_ms = int((time.perf_counter() - t0) * 1000)
            usage = resp.usage
            tokens_in = int(usage.prompt_tokens if usage else 0)
            tokens_out = int(usage.completion_tokens if usage else 0)
            cost_usd = compute_cost_usd(chosen_model, tokens_in, tokens_out)
            content = resp.choices[0].message.content or "{}"
            parsed = json.loads(content)
            return parsed, TelemetryStats(
                latency_ms=latency_ms,
                tokens_in=tokens_in,
                tokens_out=tokens_out,
                cost_usd=cost_usd,
            )
        except (CostCapExceededError, CircuitOpenError):
            raise
        except Exception:
            openai_breaker.record_failure()
            raise

    async def embed_texts(
        self,
        texts: List[str],
        *,
        model: Optional[str] = None,
        session_cost_so_far: float = 0.0,
    ) -> Tuple[List[List[float]], TelemetryStats]:
        if not texts:
            return [], TelemetryStats()
        client = self._ensure_ready(session_cost_so_far)
        chosen_model = model or get_settings().embedding_model
        t0 = time.perf_counter()
        try:
            resp = await client.embeddings.create(model=chosen_model, input=texts, timeout=25.0)
            openai_breaker.record_success()
            latency_ms = int((time.perf_counter() - t0) * 1000)
            tokens_in = int(resp.usage.prompt_tokens if resp.usage else 0)
            cost_usd = compute_cost_usd(chosen_model, tokens_in, 0)
            vectors = [item.embedding for item in sorted(resp.data, key=lambda d: d.index)]
            return vectors, TelemetryStats(
                latency_ms=latency_ms,
                tokens_in=tokens_in,
                tokens_out=0,
                cost_usd=cost_usd,
            )
        except (CostCapExceededError, CircuitOpenError):
            raise
        except Exception:
            openai_breaker.record_failure()
            raise
