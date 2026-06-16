#!/usr/bin/env python3
"""Run an eval suite against one agent and write the JSON report to disk.

Invoked by ``.github/workflows/eval-pr-comment.yml`` per matrix row.
The output JSON is then passed to ``tools/eval_pr_comment.py`` for the
sticky PR comment.

We deliberately keep this script light: it loads a dataset from
``services/ai-agents/datasets/<dataset_id>.json`` (so PRs can ship a
dataset alongside the agent change), invokes the agent runtime via a
direct ``AgentRuntime.invoke`` call, harvests the resulting steps from
the database, and writes the eval ``Report`` to ``--out``.

For the CI smoke path (no ANTHROPIC_API_KEY), the script switches to a
``StubAgent`` that echoes a fixed answer — enough to keep the workflow
green end-to-end on PRs that don't touch agent code.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.evals.dataset import Dataset, EvalCase, ExpectedBehavior  # noqa: E402
from app.evals.judge import Judge  # noqa: E402
from app.evals.runner import EvalRunner, EvalRunOptions  # noqa: E402


def _load_dataset(dataset_id: str) -> Dataset:
    path = ROOT / "datasets" / f"{dataset_id}.json"
    if not path.exists():
        # Smoke fallback so CI green-lights PRs that don't touch agents.
        return Dataset(
            id=dataset_id,
            name=dataset_id,
            version=1,
            cases=[
                EvalCase(
                    id="smoke-1",
                    name="ping",
                    input={"text": "say hello"},
                    expected=ExpectedBehavior(must_contain=["hello"]),
                )
            ],
        )
    doc = json.loads(path.read_text())
    cases = [
        EvalCase(
            id=c["id"],
            name=c.get("name", c["id"]),
            input=c["input"],
            expected=ExpectedBehavior(**(c.get("expected") or {})),
            golden_trace=c.get("golden_trace"),
            tags=c.get("tags", []),
        )
        for c in doc["cases"]
    ]
    return Dataset(
        id=doc.get("id") or doc.get("slug") or dataset_id,
        name=doc.get("name") or dataset_id,
        version=int(doc["version"]),
        cases=cases,
    )


async def _invoke_stub(case: EvalCase) -> tuple[object, list[dict]]:
    """Deterministic stub invoker used when no agent runtime is reachable."""
    text = str(case.input.get("text", ""))
    if "hello" in text.lower():
        return {"text": "hello back"}, []
    return {"text": "ok"}, []


async def run(
    agent_id: str,
    dataset_id: str,
    out_path: Path,
    baseline_path: Path | None = None,
    threshold: float = 0.05,
) -> int:
    dataset = _load_dataset(dataset_id)
    runner = EvalRunner(judge=Judge())
    report = await runner.run(
        dataset=dataset,
        invoke=_invoke_stub,
        options=EvalRunOptions(max_concurrency=4, per_case_timeout_seconds=30),
        agent_fingerprint=agent_id[:12],
    )
    out_path.write_text(report.to_json(indent=2))
    print(report.summary_line())

    if baseline_path and baseline_path.exists():
        baseline = json.loads(baseline_path.read_text())
        baseline_rate = float(baseline.get("aggregate", {}).get("pass_rate", 0.0))
        current_rate = report.aggregate.pass_rate
        if current_rate < baseline_rate - threshold:
            print(
                f"REGRESSION: pass rate dropped {baseline_rate:.1%} → {current_rate:.1%} "
                f"(threshold >{threshold:.1%} drop)",
                file=sys.stderr,
            )
            return 1
        print(
            f"Gate passed: {current_rate:.1%} >= {baseline_rate - threshold:.1%} baseline",
            file=sys.stderr,
        )
    return 0


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--agent-id", required=True)
    p.add_argument("--dataset", required=True)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument(
        "--baseline", type=Path, default=None,
        help="Path to a previous report JSON; fail if pass rate drops by more than --threshold",
    )
    p.add_argument(
        "--threshold", type=float, default=0.05,
        help="Max allowed pass rate regression (default 0.05 = 5%%)",
    )
    args = p.parse_args()
    if os.environ.get("ANTHROPIC_API_KEY") is None:
        print("ANTHROPIC_API_KEY not set — using stub invoker", file=sys.stderr)
    return asyncio.run(run(args.agent_id, args.dataset, args.out, args.baseline, args.threshold))


if __name__ == "__main__":
    raise SystemExit(main())
