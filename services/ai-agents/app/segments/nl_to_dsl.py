"""Natural-language → segment filter DSL translator.

The control plane (services/control-plane/src/segments/segments.service.ts)
POSTs ``{phrase, dslVersion}`` here and expects ``{dsl: <Clause>}`` back.
The DSL shape is fixed (and small on purpose) so we can validate every
field rather than trust LLM output — see the TypeScript ``Clause`` union
for the canonical surface.

Translation strategy, in order:

  1. **Heuristic pass** — matches a few canonical phrasings deterministically
     so the common cases never need an LLM call (and tests are reliable).
  2. **LLM pass** — when the heuristic returns nothing, ask the model for a
     structured DSL via JSON-mode, then validate the result against the
     schema. Any output that doesn't validate is rejected; the control
     plane then falls back to its own heuristic. We deliberately do NOT
     let the model emit raw SQL.

This module is import-safe even when no LLM creds are configured — the
LLM call is lazy.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

import structlog

log = structlog.get_logger()


# ---------------------------------------------------------------------------
# Schema validation (mirrors the TS Clause union)
# ---------------------------------------------------------------------------


_CHANNELS = {"EMAIL", "SMS", "WHATSAPP", "PUSH", "VOICE", "RCS"}
_ACTIVITY_KINDS = {"DELIVERED", "OPENED", "CLICKED", "FAILED", "BOUNCED", "COMPLAINED"}
_NEGATE_KINDS = {"DELIVERED", "OPENED", "CLICKED"}
_ATTR_OPS = {"eq", "neq", "in", "gt", "lt", "gte", "lte", "contains"}
_ATTR_ALLOW = {
    "tier", "plan", "country", "locale", "firstName", "lastName",
    "email", "phoneE164", "lifecycleStage", "source",
}
_MAX_DEPTH = 6


class InvalidClause(ValueError):
    pass


def validate(clause: Any, depth: int = 0) -> None:
    """Recursive shape check. Raises ``InvalidClause`` on the first violation."""
    if depth > _MAX_DEPTH:
        raise InvalidClause(f"clause depth {depth} exceeds {_MAX_DEPTH}")
    if not isinstance(clause, dict) or len(clause) != 1:
        raise InvalidClause("clause must be an object with exactly one key")
    (kind, payload), = clause.items()

    if kind == "all" or kind == "any":
        if not isinstance(payload, list) or not payload:
            raise InvalidClause(f"{kind} must be a non-empty list")
        for c in payload:
            validate(c, depth + 1)
        return
    if kind == "not":
        validate(payload, depth + 1)
        return
    if kind == "attribute":
        name = payload.get("name")
        op = payload.get("op")
        if name not in _ATTR_ALLOW:
            raise InvalidClause(f"attribute.name not in allowlist: {name!r}")
        if op not in _ATTR_OPS:
            raise InvalidClause(f"attribute.op not allowed: {op!r}")
        if "value" not in payload:
            raise InvalidClause("attribute.value missing")
        if op == "in" and not isinstance(payload["value"], list):
            raise InvalidClause("attribute.value for op=in must be a list")
        return
    if kind == "consent":
        if payload.get("channel") not in _CHANNELS:
            raise InvalidClause(f"consent.channel invalid: {payload.get('channel')!r}")
        if not isinstance(payload.get("granted"), bool):
            raise InvalidClause("consent.granted must be boolean")
        return
    if kind == "activity" or kind == "activity_negate":
        allowed = _ACTIVITY_KINDS if kind == "activity" else _NEGATE_KINDS
        if payload.get("kind") not in allowed:
            raise InvalidClause(f"{kind}.kind invalid: {payload.get('kind')!r}")
        if "channel" in payload and payload["channel"] not in _CHANNELS:
            raise InvalidClause(f"{kind}.channel invalid: {payload['channel']!r}")
        within = payload.get("within") or {}
        days = within.get("days")
        if not isinstance(days, int) or not 0 < days <= 365:
            raise InvalidClause(f"{kind}.within.days must be 1..365, got {days!r}")
        return

    raise InvalidClause(f"unknown clause kind: {kind!r}")


# ---------------------------------------------------------------------------
# Heuristic translator
# ---------------------------------------------------------------------------


@dataclass
class _Match:
    clause: dict[str, Any]


_RE_LAST_N_DAYS = re.compile(r"last\s+(\d+)\s+days?", re.IGNORECASE)
_RE_PREFERS = re.compile(
    r"prefers?\s+(email|sms|whatsapp|push|voice|rcs)", re.IGNORECASE,
)
_RE_OPENED = re.compile(r"\bopened\b", re.IGNORECASE)
_RE_CLICKED = re.compile(r"\bclicked\b", re.IGNORECASE)
_RE_DELIVERED = re.compile(r"\b(delivered|received)\b", re.IGNORECASE)
_RE_DID_NOT = re.compile(r"\b(did(n'?t| not)|never|haven'?t)\b", re.IGNORECASE)
_RE_COUNTRY = re.compile(r"\b(?:in|from)\s+([A-Z]{2})\b")
_RE_TIER = re.compile(r"\btier\s+(?:is\s+|=\s*)?[\"']?([A-Za-z]+)[\"']?", re.IGNORECASE)


def heuristic_translate(phrase: str) -> dict[str, Any] | None:
    """Return a DSL clause for a handful of canonical patterns, or None.

    Designed to handle the *most common* segmentation phrasings without
    hitting the LLM. Tests assert each branch; the LLM path covers
    anything novel.
    """
    p = (phrase or "").strip()
    if not p:
        return None

    parts: list[dict[str, Any]] = []
    negate = bool(_RE_DID_NOT.search(p))

    # Activity ("opened in the last 30 days")
    days_m = _RE_LAST_N_DAYS.search(p)
    days = int(days_m.group(1)) if days_m else None
    activity_kind: str | None = None
    if _RE_OPENED.search(p):
        activity_kind = "OPENED"
    elif _RE_CLICKED.search(p):
        activity_kind = "CLICKED"
    elif _RE_DELIVERED.search(p):
        activity_kind = "DELIVERED"

    if activity_kind and days is not None:
        clause = {
            "kind": activity_kind,
            "within": {"days": days},
        }
        parts.append({"activity_negate" if negate else "activity": clause})

    # Channel preference ("prefers SMS")
    pref_m = _RE_PREFERS.search(p)
    if pref_m:
        parts.append(
            {"consent": {"channel": pref_m.group(1).upper(), "granted": True}}
        )

    # Country code ("in IN", "from US")
    ctry_m = _RE_COUNTRY.search(p)
    if ctry_m:
        parts.append(
            {"attribute": {"name": "country", "op": "eq", "value": ctry_m.group(1)}}
        )

    # Tier
    tier_m = _RE_TIER.search(p)
    if tier_m:
        parts.append(
            {"attribute": {"name": "tier", "op": "eq", "value": tier_m.group(1).upper()}}
        )

    if not parts:
        return None
    if len(parts) == 1:
        return parts[0]
    return {"all": parts}


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


async def translate(
    phrase: str,
    *,
    llm_complete: Any = None,
) -> dict[str, Any]:
    """Translate ``phrase`` to a DSL clause.

    ``llm_complete`` is an optional async callable ``str -> str`` used
    for the LLM fallback. Keeping the dependency injected lets tests
    drive the whole pipeline without a real model. Returns a validated
    clause; raises ``InvalidClause`` if neither path produces one.
    """
    if not phrase or not phrase.strip():
        raise InvalidClause("phrase is empty")

    heuristic = heuristic_translate(phrase)
    if heuristic is not None:
        validate(heuristic)
        return heuristic

    if llm_complete is None:
        raise InvalidClause(
            "no heuristic match and no llm_complete provided"
        )

    prompt = (
        "You translate a natural-language audience description into a strict JSON "
        "filter DSL. Only output JSON, no prose.\n\n"
        "Allowed clause shapes:\n"
        "  {\"all\": [<clauses>]}\n"
        "  {\"any\": [<clauses>]}\n"
        "  {\"not\": <clause>}\n"
        f"  {{\"attribute\": {{\"name\": one of {sorted(_ATTR_ALLOW)}, "
        f"\"op\": one of {sorted(_ATTR_OPS)}, \"value\": <value>}}}}\n"
        f"  {{\"consent\": {{\"channel\": one of {sorted(_CHANNELS)}, \"granted\": <bool>}}}}\n"
        f"  {{\"activity\": {{\"kind\": one of {sorted(_ACTIVITY_KINDS)}, "
        f"\"channel\": optional, \"within\": {{\"days\": 1..365}}}}}}\n"
        f"  {{\"activity_negate\": same shape, kind in {sorted(_NEGATE_KINDS)}}}\n\n"
        f"Phrase: {phrase}\n\n"
        "Output JSON only."
    )
    raw = await llm_complete(prompt)
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as e:
        log.warning("nl→dsl: model returned non-JSON", err=str(e), preview=raw[:120])
        raise InvalidClause("model output was not JSON") from e
    validate(parsed)
    return parsed
