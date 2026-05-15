"""Public client classes — the only thing most users import."""
from __future__ import annotations

import os
from typing import TYPE_CHECKING

from com0._transport import AsyncTransport, SyncTransport
from com0.resources import (
    Agents,
    AsyncAgents,
    AsyncContacts,
    AsyncMessages,
    Contacts,
    Messages,
)

if TYPE_CHECKING:
    import httpx


_DEFAULT_BASE_URL = "https://api.com0.dev"
_USER_AGENT = "com0-python/0.1.0"


class Com0:
    """Synchronous Com0 client.

    >>> client = Com0(api_key="com0_live_...")
    >>> client.messages.send(channel="SMS", to="+15555550123", body={"text": "hi"})
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 60.0,
        max_retries: int = 3,
        retry_base_delay: float = 0.2,
        http_client: "httpx.Client | None" = None,
        user_agent: str = _USER_AGENT,
    ) -> None:
        api_key = api_key or os.environ.get("COM0_API_KEY")
        if not api_key:
            raise ValueError(
                "Com0: missing api_key. Pass api_key=... or set COM0_API_KEY in your environment."
            )
        self._t = SyncTransport(
            base_url=base_url or os.environ.get("COM0_BASE_URL") or _DEFAULT_BASE_URL,
            api_key=api_key,
            timeout=timeout,
            max_retries=max_retries,
            retry_base_delay=retry_base_delay,
            user_agent=user_agent,
            client=http_client,
        )
        self.messages = Messages(self._t)
        self.contacts = Contacts(self._t)
        self.agents = Agents(self._t)

    def close(self) -> None:
        self._t.close()

    def __enter__(self) -> "Com0":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


class AsyncCom0:
    """Asynchronous Com0 client. Use as an async context manager.

    >>> async with AsyncCom0(api_key="com0_live_...") as client:
    ...     await client.messages.send(channel="SMS", to="+15555550123", body={"text": "hi"})
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 60.0,
        max_retries: int = 3,
        retry_base_delay: float = 0.2,
        http_client: "httpx.AsyncClient | None" = None,
        user_agent: str = _USER_AGENT,
    ) -> None:
        api_key = api_key or os.environ.get("COM0_API_KEY")
        if not api_key:
            raise ValueError(
                "AsyncCom0: missing api_key. Pass api_key=... or set COM0_API_KEY in your environment."
            )
        self._t = AsyncTransport(
            base_url=base_url or os.environ.get("COM0_BASE_URL") or _DEFAULT_BASE_URL,
            api_key=api_key,
            timeout=timeout,
            max_retries=max_retries,
            retry_base_delay=retry_base_delay,
            user_agent=user_agent,
            client=http_client,
        )
        self.messages = AsyncMessages(self._t)
        self.contacts = AsyncContacts(self._t)
        self.agents = AsyncAgents(self._t)

    async def aclose(self) -> None:
        await self._t.aclose()

    async def __aenter__(self) -> "AsyncCom0":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()
