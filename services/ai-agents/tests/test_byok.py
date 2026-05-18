"""Resolver tests for the BYOK module — pure-Python, no DB."""
from __future__ import annotations

import base64
import os
from unittest.mock import AsyncMock

import pytest

from app.core.config import settings


# Provision a deterministic master key for the test process before importing
# the byok module (which reads ``settings.byok_master_key`` lazily anyway).
_TEST_KEY = base64.urlsafe_b64encode(b"\x01" * 32).decode()
settings.byok_master_key = _TEST_KEY
os.environ.setdefault("BYOK_MASTER_KEY", _TEST_KEY)

from app.gateway import byok  # noqa: E402


def test_encrypt_roundtrip():
    cipher = byok.encrypt_secret("sk-abc")
    assert byok.decrypt_secret(cipher) == "sk-abc"


def test_fingerprint_is_stable_hex16():
    fp = byok.fingerprint("sk-secret")
    assert len(fp) == 16
    assert all(c in "0123456789abcdef" for c in fp)
    assert byok.fingerprint("sk-secret") == fp


def test_last4_pads_short_secrets():
    assert byok.last4("abcd") == "abcd"
    assert byok.last4("xyz") == "*xyz"


class _FakePool:
    def __init__(self, row):
        self._row = row
        self.execute = AsyncMock()

    async def fetchrow(self, *_args, **_kwargs):
        return self._row


@pytest.mark.asyncio
async def test_resolve_uses_byok_when_row_present():
    cipher = byok.encrypt_secret("sk-tenant-key")
    pool = _FakePool({"id": "11111111-1111-1111-1111-111111111111",
                      "encrypted_secret": cipher, "endpoint": None})
    cred = await byok.resolve(pool, tenant_id="t1", provider="anthropic")
    assert cred.source == "byok"
    assert cred.api_key == "sk-tenant-key"
    assert cred.credential_id == "11111111-1111-1111-1111-111111111111"


@pytest.mark.asyncio
async def test_resolve_falls_back_to_platform_when_no_row(monkeypatch):
    monkeypatch.setattr(settings, "anthropic_api_key", "platform-key")
    pool = _FakePool(None)
    cred = await byok.resolve(pool, tenant_id="t1", provider="anthropic")
    assert cred.source == "platform"
    assert cred.api_key == "platform-key"
    assert cred.credential_id is None


@pytest.mark.asyncio
async def test_resolve_falls_back_when_tenant_unknown(monkeypatch):
    monkeypatch.setattr(settings, "openai_api_key", "openai-platform")
    cred = await byok.resolve(pool=None, tenant_id=None, provider="openai")
    assert cred.source == "platform"
    assert cred.api_key == "openai-platform"


@pytest.mark.asyncio
async def test_resolve_raises_when_no_byok_and_no_platform(monkeypatch):
    monkeypatch.setattr(settings, "mistral_api_key", None)
    with pytest.raises(byok.ByokError):
        await byok.resolve(pool=None, tenant_id=None, provider="mistral")


@pytest.mark.asyncio
async def test_resolve_raises_on_decrypt_failure_does_not_fallback():
    """Critical: a tenant-row that can't be decrypted MUST not silently
    fall back to the platform key — that would leak workload."""
    pool = _FakePool({"id": "1", "encrypted_secret": b"garbage-not-fernet", "endpoint": None})
    with pytest.raises(byok.ByokError):
        await byok.resolve(pool, tenant_id="t1", provider="anthropic")
