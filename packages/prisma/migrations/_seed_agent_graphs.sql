-- Agent reasoning graphs.
--
-- Each agent can optionally carry a LangGraph-style state graph JSON that
-- overrides the default ``input_guard → model → output_guard`` topology
-- the runtime ships with. The visual editor in the dashboard
-- (apps/dashboard/components/workflow/agent-graph-canvas.tsx) edits and
-- saves rows into this column via PATCH /v1/.../agents/:id/graph.
--
-- The shape is intentionally tiny — every field below maps 1:1 to the
-- in-memory StateGraph in services/ai-agents/app/agents/graph/state_graph.py
-- so the JSON can be replayed deterministically:
--
--   {
--     "entryPoint": "input_guard",
--     "nodes": [
--       {"id": "input_guard", "kind": "input_guard"},
--       {"id": "rag",         "kind": "rag"},
--       {"id": "model",       "kind": "llm",
--        "config": {"max_tokens": 4096}},
--       {"id": "output_guard","kind": "output_guard"}
--     ],
--     "edges": [
--       {"source": "input_guard", "target": "rag"},
--       {"source": "rag",         "target": "model"},
--       {"source": "model",       "branches": {"tool": "model",
--                                              "final": "output_guard"}},
--       {"source": "output_guard","target": "__end__"}
--     ],
--     "updatedAt": "2026-05-17T00:00:00Z"
--   }
--
-- The column is nullable; a NULL means "use the default graph baked
-- into the runtime". That keeps existing agents working unchanged when
-- this migration lands.

ALTER TABLE ai_agents
  ADD COLUMN IF NOT EXISTS graph_json JSONB;

-- Lookup index: dashboards filter agents by whether they've been
-- customised vs left at default, and the eval suite wants to fingerprint
-- the graph for regression detection. Partial — most agents won't have
-- a custom graph in early adoption.
CREATE INDEX IF NOT EXISTS ix_ai_agents_graph_set
  ON ai_agents ((graph_json IS NOT NULL))
  WHERE deleted_at IS NULL;
