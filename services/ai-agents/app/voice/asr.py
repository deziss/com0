"""Deepgram streaming ASR client.

Deepgram exposes a duplex websocket: we send μ-law-encoded audio frames
and receive JSON messages with partial + final transcripts. This
wrapper exists to give the ``IVRPipeline`` the simple ``ASR`` protocol
shape (frames in → ``Transcript`` stream out) and keep the network
plumbing out of the orchestrator.

We deliberately wrap the SDK rather than calling Deepgram directly so
tests can swap in an in-memory stub.
"""
from __future__ import annotations

from typing import AsyncIterator

import structlog

from app.core.config import settings
from app.voice.pipeline import Transcript

log = structlog.get_logger()


class DeepgramASR:
    """Live streaming ASR backed by Deepgram Nova-3.

    The implementation here is intentionally a thin shim — real
    websocket plumbing lives in the ``deepgram-sdk`` package and is
    imported lazily so the service can start without it.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        model: str = "nova-3",
        encoding: str = "mulaw",
        sample_rate: int = 8000,
        language: str = "en-US",
    ) -> None:
        self.api_key = api_key or settings.deepgram_api_key
        self.model = model
        self.encoding = encoding
        self.sample_rate = sample_rate
        self.language = language
        if not self.api_key:
            raise RuntimeError("DEEPGRAM_API_KEY not configured")

    async def transcribe(
        self, frames: AsyncIterator[bytes]
    ) -> AsyncIterator[Transcript]:
        """Async generator yielding ``Transcript`` (partial + final).

        Lazy-imports the deepgram SDK so the rest of the AI plane works
        without it installed.
        """
        try:
            from deepgram import (  # type: ignore[import-not-found]
                DeepgramClient,
                LiveOptions,
                LiveTranscriptionEvents,
            )
        except ImportError as e:
            raise RuntimeError(
                "deepgram-sdk not installed — `pip install deepgram-sdk` to enable"
            ) from e

        client = DeepgramClient(self.api_key)
        conn = client.listen.asyncwebsocket.v("1")  # type: ignore[attr-defined]

        import asyncio
        queue: asyncio.Queue[Transcript | None] = asyncio.Queue()

        async def on_transcript(_self, result, **_kwargs):  # noqa: ANN001
            try:
                alt = result.channel.alternatives[0]
                text = alt.transcript or ""
                if not text:
                    return
                await queue.put(
                    Transcript(
                        text=text,
                        is_final=bool(getattr(result, "is_final", False)),
                        confidence=float(getattr(alt, "confidence", 0.0) or 0.0),
                    )
                )
            except Exception:  # noqa: BLE001
                log.exception("deepgram transcript parse failed")

        async def on_close(_self, **_kwargs):  # noqa: ANN001
            await queue.put(None)

        conn.on(LiveTranscriptionEvents.Transcript, on_transcript)
        conn.on(LiveTranscriptionEvents.Close, on_close)

        opts = LiveOptions(
            model=self.model, language=self.language,
            encoding=self.encoding, sample_rate=self.sample_rate,
            interim_results=True, smart_format=True, punctuate=True,
        )
        if not await conn.start(opts):
            raise RuntimeError("failed to start deepgram websocket")

        async def pump_frames() -> None:
            async for frame in frames:
                await conn.send(frame)
            await conn.finish()

        pumper = asyncio.create_task(pump_frames())
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield item
        finally:
            pumper.cancel()
            try:
                await pumper
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
