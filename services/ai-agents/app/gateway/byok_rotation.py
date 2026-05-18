"""BYOK envelope-encryption key rotation worker.

Plan §11 calls for periodic re-wrap of every ``tenant_llm_credentials``
row under a freshly-derived Fernet key. The master key is rotated
(out-of-band, via AWS KMS / Vault), and the worker re-encrypts the
existing ciphertext blobs so a future read decrypts under the new key.

Operationally:

  1. Operator publishes a new master key by setting
     ``BYOK_NEXT_MASTER_KEY`` in the environment (and bumping
     ``BYOK_MASTER_KEY_VERSION``).
  2. This worker scans rows whose ``key_version`` < the current target,
     decrypts under the *previous* key, re-encrypts under the new one,
     and writes back atomically.
  3. Once every row is at the new version, the operator promotes
     ``BYOK_NEXT_MASTER_KEY`` → ``BYOK_MASTER_KEY`` and removes the
     previous one — at which point decrypt of a stale row would fail
     loudly (the desired property: no silent under-old-key access).

The worker is idempotent and resumable: it commits per-row, advances
``rotated_at`` to ``now()``, and bails out cleanly on cancellation.
"""
from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass

import asyncpg
import structlog
from cryptography.fernet import Fernet, InvalidToken

from app.core.config import settings

log = structlog.get_logger()


@dataclass
class RotationResult:
    scanned: int = 0
    rotated: int = 0
    skipped: int = 0
    failed: int = 0
    duration_ms: int = 0


class ByokRotator:
    """One-shot rotator. Construct, call ``run``, read the result."""

    def __init__(
        self,
        *,
        pool: asyncpg.Pool,
        old_key: str | None = None,
        new_key: str | None = None,
        batch_size: int = 100,
    ) -> None:
        old = old_key or settings.byok_master_key
        new = new_key or os.environ.get("BYOK_NEXT_MASTER_KEY")
        if not old or not new:
            raise RuntimeError(
                "rotation requires BYOK_MASTER_KEY (old) and BYOK_NEXT_MASTER_KEY (new)"
            )
        if old == new:
            raise RuntimeError("old and new keys are identical — nothing to do")
        self._old = Fernet(old.encode())
        self._new = Fernet(new.encode())
        self.pool = pool
        self.batch_size = batch_size

    async def run(self) -> RotationResult:
        """Iterate all rows that haven't yet been re-wrapped and rotate them.

        We page by ``id`` rather than by ``OFFSET`` so a row added mid-
        rotation is picked up on the next pass without skipping.
        """
        out = RotationResult()
        start = time.monotonic()
        last_id: str | None = None
        while True:
            batch = await self._fetch_batch(last_id)
            if not batch:
                break
            out.scanned += len(batch)
            for row in batch:
                try:
                    rotated = await self._rotate_one(row)
                    if rotated:
                        out.rotated += 1
                    else:
                        out.skipped += 1
                except Exception:  # noqa: BLE001
                    log.exception("byok rotation failed", credential_id=str(row["id"]))
                    out.failed += 1
            last_id = str(batch[-1]["id"])
        out.duration_ms = int((time.monotonic() - start) * 1000)
        log.info(
            "byok rotation complete",
            scanned=out.scanned, rotated=out.rotated, skipped=out.skipped,
            failed=out.failed, duration_ms=out.duration_ms,
        )
        return out

    async def _fetch_batch(self, last_id: str | None):
        return await self.pool.fetch(
            """
            SELECT id, encrypted_secret, rotated_at
            FROM   tenant_llm_credentials
            WHERE  deleted_at IS NULL
              AND  ($1::uuid IS NULL OR id > $1::uuid)
            ORDER  BY id ASC
            LIMIT  $2
            """,
            last_id, self.batch_size,
        )

    async def _rotate_one(self, row) -> bool:
        """Decrypt under old, encrypt under new, write back atomically.

        Returns False when the row is already encrypted under the new
        key (test-decrypt under new succeeds) — useful when the rotator
        is re-run after a partial failure."""
        cipher = bytes(row["encrypted_secret"])
        try:
            self._new.decrypt(cipher)
            return False  # already rotated
        except InvalidToken:
            pass
        try:
            plaintext = self._old.decrypt(cipher)
        except InvalidToken as e:
            # Hard failure: row is wrapped under neither old nor new.
            # Surface it so an operator can investigate manually.
            raise RuntimeError(
                f"credential {row['id']} not decryptable under old or new master key"
            ) from e
        rewrapped = self._new.encrypt(plaintext)
        await self.pool.execute(
            """
            UPDATE tenant_llm_credentials
            SET    encrypted_secret = $2,
                   rotated_at = now()
            WHERE  id = $1
            """,
            row["id"], rewrapped,
        )
        return True


# ---------------------------------------------------------------------------
# CLI entrypoint — invoked by the rotation cron job.
#   python -m app.gateway.byok_rotation
# ---------------------------------------------------------------------------


async def _main() -> int:
    import asyncpg as _ap
    pool = await _ap.create_pool(settings.database_url, min_size=2, max_size=4)
    try:
        rotator = ByokRotator(pool=pool)
        result = await rotator.run()
        print(
            f"byok rotation: scanned={result.scanned} rotated={result.rotated} "
            f"skipped={result.skipped} failed={result.failed} "
            f"duration_ms={result.duration_ms}"
        )
        return 1 if result.failed else 0
    finally:
        await pool.close()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_main()))
