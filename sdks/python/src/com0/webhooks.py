"""Webhook signature verification.

Com0 signs every webhook with HMAC-SHA256 over `<unix-ts>.<raw-body>` keyed
by the webhook's signing secret. The signature is sent in `X-Com0-Signature`
formatted as ``t=<ts>,v1=<hex>``. A 5-minute tolerance window prevents replay.

Use raw bytes — re-serialising the parsed JSON breaks the signature.

    from com0.webhooks import verify_webhook, WebhookVerificationError

    @app.post("/webhooks/com0")
    async def hook(request: Request):
        try:
            event = verify_webhook(
                signing_secret=settings.com0_webhook_secret,
                signature_header=request.headers["x-com0-signature"],
                body=await request.body(),
            )
        except WebhookVerificationError:
            return Response(status_code=401)
        # event["topic"], event["data"], etc.
        return Response(status_code=204)
"""
from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any


class WebhookVerificationError(Exception):
    """Raised when a webhook signature is missing, malformed, stale, or wrong."""


def verify_webhook(
    *,
    signing_secret: str,
    signature_header: str,
    body: bytes | str,
    tolerance_seconds: int = 300,
    now: float | None = None,
) -> dict[str, Any]:
    """Verify the signature and return the parsed JSON body."""
    parts: dict[str, str] = {}
    for kv in signature_header.split(","):
        if "=" in kv:
            k, v = kv.split("=", 1)
            parts[k.strip()] = v.strip()
    ts_str = parts.get("t")
    v1 = parts.get("v1")
    if not ts_str or not v1:
        raise WebhookVerificationError("signature header missing t or v1")

    try:
        ts = int(ts_str)
    except ValueError as exc:
        raise WebhookVerificationError("signature timestamp not numeric") from exc

    now_seconds = now if now is not None else time.time()
    if abs(now_seconds - ts) > tolerance_seconds:
        raise WebhookVerificationError("signature timestamp outside tolerance window")

    body_bytes = body.encode() if isinstance(body, str) else body
    signed = f"{ts}.".encode() + body_bytes
    expected = hmac.new(signing_secret.encode(), signed, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, v1):
        raise WebhookVerificationError("signature mismatch")

    try:
        return json.loads(body_bytes)
    except json.JSONDecodeError as exc:
        raise WebhookVerificationError("payload is not valid JSON") from exc
