"""Render an eval Report + RegressionDelta as a GitHub PR-comment body.

The eval runner already produces ``Report`` and ``RegressionDelta``
(see report.py). This module turns those into the Markdown blob the
PR comment bot posts back to GitHub. We keep rendering out of the
runner itself so the same wire payload powers the dashboard's
``ReportDetail`` component, the Slack notifier, and the GitHub bot
from one source of truth.

Sticky-comment protocol: every comment we generate carries an HTML
marker like ``<!-- com0-eval:agent_id=... -->`` so the bot can find
its previous comment and edit it in place instead of spamming the PR
on every push. ``parse_marker`` extracts the marker and ``has_marker``
checks an existing comment body, so callers can use the GitHub
``gh api`` flow without re-implementing the lookup.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .judge import CaseResult, Verdict
from .report import RegressionDelta, Report

MARKER_PREFIX = "<!-- com0-eval:"
MARKER_SUFFIX = " -->"


@dataclass
class CommentInputs:
    agent_id: str
    agent_name: str
    dashboard_url: str | None = None
    commit_sha: str | None = None


def marker(agent_id: str) -> str:
    return f"{MARKER_PREFIX}agent_id={agent_id}{MARKER_SUFFIX}"


def has_marker(body: str, agent_id: str) -> bool:
    return marker(agent_id) in (body or "")


def parse_marker(body: str) -> str | None:
    m = re.search(re.escape(MARKER_PREFIX) + r"agent_id=([A-Za-z0-9_-]+)", body or "")
    return m.group(1) if m else None


def render(
    report: Report,
    *,
    delta: RegressionDelta | None,
    inputs: CommentInputs,
) -> str:
    """Build the Markdown body. Never raises — bad inputs fall back to summary-only."""
    head = _header(report, delta, inputs)
    diff = _delta_section(delta) if delta else ""
    fails = _fail_section(report)
    footer = _footer(report, inputs)
    return "\n\n".join(part for part in (head, diff, fails, footer) if part)


# ---------------------------------------------------------------------------


def _header(report: Report, delta: RegressionDelta | None, inputs: CommentInputs) -> str:
    a = report.aggregate
    if delta is None:
        emoji = "🆕"
        title = "Eval baseline"
    elif delta.regressed:
        emoji = "❌"
        title = "Eval regressed"
    elif delta.newly_passing:
        emoji = "✅"
        title = "Eval improved"
    else:
        emoji = "🟢"
        title = "Eval stable"

    name = inputs.agent_name or inputs.agent_id
    line = (
        f"## {emoji} {title} — {name}\n\n"
        f"**{a.pass_count} pass · {a.fail_count} fail · {a.flag_count} flag** "
        f"· pass rate `{a.pass_rate * 100:.1f}%`"
    )
    if report.early_stopped:
        line += " · ⚠️ early-stopped"
    if inputs.commit_sha:
        line += f" · `{inputs.commit_sha[:7]}`"
    return f"{marker(inputs.agent_id)}\n{line}"


def _delta_section(delta: RegressionDelta) -> str:
    if not (delta.newly_failing or delta.newly_passing or delta.new_flags):
        return f"No change in verdicts (Δ pass rate `{_pp(delta.pass_rate_delta)}`)."
    parts: list[str] = []
    parts.append(f"Δ pass rate `{_pp(delta.pass_rate_delta)}`")
    if delta.newly_failing:
        parts.append(
            "**Newly failing:**\n"
            + "\n".join(f"- `{c}`" for c in delta.newly_failing)
        )
    if delta.newly_passing:
        parts.append(
            "**Newly passing:**\n"
            + "\n".join(f"- `{c}`" for c in delta.newly_passing)
        )
    if delta.new_flags:
        parts.append("**New flags:** " + ", ".join(f"`{c}`" for c in delta.new_flags))
    return "\n\n".join(parts)


def _fail_section(report: Report) -> str:
    failed = [r for r in report.results if r.verdict is Verdict.FAIL]
    if not failed:
        return ""
    rows = "\n".join(_fail_row(r) for r in failed[:12])
    overflow = (
        f"\n_…and {len(failed) - 12} more failing — see the full report._"
        if len(failed) > 12
        else ""
    )
    return f"<details><summary>Failing cases ({len(failed)})</summary>\n\n{rows}{overflow}\n</details>"


def _fail_row(r: CaseResult) -> str:
    reasons = "; ".join(r.reasons) if r.reasons else "(no reasons given)"
    return f"- `{r.case_id}` ({r.latency_ms}ms, {r.tool_calls} tools) — {reasons}"


def _footer(report: Report, inputs: CommentInputs) -> str:
    if inputs.dashboard_url:
        return f"[View full report →]({inputs.dashboard_url})"
    return f"_dataset `{report.dataset_id}` v{report.dataset_version} · fp `{report.dataset_fingerprint}`_"


def _pp(delta: float) -> str:
    sign = "+" if delta >= 0 else ""
    return f"{sign}{delta * 100:.1f}pp"
