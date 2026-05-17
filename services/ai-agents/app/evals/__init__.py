"""Agent evaluation suite.

Plan §6, §12 (differentiator #10): "Eval suite for AI agents — built-in
regression testing for agent behavior, versioned, with PR-style review
on prompt changes."

This package is the Python execution side. The control plane already
has `services/control-plane/src/agents/evals/eval.service.ts` which
orchestrates runs at the row level; what's here is the actual
test-runner that exercises an agent against a dataset and emits a
verdict.

The pieces:

* :class:`Dataset` — versioned collection of :class:`EvalCase`s. Each
  case carries an input, expected behaviors, and (optionally) a golden
  trace from a previous successful run.

* :class:`Judge` — turns a real run's output + step trace into a
  per-case verdict. Three judge styles are supported and stack:

  - **schema** — output matches a JSON schema (cheap, deterministic)
  - **substring** — required phrases appear in the output
  - **llm**     — a separate "judge" LLM compares output to expectation

* :class:`EvalRunner` — executes the agent against the dataset
  concurrently (bounded), aggregates verdicts, and produces a
  :class:`Report`.

The wire shape is JSON-serializable so the control plane can replay,
diff, and gate PRs on the report.
"""

from .dataset import Dataset, EvalCase, ExpectedBehavior
from .judge import Judge, Verdict, AggregateVerdict
from .runner import EvalRunner, EvalRunOptions
from .report import Report, RegressionDelta

__all__ = [
    "Dataset",
    "EvalCase",
    "ExpectedBehavior",
    "Judge",
    "Verdict",
    "AggregateVerdict",
    "EvalRunner",
    "EvalRunOptions",
    "Report",
    "RegressionDelta",
]
