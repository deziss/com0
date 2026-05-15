"""Typed exceptions raised by the Com0 SDK.

The hierarchy mirrors the Node SDK so docs/examples translate cleanly.
"""
from __future__ import annotations

from typing import Any


class Com0Error(Exception):
    """Base class for every error raised by the SDK."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
        request_id: str | None = None,
        raw: Any = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.raw = raw


class Com0AuthError(Com0Error):
    """401/403 — bad or missing API key, or insufficient permissions."""


class Com0NotFoundError(Com0Error):
    """404 — the resource doesn't exist."""


class Com0ValidationError(Com0Error):
    """400/422 — request didn't pass server-side validation."""


class Com0RateLimitError(Com0Error):
    """429 — slow down. `retry_after_ms` is set when the server provides it."""

    def __init__(self, message: str, *, retry_after_ms: int | None = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.retry_after_ms = retry_after_ms


class Com0ServerError(Com0Error):
    """5xx — Com0 problem. Retryable."""


class Com0NetworkError(Com0Error):
    """Transport-level failure (DNS, connection reset, timeout). Retryable."""


def is_retryable(err: BaseException) -> bool:
    return isinstance(err, (Com0NetworkError, Com0RateLimitError, Com0ServerError))
