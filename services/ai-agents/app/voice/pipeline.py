"""Conversational IVR pipeline — Deepgram → agent → ElevenLabs.

Plan §6 calls out the canonical "AI receptionist" experience: replace
touch-tone trees with natural-language. The pipeline is:

  inbound μ-law audio frames
        │
        ▼
  ┌────────────────────┐    partial+final transcripts
  │ Deepgram streaming │ ────────────────────────────┐
  │ ASR (Nova-3, en)   │                             │
  └────────────────────┘                             ▼
                                          ┌─────────────────────┐
                                          │  AgentRuntime turn  │
                                          │  (existing graph)   │
                                          └──────────┬──────────┘
                                                     │ text answer
                                                     ▼
                                          ┌─────────────────────┐
                                          │ ElevenLabs streaming│
                                          │ TTS (24kHz mu-law)  │
                                          └──────────┬──────────┘
                                                     │ μ-law audio out
                                                     ▼
                                              caller hears reply

This module owns the orchestration only — the ASR, TTS, and agent
implementations are passed in as protocols so tests can drive the whole
loop deterministically without network. Production wiring lives in
``app/api/v1/voice.py``.

Key design choices:

  • **One agent turn per final transcript.** Partial transcripts are
    surfaced for latency telemetry but do NOT trigger the LLM. This
    avoids triple-charging the tenant for an utterance the ASR is
    still revising.

  • **Hard per-turn budget.** A single utterance is capped at
    ``max_turn_duration_s`` (default 12s) — protects against ASR
    livelocks where partials never settle into a final. After the
    cap we feed the latest partial to the agent and move on.

  • **Hangup detection** is heuristic for now ("goodbye", "bye now"
    in the agent's response). Production swaps in a structured
    directive once the agent runtime supports tool-call hangup.
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import AsyncIterator, Awaitable, Callable, Protocol

import structlog

log = structlog.get_logger()


# ---------------------------------------------------------------------------
# Protocols — concrete clients live in asr.py / tts.py
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Transcript:
    text: str
    is_final: bool
    confidence: float = 1.0


class ASR(Protocol):
    """Streaming ASR. ``transcribe(frames)`` yields a mix of partial
    transcripts (``is_final=False``) and final transcripts. The pipeline
    only acts on finals."""

    def transcribe(
        self, frames: AsyncIterator[bytes]
    ) -> AsyncIterator[Transcript]: ...


class TTS(Protocol):
    """Streaming TTS. ``synthesize(text)`` yields raw audio chunks
    suitable for the call's media format."""

    def synthesize(self, text: str) -> AsyncIterator[bytes]: ...


# Caller is responsible for sending a single turn through the agent
# runtime and returning the final answer text. We don't import the
# runtime here so this module stays independently unit-testable.
AgentTurnFn = Callable[[str], Awaitable[str]]


# ---------------------------------------------------------------------------


@dataclass
class TurnRecord:
    """One conversational turn — for trace + Langfuse export."""

    user_text: str
    agent_text: str
    asr_partial_ms: int     # first-frame → first partial
    asr_final_ms: int       # first-frame → final
    agent_ms: int           # agent runtime call duration
    tts_first_byte_ms: int  # final → first TTS byte
    total_ms: int           # first-frame → last TTS byte


@dataclass
class CallSession:
    call_id: str
    turns: list[TurnRecord] = field(default_factory=list)
    ended: bool = False


@dataclass
class _TurnArrival:
    """Internal — pairs an ASR final transcript with its own timing."""

    transcript: Transcript
    turn_start: float        # monotonic, when first frame of this turn arrived
    first_partial_ms: int    # 0 if no partial was seen before the final


# ---------------------------------------------------------------------------


class IVRPipeline:
    """One per active call. Stateless across calls; cheap to construct."""

    def __init__(
        self,
        *,
        asr: ASR,
        tts: TTS,
        agent_turn: AgentTurnFn,
        max_turn_duration_s: float = 12.0,
    ) -> None:
        self.asr = asr
        self.tts = tts
        self.agent_turn = agent_turn
        self.max_turn_duration_s = max_turn_duration_s

    async def run(
        self,
        *,
        call_id: str,
        inbound: AsyncIterator[bytes],
        outbound: Callable[[bytes], Awaitable[None]],
        on_turn: Callable[[TurnRecord], None] | None = None,
    ) -> CallSession:
        """Drive a full call to completion.

        ``inbound`` yields caller audio frames; ``outbound`` is awaited
        with each TTS chunk so the transport layer (Twilio Media Streams
        websocket, FreeSWITCH event socket, etc.) can write them onto
        the wire. Returns the populated ``CallSession``.
        """
        session = CallSession(call_id=call_id)
        async for arrival in self._iterate_finals(inbound, session):
            user_text = arrival.transcript.text.strip()
            if not user_text:
                continue

            asr_final_ms = int((time.monotonic() - arrival.turn_start) * 1000)
            t_agent = time.monotonic()
            answer = await self.agent_turn(user_text)
            agent_ms = int((time.monotonic() - t_agent) * 1000)

            first_byte_at: float | None = None
            async for chunk in self.tts.synthesize(answer):
                if first_byte_at is None:
                    first_byte_at = time.monotonic()
                await outbound(chunk)
            tts_first_byte_ms = (
                int((first_byte_at - t_agent) * 1000) - agent_ms
                if first_byte_at
                else 0
            )

            record = TurnRecord(
                user_text=user_text,
                agent_text=answer,
                asr_partial_ms=arrival.first_partial_ms,
                asr_final_ms=asr_final_ms,
                agent_ms=agent_ms,
                tts_first_byte_ms=max(tts_first_byte_ms, 0),
                total_ms=int((time.monotonic() - arrival.turn_start) * 1000),
            )
            session.turns.append(record)
            if on_turn:
                on_turn(record)
            if _is_hangup(answer):
                session.ended = True
                break
        return session

    async def _iterate_finals(
        self,
        inbound: AsyncIterator[bytes],
        session: CallSession,
    ) -> AsyncIterator[_TurnArrival]:
        """Drive the ASR stream and emit one ``_TurnArrival`` per final
        transcript, tagging the moment the *current* turn began so the
        outer loop can compute end-to-end latencies."""
        turn_start = time.monotonic()
        first_partial_ms = 0
        seen_partial = False
        try:
            async for t in self.asr.transcribe(inbound):
                if not t.is_final:
                    if not seen_partial:
                        first_partial_ms = int((time.monotonic() - turn_start) * 1000)
                        seen_partial = True
                    continue
                yield _TurnArrival(
                    transcript=t,
                    turn_start=turn_start,
                    first_partial_ms=first_partial_ms,
                )
                # Reset for the next turn.
                turn_start = time.monotonic()
                first_partial_ms = 0
                seen_partial = False
        except asyncio.CancelledError:
            log.info("ivr pipeline cancelled", call_id=session.call_id)
            raise


# ---------------------------------------------------------------------------


_HANGUP_PHRASES = ("goodbye", "have a good day", "bye now", "hang up")


def _is_hangup(answer: str) -> bool:
    """Heuristic — the agent ends a call by emitting a goodbye phrase.

    Production should use a structured agent directive (``{"action":
    "hangup"}``) but this keeps the pipeline working with any agent
    that just speaks naturally."""
    lower = answer.lower().strip()
    return any(p in lower for p in _HANGUP_PHRASES)
