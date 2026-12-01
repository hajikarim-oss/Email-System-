from __future__ import annotations

import time
from collections import deque
from typing import Deque

from ai_engine.schemas.models import DegradedReason


class CircuitOpenError(RuntimeError):
    def __init__(self, name: str, reason: DegradedReason):
        self.name = name
        self.reason = reason
        super().__init__(f"Circuit breaker '{name}' is OPEN ({reason.value})")


class CircuitBreaker:
    """Lightweight sliding-window circuit breaker: 5 failures in 60s -> open for 30s."""

    def __init__(
        self,
        name: str,
        reason: DegradedReason,
        failure_threshold: int = 5,
        window_seconds: float = 60.0,
        recovery_seconds: float = 30.0,
    ):
        self.name = name
        self.reason = reason
        self.failure_threshold = failure_threshold
        self.window_seconds = window_seconds
        self.recovery_seconds = recovery_seconds
        self._failures: Deque[float] = deque()
        self._open_until: float = 0.0

    def allow_request(self) -> bool:
        now = time.monotonic()
        if now < self._open_until:
            return False
        return True

    def ensure_closed(self) -> None:
        if not self.allow_request():
            raise CircuitOpenError(self.name, self.reason)

    def record_success(self) -> None:
        self._failures.clear()
        self._open_until = 0.0

    def record_failure(self) -> None:
        now = time.monotonic()
        self._failures.append(now)
        cutoff = now - self.window_seconds
        while self._failures and self._failures[0] < cutoff:
            self._failures.popleft()
        if len(self._failures) >= self.failure_threshold:
            self._open_until = now + self.recovery_seconds

    def reset(self) -> None:
        self._failures.clear()
        self._open_until = 0.0

    @property
    def is_open(self) -> bool:
        return not self.allow_request()


# Global dependency circuit breakers
openai_breaker = CircuitBreaker("openai", DegradedReason.OPENAI_CIRCUIT_OPEN)
meta_breaker = CircuitBreaker("meta", DegradedReason.META_CIRCUIT_OPEN)
yt_breaker = CircuitBreaker("youtube", DegradedReason.YT_CIRCUIT_OPEN)
postgres_breaker = CircuitBreaker("postgres", DegradedReason.POSTGRES_SYNC_UNAVAILABLE)
