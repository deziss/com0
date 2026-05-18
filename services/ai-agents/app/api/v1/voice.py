"""WebSocket transport for the conversational IVR pipeline.

This is the bridge between the Go voice dispatcher (which terminates
the actual PSTN call via Twilio / Telnyx / etc.) and the Python
``IVRPipeline``. The Go side opens a websocket here, streams μ-law
audio frames in, and writes TTS audio frames back to the call leg.

Wire format mirrors Twilio Media Streams' JSON envelopes so the Go
adapter can act as a transparent proxy:

  Inbound:
    {"event": "start",  "streamSid": "...", "callSid": "..."}
    {"event": "media",  "media": {"payload": "<base64 μ-law>"}}
    {"event": "stop"}

  Outbound:
    {"event": "media",  "media": {"payload": "<base64 μ-law>"}}
    {"event": "mark",   "mark": {"name": "turn_end"}}

We stay agnostic of the agent the call is routed to — the dispatcher
includes ``?agent_id=<uuid>`` as a query param and we look up the
runtime on connect. For unit-friendliness the agent invoker is
injected via ``set_agent_factory``.
"""
from __future__ import annotations

import asyncio
import base64
import json
from typing import AsyncIterator, Awaitable, Callable

import structlog
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.voice.pipeline import IVRPipeline, TurnRecord

log = structlog.get_logger()

router = APIRouter()


AgentFactory = Callable[[str], Callable[[str], Awaitable[str]]]


# Injected at startup by ``main.py`` so tests can swap in a stub.
_agent_factory: AgentFactory | None = None


def set_agent_factory(factory: AgentFactory) -> None:
    global _agent_factory
    _agent_factory = factory


@router.websocket("/stream")
async def stream(ws: WebSocket) -> None:
    await ws.accept()

    call_id = ws.query_params.get("call_id", "unknown")
    agent_id = ws.query_params.get("agent_id")
    if not agent_id or _agent_factory is None:
        await ws.close(code=4400, reason="agent_id missing or factory unset")
        return

    agent_turn = _agent_factory(agent_id)

    # Lazy import to keep the API surface importable without provider creds.
    from app.voice.asr import DeepgramASR
    from app.voice.tts import ElevenLabsTTS

    pipeline = IVRPipeline(
        asr=DeepgramASR(),
        tts=ElevenLabsTTS(),
        agent_turn=agent_turn,
    )

    async def inbound() -> AsyncIterator[bytes]:
        while True:
            try:
                raw = await ws.receive_text()
            except WebSocketDisconnect:
                return
            try:
                evt = json.loads(raw)
            except json.JSONDecodeError:
                continue
            kind = evt.get("event")
            if kind == "media":
                yield base64.b64decode(evt["media"]["payload"])
            elif kind == "stop":
                return

    async def outbound(chunk: bytes) -> None:
        await ws.send_text(
            json.dumps(
                {"event": "media", "media": {"payload": base64.b64encode(chunk).decode()}}
            )
        )

    def on_turn(rec: TurnRecord) -> None:
        log.info(
            "ivr turn",
            call_id=call_id,
            asr_final_ms=rec.asr_final_ms,
            agent_ms=rec.agent_ms,
            tts_first_byte_ms=rec.tts_first_byte_ms,
            total_ms=rec.total_ms,
        )

    try:
        await pipeline.run(
            call_id=call_id, inbound=inbound(), outbound=outbound, on_turn=on_turn,
        )
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001
        log.exception("ivr pipeline failed", call_id=call_id)
    finally:
        try:
            await ws.close()
        except Exception:  # noqa: BLE001
            pass
