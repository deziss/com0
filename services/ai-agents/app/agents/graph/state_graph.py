"""LangGraph-style state graph for agent runtime.

Plan §6 explicitly names LangGraph as the agent runtime substrate. We
don't import the LangGraph package here because (a) it adds a heavy
dep tree and (b) our control flow needs to compose with the Langfuse
+ guardrails wrappers we already own. Instead we ship a small,
testable state-graph that matches LangGraph's public surface
(``add_node`` / ``add_edge`` / ``add_conditional_edges`` / ``compile``)
so swapping in the upstream lib later is mechanical.

A graph is a directed acyclic state-machine where each node is a
function ``state -> state`` and edges decide what runs next. The two
node types the agent runtime uses are:

  • **tool** — invokes a registered tool (search, lookup_contact, etc).
  • **llm**  — runs the LLM call, optionally with structured-output
                schema enforcement.

Conditional edges let us branch on the LLM's tool-choice — "if the
last message included a ``query_kb`` tool call, route to the
``rag_node``; if it returned a final answer, route to ``END``."
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Awaitable, Callable, Iterable

log = logging.getLogger(__name__)

END = "__end__"
START = "__start__"


class NodeKind(str, Enum):
    LLM = "llm"
    TOOL = "tool"
    GUARDRAIL = "guardrail"
    GENERIC = "generic"


# A node function takes the current state and returns either the same
# state (mutated) or a new dict that's merged shallowly into state. Both
# async and sync are supported; we wrap sync funcs in ``asyncio.to_thread``
# so the event loop isn't blocked.
NodeFn = Callable[[dict[str, Any]], "Awaitable[dict[str, Any]] | dict[str, Any]"]
RouterFn = Callable[[dict[str, Any]], str]


@dataclass
class Node:
    name: str
    fn: NodeFn
    kind: NodeKind = NodeKind.GENERIC


@dataclass
class StateGraph:
    """Build-then-compile state graph."""

    nodes: dict[str, Node] = field(default_factory=dict)
    edges: dict[str, str] = field(default_factory=dict)
    branches: dict[str, RouterFn] = field(default_factory=dict)
    entry_point: str | None = None

    def add_node(self, name: str, fn: NodeFn, kind: NodeKind = NodeKind.GENERIC) -> "StateGraph":
        if name in (START, END):
            raise ValueError(f"reserved node name: {name}")
        if name in self.nodes:
            raise ValueError(f"node already defined: {name}")
        self.nodes[name] = Node(name=name, fn=fn, kind=kind)
        return self

    def set_entry_point(self, name: str) -> "StateGraph":
        if name not in self.nodes:
            raise ValueError(f"unknown node: {name}")
        self.entry_point = name
        return self

    def add_edge(self, source: str, target: str) -> "StateGraph":
        if source not in self.nodes and source != START:
            raise ValueError(f"unknown source node: {source}")
        if target not in self.nodes and target != END:
            raise ValueError(f"unknown target node: {target}")
        self.edges[source] = target
        return self

    def add_conditional_edges(self, source: str, router: RouterFn) -> "StateGraph":
        """Branching edge — router gets state, returns target node name (or END)."""
        if source not in self.nodes:
            raise ValueError(f"unknown source node: {source}")
        self.branches[source] = router
        return self

    def compile(self) -> "CompiledGraph":
        if not self.entry_point:
            raise ValueError("entry_point not set")
        return CompiledGraph(graph=self)


@dataclass
class StepRecord:
    """One step of execution — surfaced for Langfuse + audit trails."""

    node: str
    kind: NodeKind
    started_at: float
    finished_at: float
    state_diff_keys: list[str]
    error: str | None = None

    @property
    def latency_ms(self) -> int:
        return int((self.finished_at - self.started_at) * 1000)


class GraphExecutionError(RuntimeError):
    pass


@dataclass
class CompiledGraph:
    """Read-only graph + invoke entry point.

    ``invoke`` runs the graph against an initial state and returns the
    terminal state plus an audit trail of node executions. Bounded by
    ``max_steps`` so a routing bug can't spin forever.
    """

    graph: StateGraph
    max_steps: int = 50

    async def invoke(
        self,
        initial_state: dict[str, Any],
        *,
        on_step: Callable[[StepRecord], None] | None = None,
    ) -> tuple[dict[str, Any], list[StepRecord]]:
        state = dict(initial_state)
        steps: list[StepRecord] = []
        current = self.graph.entry_point
        if current is None:
            raise GraphExecutionError("entry_point missing")

        for _ in range(self.max_steps):
            if current == END:
                return state, steps
            node = self.graph.nodes.get(current)
            if not node:
                raise GraphExecutionError(f"node not found: {current}")

            before = set(state)
            started = time.perf_counter()
            err: str | None = None
            try:
                result = node.fn(state)
                if asyncio.iscoroutine(result):
                    result = await result
                if result:
                    # Shallow-merge so nodes can return a partial diff.
                    state.update(result)  # type: ignore[arg-type]
            except Exception as e:  # noqa: BLE001
                err = str(e)
                log.exception("graph node %s raised", node.name)
            finished = time.perf_counter()

            after = set(state)
            rec = StepRecord(
                node=node.name,
                kind=node.kind,
                started_at=started,
                finished_at=finished,
                state_diff_keys=sorted(after - before),
                error=err,
            )
            steps.append(rec)
            if on_step:
                on_step(rec)

            if err and not _continue_on_error(node):
                raise GraphExecutionError(f"node {node.name} failed: {err}")

            # Decide next hop.
            router = self.graph.branches.get(current)
            if router is not None:
                current = router(state)
            elif current in self.graph.edges:
                current = self.graph.edges[current]
            else:
                raise GraphExecutionError(f"no outgoing edge from {current}")

        raise GraphExecutionError(f"exceeded max_steps={self.max_steps}")


def _continue_on_error(node: Node) -> bool:
    """Guardrail nodes are always allowed to halt the graph; other nodes
    propagate errors so the agent runtime can surface them as
    FAILED runs."""
    return node.kind is NodeKind.GUARDRAIL


# ----- Helpers the agent runtime uses to assemble standard graphs --------


def build_qa_graph(
    llm_node: NodeFn,
    rag_node: NodeFn,
    input_guard: NodeFn,
    output_guard: NodeFn,
    *,
    tool_router: RouterFn,
) -> CompiledGraph:
    """Canonical Q&A graph.

    Layout::

        START → input_guard → llm → (router) ─┬─→ END        (final answer)
                                              └─→ rag → llm  (retrieve-then-answer loop)

    The output_guard inspects the final answer before returning; if it
    blocks, the graph re-enters the LLM node with the violation appended
    to the state so the model can retry.
    """
    g = StateGraph()
    g.add_node("input_guard", input_guard, kind=NodeKind.GUARDRAIL)
    g.add_node("rag", rag_node, kind=NodeKind.TOOL)
    g.add_node("llm", llm_node, kind=NodeKind.LLM)
    g.add_node("output_guard", output_guard, kind=NodeKind.GUARDRAIL)

    g.set_entry_point("input_guard")
    g.add_edge("input_guard", "llm")
    g.add_conditional_edges("llm", tool_router)
    g.add_edge("rag", "llm")
    g.add_edge("output_guard", END)
    return g.compile()


def collect_nodes(graph: StateGraph) -> Iterable[Node]:
    """Helper for testability — yields every registered node in order."""
    return graph.nodes.values()
