"""Per-tenant BYOK key resolution.

Customers on Business+ can plug in their own provider keys (OpenAI,
Anthropic, etc.). At runtime we look up the tenant's enabled credential
for the requested provider, decrypt the envelope, and hand the cleartext
to the provider client — never persist it.

When a tenant has no BYOK row we fall back to the platform key configured
in ``Settings``. This keeps the default (SaaS-managed) path zero-config
while letting enterprise tenants pass-through their own infra.

Envelope encryption uses Fernet (AES-128-CBC + HMAC-SHA256). The master
key is a base64-encoded 32-byte secret sourced from ``BYOK_MASTER_KEY``.
In production this lives in AWS KMS / Vault and is rotated on a
schedule; the rotation worker re-wraps every row and bumps
``rotated_at`` (see plan §11 — BYOK envelope-encryption rotation worker).
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import asyncpg
import structlog

from app.core.config import settings

log = structlog.get_logger()


@dataclass
class ProviderCredential:
    """Resolved provider key — either BYOK or platform fallback."""

    api_key: str
    endpoint: str | None
    source: str  # "byok" | "platform"
    credential_id: str | None = None


class ByokError(RuntimeError):
    pass


# ---------------------------------------------------------------------------


def _fernet():
    """Lazy import so the service starts without `cryptography` if BYOK isn't on."""
    if not settings.byok_master_key:
        raise ByokError("BYOK_MASTER_KEY not configured")
    try:
        from cryptography.fernet import Fernet
    except ImportError as e:
        raise ByokError("install `cryptography` to use BYOK") from e
    return Fernet(settings.byok_master_key.encode())


def encrypt_secret(plaintext: str) -> bytes:
    return _fernet().encrypt(plaintext.encode())


def decrypt_secret(ciphertext: bytes) -> str:
    return _fernet().decrypt(bytes(ciphertext)).decode()


def fingerprint(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()[:16]


def last4(secret: str) -> str:
    return secret[-4:].rjust(4, "*")


# ---------------------------------------------------------------------------


async def resolve(
    pool: asyncpg.Pool,
    *,
    tenant_id: str | None,
    provider: str,
) -> ProviderCredential:
    """Look up a tenant's enabled BYOK row for ``provider``; fall back to platform.

    ``tenant_id`` is optional because some background jobs (eg the
    embedding ingest worker) issue LLM calls without a tenant context;
    those paths always use the platform key.
    """
    if tenant_id:
        row = await pool.fetchrow(
            """
            SELECT id, encrypted_secret, endpoint
            FROM   tenant_llm_credentials
            WHERE  tenant_id = $1::uuid
              AND  provider  = $2
              AND  enabled   = TRUE
              AND  deleted_at IS NULL
            LIMIT  1
            """,
            tenant_id, provider,
        )
        if row is not None:
            try:
                key = decrypt_secret(row["encrypted_secret"])
            except Exception as e:  # noqa: BLE001
                # Decryption failure on a BYOK row is a hard error — falling
                # back to the platform key would silently leak a tenant's
                # workload across the wrong account. Force the caller to
                # surface a 5xx so an operator notices.
                log.error("byok decrypt failed", tenant_id=tenant_id, provider=provider)
                raise ByokError(f"could not decrypt {provider} credential") from e
            # Best-effort last-used update — fire-and-forget; do not block the call.
            try:
                await pool.execute(
                    "UPDATE tenant_llm_credentials SET last_used_at = $2 WHERE id = $1",
                    row["id"], datetime.now(timezone.utc),
                )
            except Exception:  # noqa: BLE001
                log.warning("byok last_used update failed", credential_id=str(row["id"]))
            return ProviderCredential(
                api_key=key,
                endpoint=row["endpoint"],
                source="byok",
                credential_id=str(row["id"]),
            )

    platform_key = _platform_key(provider)
    if not platform_key:
        raise ByokError(
            f"no BYOK credential for tenant {tenant_id} and no platform key for {provider}"
        )
    return ProviderCredential(api_key=platform_key, endpoint=None, source="platform")


def _platform_key(provider: str) -> str | None:
    if provider == "anthropic":
        return settings.anthropic_api_key
    if provider == "openai":
        return settings.openai_api_key
    if provider == "google":
        return settings.google_api_key
    if provider == "mistral":
        return settings.mistral_api_key
    if provider == "azure":
        return settings.azure_openai_api_key
    return None


# ---------------------------------------------------------------------------


async def upsert(
    pool: asyncpg.Pool,
    *,
    tenant_id: str,
    provider: str,
    label: str,
    secret: str,
    endpoint: str | None,
    created_by: str | None,
) -> dict[str, Any]:
    """Insert a new BYOK row, disabling any previously-enabled row for the
    same (tenant, provider) so the unique index stays satisfied. Returns
    the persisted row sans secret — callers reveal the cleartext to the
    user exactly once at creation."""
    ciphertext = encrypt_secret(secret)
    fp = fingerprint(secret)
    tail = last4(secret)
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                UPDATE tenant_llm_credentials
                SET    enabled = FALSE
                WHERE  tenant_id = $1::uuid AND provider = $2
                  AND  enabled = TRUE AND deleted_at IS NULL
                """,
                tenant_id, provider,
            )
            row = await conn.fetchrow(
                """
                INSERT INTO tenant_llm_credentials
                    (tenant_id, provider, label, encrypted_secret, key_fingerprint,
                     key_last4, endpoint, created_by)
                VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid)
                RETURNING id, provider, label, key_fingerprint, key_last4,
                          endpoint, enabled, created_at
                """,
                tenant_id, provider, label, ciphertext, fp, tail, endpoint, created_by,
            )
    return dict(row)
