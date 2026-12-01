from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Optional

from pydantic_settings import BaseSettings, SettingsConfigDict


ROOT_DIR = Path(__file__).resolve().parents[2]
AI_ENGINE_DIR = Path(__file__).resolve().parents[1]


class Settings(BaseSettings):
    """Centralized typed settings for Monkey AI (loaded from .env / environment)."""

    model_config = SettingsConfigDict(
        env_file=(str(ROOT_DIR / ".env"), str(AI_ENGINE_DIR / ".env")),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Service & Auth
    monkey_env: str = "development"
    monkey_api_key: str = "tbm_monkey_local_dev_key"
    monkey_port: int = 8001
    default_tenant_id: str = "tbm"

    # Isolated MongoDB (NEVER writes to PostgreSQL)
    mongodb_uri: Optional[str] = None
    mongodb_db_name: str = "monkey_ai"
    use_in_memory_mongo_fallback: bool = True

    # Read-Only PostgreSQL Source (used ONLY by sync/postgres_sync.py)
    database_url: Optional[str] = None
    postgres_readonly_url: Optional[str] = None

    # LLM & Embeddings
    openai_api_key: Optional[str] = None
    llm_model: str = "gpt-4o-mini"
    embedding_model: str = "text-embedding-3-small"
    embedding_dim: int = 1536

    # Guardrails & Budgets
    session_cost_cap_usd: float = 0.15
    sync_stale_hours_threshold: int = 24
    max_discovery_cycles: int = 1

    # YouTube Data API v3 (for Phase 2 Live Discovery)
    youtube_api_key: Optional[str] = None

    @property
    def effective_pg_url(self) -> Optional[str]:
        return self.postgres_readonly_url or self.database_url


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
