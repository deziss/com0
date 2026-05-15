"""Built-in tool registry for the agent runtime.

Tools are async callables that take a context (tenant + project + run id +
db pool) plus a JSON-serialisable arg dict and return a JSON-serialisable
result. Each tool exposes its name + Pydantic-validated args schema so the
LLM can be given structured tool-use definitions.

Customer-defined tools (HTTP_OPENAPI / WEBHOOK rows in agent_tools) are
loaded by name at runtime and adapted into the same shape — see
`load_runtime_tools` in registry.py for that path.
"""
from __future__ import annotations

from app.agents.tools.registry import ToolContext, ToolDefinition, load_runtime_tools

__all__ = ["ToolContext", "ToolDefinition", "load_runtime_tools"]
