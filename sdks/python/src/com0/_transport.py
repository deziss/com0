"""Internal HTTP transport — sync + async, retry-aware.

Resource classes (sync and async) call into one of these. Keeping them tiny
means the public surface stays consistent across both flavours.
"""
from __future__ import annotations

import asyncio
import random
import time
import uuid
from collections.abc import Mapping
from typing import Any

import httpx

from com0.errors import (
    Com0AuthError,
    Com0Error,
    Com0NetworkError,
    Com0NotFoundError,
    Com0RateLimitError,
    Com0ServerError,
    Com0ValidationError,
    is_retryable,
)


class _BaseTransport:
    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        timeout: float,
        max_retries: int,
        retry_base_delay: float,
        user_agent: str,
    ) -> None:
        self._base_url = base_url.rstrip("/") + "/"
        self._api_key = api_key
        self._timeout = timeout
        self._max_retries = max_retries
        self._retry_base = retry_base_delay
        self._user_agent = user_agent

    def _headers(self, idempotency_key: str | None) -> dict[str, str]:
        h = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": self._user_agent,
            "X-Com0-Client": "com0-python",
            "X-Request-Id": str(uuid.uuid4()),
        }
        if idempotency_key:
            h["Idempotency-Key"] = idempotency_key
        return h

    def _backoff(self, attempt: int, last: BaseException | None) -> float:
        if isinstance(last, Com0RateLimitError) and last.retry_after_ms:
            return last.retry_after_ms / 1000.0
        cap = min(30.0, self._retry_base * (2**attempt))
        return random.random() * cap


def _map_error(resp: httpx.Response) -> Com0Error:
    try:
        body = resp.json()
    except Exception:  # noqa: BLE001
        body = {}
    message = body.get("message") if isinstance(body, dict) else None
    message = message or f"request failed with status {resp.status_code}"
    code = body.get("code") if isinstance(body, dict) else None
    request_id = resp.headers.get("x-request-id")
    common = {"status": resp.status_code, "code": code, "request_id": request_id, "raw": body}
    if resp.status_code in (401, 403):
        return Com0AuthError(message, **common)
    if resp.status_code == 404:
        return Com0NotFoundError(message, **common)
    if resp.status_code in (400, 422):
        return Com0ValidationError(message, **common)
    if resp.status_code == 429:
        retry_after = resp.headers.get("retry-after")
        retry_after_ms = int(float(retry_after) * 1000) if retry_after else None
        return Com0RateLimitError(message, retry_after_ms=retry_after_ms, **common)
    if resp.status_code >= 500:
        return Com0ServerError(message, **common)
    return Com0Error(message, **common)


class SyncTransport(_BaseTransport):
    def __init__(self, *, client: httpx.Client | None = None, **kw: Any) -> None:
        super().__init__(**kw)
        self._client = client or httpx.Client(base_url=self._base_url, timeout=self._timeout)

    def request(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        params: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> Any:
        last_err: BaseException | None = None
        attempt = 0
        while attempt <= self._max_retries:
            try:
                resp = self._client.request(
                    method,
                    path.lstrip("/"),
                    json=json,
                    params=params,
                    headers=self._headers(idempotency_key),
                )
                if resp.is_success:
                    return resp.json() if resp.content else None
                err = _map_error(resp)
                if not is_retryable(err) or attempt == self._max_retries:
                    raise err
                last_err = err
            except httpx.HTTPError as exc:
                wrapped = Com0NetworkError(str(exc))
                if attempt == self._max_retries:
                    raise wrapped from exc
                last_err = wrapped
            time.sleep(self._backoff(attempt, last_err))
            attempt += 1
        if last_err:
            raise last_err
        raise Com0Error("unreachable")

    def close(self) -> None:
        self._client.close()


class AsyncTransport(_BaseTransport):
    def __init__(self, *, client: httpx.AsyncClient | None = None, **kw: Any) -> None:
        super().__init__(**kw)
        self._client = client or httpx.AsyncClient(base_url=self._base_url, timeout=self._timeout)

    async def request(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        params: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> Any:
        last_err: BaseException | None = None
        attempt = 0
        while attempt <= self._max_retries:
            try:
                resp = await self._client.request(
                    method,
                    path.lstrip("/"),
                    json=json,
                    params=params,
                    headers=self._headers(idempotency_key),
                )
                if resp.is_success:
                    return resp.json() if resp.content else None
                err = _map_error(resp)
                if not is_retryable(err) or attempt == self._max_retries:
                    raise err
                last_err = err
            except httpx.HTTPError as exc:
                wrapped = Com0NetworkError(str(exc))
                if attempt == self._max_retries:
                    raise wrapped from exc
                last_err = wrapped
            await asyncio.sleep(self._backoff(attempt, last_err))
            attempt += 1
        if last_err:
            raise last_err
        raise Com0Error("unreachable")

    async def aclose(self) -> None:
        await self._client.aclose()
