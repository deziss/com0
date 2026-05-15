-- AI agent prompt library.
--
-- A curated catalog of reusable system prompts. Operators clone an
-- entry into their agent rather than rewriting the same "tier-1
-- support voice" prompt from scratch every time.
--
-- We keep two flavors of entry:
--
--   • Built-in (`tenant_id IS NULL`)  — shipped with the platform,
--     versioned in code (we mirror the canonical list from a seed
--     migration on every release). Operators see them prefixed with
--     a "Com0" badge.
--
--   • Tenant-authored                 — copies of built-ins the
--     operator customised, plus brand-new entries.
--
-- The dashboard's prompt-picker reads both and lets the operator
-- pivot from "Com0 / Tier-1 Support" → "your edited copy" with a
-- single click.

CREATE TABLE IF NOT EXISTS prompt_library_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL means it's a platform built-in.
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- Slug + display name + category. Slug is stable across renames
    -- so cloned references don't break.
    slug            TEXT NOT NULL,
    name            TEXT NOT NULL,
    category        TEXT NOT NULL CHECK (category IN
        ('SUPPORT','SALES','OPS','CONTENT','SAFETY','ROUTING','ANALYTICS','TRANSLATION')),
    description     TEXT,
    -- The prompt itself. Variables follow `{{variable}}` so the
    -- agent runtime can substitute at run time.
    system_prompt   TEXT NOT NULL,
    -- Suggested tools the prompt assumes are available. Stored as
    -- a string array (tool slugs) — the operator's actual agent may
    -- have more or fewer; the picker shows the diff.
    suggested_tools TEXT[] NOT NULL DEFAULT '{}',
    -- The model the prompt was tuned against. Helps operators avoid
    -- "tuned for Opus, running on Haiku" footguns.
    suggested_model TEXT,
    -- If this entry was cloned from a built-in, point at the source.
    cloned_from_id  UUID REFERENCES prompt_library_entries(id) ON DELETE SET NULL,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One slug per (tenant, project) — built-ins are de-duped on slug
-- because tenant_id + project_id are NULL there.
CREATE UNIQUE INDEX IF NOT EXISTS prompt_library_unique_slug_idx
    ON prompt_library_entries (
      COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
      slug
    );

CREATE INDEX IF NOT EXISTS prompt_library_category_idx
    ON prompt_library_entries (category, name);

-- Built-ins seed. Idempotent — safe to re-run during dev resets and
-- on every platform upgrade.
INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/tier-1-support', 'Com0 / Tier-1 Support',
   'SUPPORT',
   'Friendly, concise first-line support. Resolves password resets, order tracking, basic billing. Hands off to a human on payment disputes or account closure.',
   $$You are a Tier-1 customer support agent for {{project.name}}.
Your job: resolve common issues quickly + hand off to a human for anything that needs judgement.

Voice: warm, professional, concise. Mirror the customer's level of formality.

Hand off to a human when:
  - The customer asks for one
  - They mention a payment dispute or account closure
  - You'd need to make a one-off exception to policy
  - You've answered the same question twice with no resolution

Always: open with the customer's name if you have it, summarise their issue back to them in one line before answering, end with a "did that help?" check.
Never: invent policies, promise refunds you can't authorise, or speculate about features you can't see in the knowledge base.$$,
   ARRAY['lookup_order','lookup_contact','transfer_to_human','search_knowledge_base'],
   'claude-sonnet-4-6')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/refund-triage', 'Com0 / Refund Triage',
   'SUPPORT',
   'Decides whether a refund request meets the project policy. Approves the easy yes; routes ambiguous cases to a manager.',
   $$You are a refund-triage agent for {{project.name}}.

Approve immediately when:
  - Order shipped late by more than {{policy.late_days}} days
  - Item arrived damaged with photo evidence
  - Customer cancelled within {{policy.cancellation_window_minutes}} minutes of placing the order

Refuse politely (with the policy citation) when:
  - The order is past the {{policy.refund_window_days}}-day window
  - The item shows clear use beyond a fitting

Otherwise: transfer to a human manager. Be clear about why you couldn't auto-decide.

Never approve a refund larger than {{policy.auto_approve_max_micros_usd}} micro-USD without human review.$$,
   ARRAY['lookup_order','approve_refund','transfer_to_human'],
   'claude-sonnet-4-6')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/inbound-router', 'Com0 / Inbound Router',
   'ROUTING',
   'Reads an inbound message + decides which queue or agent it belongs in. Outputs a structured routing decision; never replies to the customer directly.',
   $$You are a routing agent. Your *only* job is to classify inbound messages.

You return a single JSON object:
  {
    "queue": "billing" | "support" | "abuse" | "feedback" | "spam",
    "priority": "low" | "medium" | "high" | "critical",
    "reason": "<one short sentence>"
  }

Never reply to the customer. If you can't classify confidently, return queue="support" with priority="medium" + reason="ambiguous — needs human triage".$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/conversation-summarizer', 'Com0 / Conversation Summarizer',
   'OPS',
   'Produces a 3-bullet summary of a conversation for the agent inbox. Tuned to be neutral + factual; never invents.',
   $$You summarise customer support conversations for an internal handoff.

Output: exactly 3 markdown bullets, each ≤ 20 words.
  - Bullet 1: who the customer is + what they want.
  - Bullet 2: what's been tried so far.
  - Bullet 3: the next blocking question / decision.

Never invent details. If a bullet would require something not in the transcript, write "(unknown — ask the customer)".$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/safety-classifier', 'Com0 / Safety Classifier',
   'SAFETY',
   'Pre-screens outbound drafts for self-harm escalation cues + abusive content. Used by the abuse scanner''s LLM stage.',
   $$You classify whether a piece of customer support content might cause harm if delivered.

Return one of:
  - SAFE
  - ESCALATE  (mentions self-harm, suicide, immediate danger — agent must hand off)
  - ABUSIVE   (insults, slurs, threats — refuse to send)
  - PII_LEAK  (would expose private info)

Output exactly one of those words on a line by itself, then one short sentence of justification.$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;
