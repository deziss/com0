"""Conversational IVR pipeline tests — stub ASR/TTS/agent, no network."""
from __future__ import annotations

from typing import AsyncIterator

import pytest

from app.voice.pipeline import (
    ASR,
    IVRPipeline,
    TTS,
    Transcript,
    TurnRecord,
)


class _StubASR:
    """Yields a fixed sequence of (partial, final, ...) transcripts."""

    def __init__(self, sequence: list[Transcript]) -> None:
        self.sequence = sequence
        self.consumed_frames: list[bytes] = []

    async def transcribe(self, frames):
        # Drain frames in the background so the producer doesn't block,
        # but we don't actually need the bytes for the stub.
        async def drain():
            async for f in frames:
                self.consumed_frames.append(f)
        import asyncio
        drainer = asyncio.create_task(drain())
        try:
            for t in self.sequence:
                yield t
        finally:
            drainer.cancel()
            try:
                await drainer
            except (asyncio.CancelledError, Exception):
                pass


class _StubTTS:
    """Yields one chunk per word so we can prove streaming works."""

    async def synthesize(self, text: str) -> AsyncIterator[bytes]:
        for w in text.split():
            yield w.encode()


async def _frames(count: int = 3) -> AsyncIterator[bytes]:
    for i in range(count):
        yield bytes([i])


# ---------- tests ---------------------------------------------------------


@pytest.mark.asyncio
async def test_single_turn_runs_full_loop():
    asr = _StubASR([Transcript("hello agent", is_final=True)])
    tts = _StubTTS()

    async def agent(text):
        assert text == "hello agent"
        return "hi caller goodbye"  # triggers hangup

    chunks: list[bytes] = []

    async def outbound(c):
        chunks.append(c)

    pipe = IVRPipeline(asr=asr, tts=tts, agent_turn=agent)
    session = await pipe.run(
        call_id="c1", inbound=_frames(), outbound=outbound,
    )
    assert session.ended is True
    assert len(session.turns) == 1
    assert session.turns[0].user_text == "hello agent"
    assert chunks == [b"hi", b"caller", b"goodbye"]


@pytest.mark.asyncio
async def test_partials_do_not_invoke_agent():
    """Only the *final* transcript should call the agent."""
    asr = _StubASR([
        Transcript("hel", is_final=False),
        Transcript("hell", is_final=False),
        Transcript("hello", is_final=True),
        Transcript("done bye now", is_final=True),  # triggers hangup
    ])
    calls = []

    async def agent(text):
        calls.append(text)
        return "ok" if text == "hello" else "bye now"

    pipe = IVRPipeline(asr=asr, tts=_StubTTS(), agent_turn=agent)
    session = await pipe.run(
        call_id="c1", inbound=_frames(),
        outbound=lambda _c: _noop(),
    )
    assert calls == ["hello", "done bye now"]
    assert session.ended is True
    assert len(session.turns) == 2


@pytest.mark.asyncio
async def test_empty_final_transcript_is_skipped():
    asr = _StubASR([
        Transcript("", is_final=True),       # noise
        Transcript("  ", is_final=True),     # whitespace
        Transcript("real question goodbye", is_final=True),
    ])
    calls = []

    async def agent(text):
        calls.append(text)
        return "answer goodbye"

    pipe = IVRPipeline(asr=asr, tts=_StubTTS(), agent_turn=agent)
    await pipe.run(call_id="c1", inbound=_frames(), outbound=lambda _c: _noop())
    assert calls == ["real question goodbye"]


@pytest.mark.asyncio
async def test_on_turn_callback_fires_per_turn():
    asr = _StubASR([
        Transcript("question one", is_final=True),
        Transcript("question two bye now", is_final=True),
    ])

    async def agent(text):
        return "answer" if "one" in text else "answer bye now"

    records: list[TurnRecord] = []
    pipe = IVRPipeline(asr=asr, tts=_StubTTS(), agent_turn=agent)
    await pipe.run(
        call_id="c1", inbound=_frames(),
        outbound=lambda _c: _noop(),
        on_turn=records.append,
    )
    assert len(records) == 2
    # Every turn must have non-negative latencies.
    for r in records:
        assert r.agent_ms >= 0
        assert r.total_ms >= 0


@pytest.mark.asyncio
async def test_hangup_phrase_ends_session():
    asr = _StubASR([
        Transcript("first", is_final=True),
        Transcript("second", is_final=True),  # should never be processed
    ])
    calls = []

    async def agent(text):
        calls.append(text)
        return "okay goodbye"

    pipe = IVRPipeline(asr=asr, tts=_StubTTS(), agent_turn=agent)
    session = await pipe.run(
        call_id="c1", inbound=_frames(), outbound=lambda _c: _noop(),
    )
    assert session.ended is True
    assert calls == ["first"]


@pytest.mark.asyncio
async def test_first_partial_latency_recorded():
    """``asr_partial_ms`` reflects the *first* partial only."""
    asr = _StubASR([
        Transcript("p1", is_final=False),
        Transcript("p1 longer", is_final=False),
        Transcript("p1 longer final goodbye", is_final=True),
    ])

    async def agent(text):
        return "ok goodbye"

    pipe = IVRPipeline(asr=asr, tts=_StubTTS(), agent_turn=agent)
    session = await pipe.run(
        call_id="c1", inbound=_frames(), outbound=lambda _c: _noop(),
    )
    assert session.turns[0].asr_partial_ms >= 0
    # partial latency is < final latency by construction (partial happens first).
    assert session.turns[0].asr_partial_ms <= session.turns[0].asr_final_ms


async def _noop():
    return None
