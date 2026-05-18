#!/usr/bin/env python3
"""Post (or update) a sticky PR comment with eval results.

Designed for CI: the GitHub Action runs the eval, writes a report JSON
to disk, then invokes this script. The script renders the comment body
via ``app.evals.pr_comment.render`` and uses ``gh`` (already on the
GitHub-hosted runner) to post or edit a comment scoped by the
``com0-eval:agent_id=<id>`` marker — so re-pushes update one comment
rather than spamming the PR thread.

Usage::

    python tools/eval_pr_comment.py \\
        --report   path/to/report.json \\
        --baseline path/to/baseline.json    # optional
        --agent-id <uuid> \\
        --agent-name "Order tracker" \\
        --pr 123 \\
        --repo com0/com0 \\
        --commit-sha "$GITHUB_SHA" \\
        --dashboard-url "https://app.com0.dev/.../agents/<id>"

The script exits non-zero when the new report regressed vs the baseline
so the workflow can mark the check as failing without needing to parse
the comment body.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

# Make the ai-agents package importable without installing it.
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "services" / "ai-agents"))

from app.api.v1.evals_baseline import baseline_from_dict  # noqa: E402
from app.evals.pr_comment import CommentInputs, has_marker, render  # noqa: E402
from app.evals.report import Report  # noqa: E402


def _load(path: Path) -> Report:
    return baseline_from_dict(json.loads(path.read_text()))


def _find_existing(repo: str, pr: int, agent_id: str) -> int | None:
    out = subprocess.run(
        ["gh", "api", f"repos/{repo}/issues/{pr}/comments", "--paginate"],
        check=True, capture_output=True, text=True,
    ).stdout
    for c in json.loads(out):
        if has_marker(c.get("body", ""), agent_id):
            return int(c["id"])
    return None


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--report", required=True, type=Path)
    p.add_argument("--baseline", type=Path)
    p.add_argument("--agent-id", required=True)
    p.add_argument("--agent-name", default="")
    p.add_argument("--pr", required=True, type=int)
    p.add_argument("--repo", required=True, help='owner/repo, e.g. "com0/com0"')
    p.add_argument("--commit-sha", default="")
    p.add_argument("--dashboard-url", default="")
    p.add_argument("--dry-run", action="store_true", help="print body, don't call gh")
    args = p.parse_args()

    report = _load(args.report)
    baseline = _load(args.baseline) if args.baseline and args.baseline.exists() else None
    delta = report.diff(baseline) if baseline else None

    body = render(
        report,
        delta=delta,
        inputs=CommentInputs(
            agent_id=args.agent_id,
            agent_name=args.agent_name,
            commit_sha=args.commit_sha or None,
            dashboard_url=args.dashboard_url or None,
        ),
    )

    if args.dry_run:
        print(body)
        return 1 if (delta and delta.regressed) else 0

    existing = _find_existing(args.repo, args.pr, args.agent_id)
    if existing is None:
        subprocess.run(
            [
                "gh", "api", f"repos/{args.repo}/issues/{args.pr}/comments",
                "-f", f"body={body}",
            ],
            check=True,
        )
    else:
        subprocess.run(
            [
                "gh", "api",
                "--method", "PATCH",
                f"repos/{args.repo}/issues/comments/{existing}",
                "-f", f"body={body}",
            ],
            check=True,
        )

    return 1 if (delta and delta.regressed) else 0


if __name__ == "__main__":
    raise SystemExit(main())
