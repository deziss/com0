"""Resource classes — paired sync + async to keep both clients in lockstep."""
from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from datetime import datetime
from typing import Any

from com0._transport import AsyncTransport, SyncTransport
from com0.models import Channel, Contact, Message


def _scheduled(value: datetime | str | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return value


class _Messages:
    """Shared serialization between Messages / AsyncMessages."""

    def _send_payload(
        self,
        *,
        channel: Channel,
        to: str,
        from_: str | None,
        template_id: str | None,
        template_variables: Mapping[str, Any] | None,
        body: Mapping[str, Any] | None,
        scheduled_for: datetime | str | None,
        contact_id: str | None,
        metadata: Mapping[str, Any] | None,
    ) -> dict[str, Any]:
        return {
            "channel": channel,
            "to": to,
            "from": from_,
            "templateId": template_id,
            "templateVariables": dict(template_variables) if template_variables else None,
            "body": dict(body) if body else None,
            "scheduledFor": _scheduled(scheduled_for),
            "contactId": contact_id,
            "metadata": dict(metadata) if metadata else None,
        }


class Messages(_Messages):
    def __init__(self, t: SyncTransport) -> None:
        self._t = t

    def send(
        self,
        *,
        channel: Channel,
        to: str,
        from_: str | None = None,
        template_id: str | None = None,
        template_variables: Mapping[str, Any] | None = None,
        body: Mapping[str, Any] | None = None,
        scheduled_for: datetime | str | None = None,
        contact_id: str | None = None,
        metadata: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> Message:
        payload = self._send_payload(
            channel=channel, to=to, from_=from_, template_id=template_id,
            template_variables=template_variables, body=body,
            scheduled_for=scheduled_for, contact_id=contact_id, metadata=metadata,
        )
        data = self._t.request("POST", "/v1/messages", json=payload, idempotency_key=idempotency_key)
        return Message.model_validate(data)

    def send_batch(self, messages: list[Mapping[str, Any]]) -> dict[str, Any]:
        return self._t.request("POST", "/v1/messages/batch", json={"messages": list(messages)})

    def get(self, message_id: str) -> Message:
        data = self._t.request("GET", f"/v1/messages/{message_id}")
        return Message.model_validate(data)

    def cancel(self, message_id: str, *, reason: str | None = None) -> dict[str, Any]:
        return self._t.request("POST", f"/v1/messages/{message_id}/cancel", json={"reason": reason})


class AsyncMessages(_Messages):
    def __init__(self, t: AsyncTransport) -> None:
        self._t = t

    async def send(
        self,
        *,
        channel: Channel,
        to: str,
        from_: str | None = None,
        template_id: str | None = None,
        template_variables: Mapping[str, Any] | None = None,
        body: Mapping[str, Any] | None = None,
        scheduled_for: datetime | str | None = None,
        contact_id: str | None = None,
        metadata: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> Message:
        payload = self._send_payload(
            channel=channel, to=to, from_=from_, template_id=template_id,
            template_variables=template_variables, body=body,
            scheduled_for=scheduled_for, contact_id=contact_id, metadata=metadata,
        )
        data = await self._t.request(
            "POST", "/v1/messages", json=payload, idempotency_key=idempotency_key,
        )
        return Message.model_validate(data)

    async def send_batch(self, messages: list[Mapping[str, Any]]) -> dict[str, Any]:
        return await self._t.request("POST", "/v1/messages/batch", json={"messages": list(messages)})

    async def get(self, message_id: str) -> Message:
        data = await self._t.request("GET", f"/v1/messages/{message_id}")
        return Message.model_validate(data)

    async def cancel(self, message_id: str, *, reason: str | None = None) -> dict[str, Any]:
        return await self._t.request("POST", f"/v1/messages/{message_id}/cancel", json={"reason": reason})


class Contacts:
    def __init__(self, t: SyncTransport) -> None:
        self._t = t

    def upsert(self, **fields: Any) -> Contact:
        data = self._t.request("POST", "/v1/contacts", json={k: v for k, v in fields.items() if v is not None})
        return Contact.model_validate(data)

    def get(self, contact_id: str) -> Contact:
        data = self._t.request("GET", f"/v1/contacts/{contact_id}")
        return Contact.model_validate(data)

    def list(self, *, limit: int | None = None, cursor: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if cursor is not None:
            params["cursor"] = cursor
        return self._t.request("GET", "/v1/contacts", params=params or None)


class AsyncContacts:
    def __init__(self, t: AsyncTransport) -> None:
        self._t = t

    async def upsert(self, **fields: Any) -> Contact:
        data = await self._t.request(
            "POST", "/v1/contacts", json={k: v for k, v in fields.items() if v is not None},
        )
        return Contact.model_validate(data)

    async def get(self, contact_id: str) -> Contact:
        data = await self._t.request("GET", f"/v1/contacts/{contact_id}")
        return Contact.model_validate(data)

    async def list(self, *, limit: int | None = None, cursor: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if cursor is not None:
            params["cursor"] = cursor
        return await self._t.request("GET", "/v1/contacts", params=params or None)


class Agents:
    def __init__(self, t: SyncTransport) -> None:
        self._t = t

    def invoke(
        self,
        *,
        agent_id: str,
        input: Mapping[str, Any],
        conversation_id: str | None = None,
        trigger_source: str = "api",
    ) -> dict[str, Any]:
        return self._t.request(
            "POST",
            "/v1/agents/invoke",
            json={
                "agentId": agent_id,
                "input": dict(input),
                "conversationId": conversation_id,
                "triggerSource": trigger_source,
            },
        )


class AsyncAgents:
    def __init__(self, t: AsyncTransport) -> None:
        self._t = t

    async def invoke(
        self,
        *,
        agent_id: str,
        input: Mapping[str, Any],
        conversation_id: str | None = None,
        trigger_source: str = "api",
    ) -> dict[str, Any]:
        return await self._t.request(
            "POST",
            "/v1/agents/invoke",
            json={
                "agentId": agent_id,
                "input": dict(input),
                "conversationId": conversation_id,
                "triggerSource": trigger_source,
            },
        )

    async def stream_run(self, run_id: str) -> AsyncIterator[dict[str, Any]]:
        """Stream run events via Server-Sent Events. Yields parsed event dicts."""
        import json as _json

        import httpx

        url = f"{self._t._base_url}v1/agents/runs/{run_id}/events"  # noqa: SLF001
        async with httpx.AsyncClient(timeout=None) as cli:
            async with cli.stream(
                "GET",
                url,
                headers={
                    "Authorization": f"Bearer {self._t._api_key}",  # noqa: SLF001
                    "Accept": "text/event-stream",
                },
            ) as resp:
                buf = ""
                async for chunk in resp.aiter_text():
                    buf += chunk
                    while "\n\n" in buf:
                        block, buf = buf.split("\n\n", 1)
                        for line in block.splitlines():
                            if line.startswith("data:"):
                                try:
                                    yield _json.loads(line[5:].strip())
                                except _json.JSONDecodeError:
                                    pass
