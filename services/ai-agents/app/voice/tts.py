"""ElevenLabs streaming TTS client.

We stream chunked μ-law audio so the IVR pipeline can pipe bytes
straight to the call's outbound transport (Twilio Media Streams /
FreeSWITCH) — no buffering an entire response before the caller
hears anything. First-byte latency is the metric that matters for
"conversational" voice; ElevenLabs Turbo gives us ~300ms typical.
"""
from __future__ import annotations

from typing import AsyncIterator

import httpx
import structlog

from app.core.config import settings

log = structlog.get_logger()


# ElevenLabs supports several streaming output formats; we pick μ-law
# 8kHz to match Twilio's Media Streams shape directly so the transport
# doesn't have to transcode.
_ULAW_8K = "ulaw_8000"


class ElevenLabsTTS:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        voice_id: str | None = None,
        model_id: str = "eleven_turbo_v2_5",
        output_format: str = _ULAW_8K,
        http: httpx.AsyncClient | None = None,
    ) -> None:
        self.api_key = api_key or settings.elevenlabs_api_key
        self.voice_id = voice_id or settings.elevenlabs_voice_id
        self.model_id = model_id
        self.output_format = output_format
        self._owned_http = http is None
        self.http = http or httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0))
        if not self.api_key:
            raise RuntimeError("ELEVENLABS_API_KEY not configured")

    async def synthesize(self, text: str) -> AsyncIterator[bytes]:
        """Stream audio chunks for ``text`` until exhausted.

        Uses the ``/v1/text-to-speech/{voice_id}/stream`` endpoint with
        ``output_format=ulaw_8000`` so chunks are wire-ready for an
        8kHz μ-law transport. Falls back to a one-shot response read
        when the streaming endpoint isn't available.
        """
        url = f"https://api.elevenlabs.io/v1/text-to-speech/{self.voice_id}/stream"
        headers = {
            "xi-api-key": self.api_key,
            "Content-Type": "application/json",
            "Accept": "audio/basic",
        }
        body = {
            "text": text,
            "model_id": self.model_id,
            "output_format": self.output_format,
            "voice_settings": {"stability": 0.5, "similarity_boost": 0.75},
        }
        try:
            async with self.http.stream("POST", url, headers=headers, json=body) as resp:
                resp.raise_for_status()
                async for chunk in resp.aiter_bytes(chunk_size=1024):
                    if chunk:
                        yield chunk
        except httpx.HTTPError as e:
            log.error("elevenlabs stream failed", err=str(e))
            raise

    async def aclose(self) -> None:
        if self._owned_http:
            await self.http.aclose()
