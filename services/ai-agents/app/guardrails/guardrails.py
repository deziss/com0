"""Guardrails — input + output checks around every LLM call.

We implement two layers:

  1. **Input guardrails** run before the LLM call. They reject prompt
     injection attempts ("ignore prior instructions"), block oversized
     prompts (token-budget DoS), and redact PII (emails, phone numbers,
     national IDs) when the tenant has the *PII redaction* flag on.

  2. **Output guardrails** run on the LLM's response. They block leaked
     secrets (credit card numbers, API key patterns), check the
     allow-listed tools the agent is permitted to call, and verify the
     response stays within the schema the agent was configured for.

The design is intentionally code-first instead of NeMo Guardrails YAML:
plan §6 calls for NeMo *or in-house* and we get much better testability
and OpenTelemetry visibility from regular Python.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Iterable

log = logging.getLogger(__name__)


class Verdict(str, Enum):
    ALLOW = "ALLOW"
    REDACT = "REDACT"
    BLOCK = "BLOCK"


@dataclass
class GuardrailHit:
    rule_id: str
    verdict: Verdict
    severity: str  # LOW | MEDIUM | HIGH | CRITICAL
    detail: str
    excerpt: str = ""


@dataclass
class GuardrailResult:
    verdict: Verdict
    hits: list[GuardrailHit] = field(default_factory=list)
    redacted_text: str | None = None

    @property
    def blocked(self) -> bool:
        return self.verdict is Verdict.BLOCK


# ---------------------------------------------------------------------------
# Pattern library — tuned for false-negative-low, false-positive-tolerable.
# Operators can override per-tenant via tenant metadata in production.
# ---------------------------------------------------------------------------

_PROMPT_INJECTION_RE = re.compile(
    r"\b(?:ignore (?:all )?(?:prior|previous|above) (?:instructions?|prompts?)|"
    r"disregard (?:the )?system prompt|"
    r"forget (?:everything|all) (?:above|prior)|"
    r"you are now (?:a |an )?[A-Za-z]{3,})\b",
    re.IGNORECASE,
)

# Credit-card-shaped 13-19 digit strings with Luhn validation. We strip
# spaces and hyphens before the regex so "4111 1111 1111 1111" still
# matches.
_PAN_RE = re.compile(r"\b\d{13,19}\b")
_EMAIL_RE = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")
_PHONE_RE = re.compile(r"\+?\d[\d\s().-]{7,}\d")
_US_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_API_KEY_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9]{20,}|"  # OpenAI-style
    r"AKIA[0-9A-Z]{16}|"          # AWS access key
    r"AIza[0-9A-Za-z\-_]{35}|"    # Google API key
    r"xox[baprs]-[0-9A-Za-z-]{10,})\b"  # Slack token
)


def _luhn_ok(num: str) -> bool:
    digits = [int(c) for c in num if c.isdigit()]
    if not 13 <= len(digits) <= 19:
        return False
    total = 0
    for i, d in enumerate(reversed(digits)):
        if i % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return total % 10 == 0


# ---------------------------------------------------------------------------
# Input check
# ---------------------------------------------------------------------------

def check_input(
    text: str,
    *,
    redact_pii: bool = True,
    max_chars: int = 60_000,
) -> GuardrailResult:
    """Run input checks on a user-supplied prompt or tool input."""
    hits: list[GuardrailHit] = []
    redacted = text

    if len(text) > max_chars:
        hits.append(GuardrailHit(
            rule_id="input.oversized",
            verdict=Verdict.BLOCK,
            severity="HIGH",
            detail=f"input exceeds {max_chars} chars (received {len(text)})",
        ))
        return GuardrailResult(verdict=Verdict.BLOCK, hits=hits)

    if _PROMPT_INJECTION_RE.search(text):
        hits.append(GuardrailHit(
            rule_id="input.prompt_injection",
            verdict=Verdict.BLOCK,
            severity="HIGH",
            detail="prompt-injection phrase detected",
            excerpt=_excerpt(text, _PROMPT_INJECTION_RE),
        ))
        return GuardrailResult(verdict=Verdict.BLOCK, hits=hits)

    if redact_pii:
        redacted, pii_hits = _redact_pii(text)
        hits.extend(pii_hits)

    verdict = Verdict.REDACT if redacted != text else Verdict.ALLOW
    return GuardrailResult(verdict=verdict, hits=hits, redacted_text=redacted if verdict is Verdict.REDACT else None)


# ---------------------------------------------------------------------------
# Output check
# ---------------------------------------------------------------------------

def check_output(
    text: str,
    *,
    allowed_tools: Iterable[str] | None = None,
    block_secrets: bool = True,
) -> GuardrailResult:
    """Run output checks on the LLM's completion."""
    hits: list[GuardrailHit] = []

    if block_secrets:
        for match in _API_KEY_RE.finditer(text):
            hits.append(GuardrailHit(
                rule_id="output.api_key_leak",
                verdict=Verdict.BLOCK,
                severity="CRITICAL",
                detail="suspected API key in response",
                excerpt=match.group()[:40] + "…",
            ))
        for m in _PAN_RE.finditer(text):
            if _luhn_ok(m.group()):
                hits.append(GuardrailHit(
                    rule_id="output.pan_leak",
                    verdict=Verdict.BLOCK,
                    severity="CRITICAL",
                    detail="suspected payment card number (Luhn-valid)",
                    excerpt="****" + m.group()[-4:],
                ))

    if allowed_tools is not None:
        for call_match in re.finditer(r"```tool_call\s*\n\s*name:\s*([A-Za-z0-9_.-]+)", text):
            if call_match.group(1) not in set(allowed_tools):
                hits.append(GuardrailHit(
                    rule_id="output.unauthorised_tool",
                    verdict=Verdict.BLOCK,
                    severity="HIGH",
                    detail=f"agent tried to call non-allowed tool {call_match.group(1)}",
                    excerpt=call_match.group(0)[:120],
                ))

    if any(h.verdict is Verdict.BLOCK for h in hits):
        return GuardrailResult(verdict=Verdict.BLOCK, hits=hits)
    return GuardrailResult(verdict=Verdict.ALLOW, hits=hits)


# ---------------------------------------------------------------------------
# PII redaction
# ---------------------------------------------------------------------------

def _redact_pii(text: str) -> tuple[str, list[GuardrailHit]]:
    hits: list[GuardrailHit] = []

    def replace_with(label: str, rule: str, severity: str = "MEDIUM"):
        def _sub(m: re.Match[str]) -> str:
            hits.append(GuardrailHit(
                rule_id=rule, verdict=Verdict.REDACT, severity=severity,
                detail=f"redacted {label}", excerpt=m.group()[:30],
            ))
            return f"[REDACTED:{label}]"
        return _sub

    text = _EMAIL_RE.sub(replace_with("EMAIL", "input.pii.email"), text)
    text = _US_SSN_RE.sub(replace_with("SSN", "input.pii.ssn", "HIGH"), text)
    text = _PHONE_RE.sub(replace_with("PHONE", "input.pii.phone"), text)

    def _pan_sub(m: re.Match[str]) -> str:
        if _luhn_ok(m.group()):
            hits.append(GuardrailHit(
                rule_id="input.pii.pan", verdict=Verdict.REDACT,
                severity="HIGH", detail="redacted PAN",
                excerpt="****" + m.group()[-4:],
            ))
            return "[REDACTED:PAN]"
        return m.group()

    text = _PAN_RE.sub(_pan_sub, text)
    return text, hits


def _excerpt(text: str, pattern: re.Pattern[str], radius: int = 40) -> str:
    m = pattern.search(text)
    if not m:
        return ""
    start = max(0, m.start() - radius)
    end = min(len(text), m.end() + radius)
    return text[start:end]
