import hashlib
import hmac
import json

import pytest

from com0.webhooks import WebhookVerificationError, verify_webhook


def _sign(secret: str, body: str, ts: int) -> str:
    sig = hmac.new(secret.encode(), f"{ts}.{body}".encode(), hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


SECRET = "whsec_test"
EVENT = {"id": "evt_1", "topic": "message.delivered", "occurredAt": "2026-05-03T00:00:00Z", "data": {}}
BODY = json.dumps(EVENT)
NOW = 1735689600  # 2025-01-01


def test_accepts_valid_signature():
    sig = _sign(SECRET, BODY, NOW)
    out = verify_webhook(signing_secret=SECRET, signature_header=sig, body=BODY, now=NOW)
    assert out["id"] == "evt_1"


def test_rejects_tampered_body():
    sig = _sign(SECRET, BODY, NOW)
    with pytest.raises(WebhookVerificationError):
        verify_webhook(signing_secret=SECRET, signature_header=sig, body=BODY + " ", now=NOW)


def test_rejects_stale_timestamp():
    sig = _sign(SECRET, BODY, NOW - 600)
    with pytest.raises(WebhookVerificationError, match="tolerance"):
        verify_webhook(signing_secret=SECRET, signature_header=sig, body=BODY, now=NOW)


def test_rejects_wrong_secret():
    sig = _sign("other_secret", BODY, NOW)
    with pytest.raises(WebhookVerificationError, match="mismatch"):
        verify_webhook(signing_secret=SECRET, signature_header=sig, body=BODY, now=NOW)
