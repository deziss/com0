// Webhook v2 — event filter + JSON transformation.
//
// Two facilities each subscriber can attach to a webhook:
//
//   • filter — JSON-Logic-flavored predicate. The pump evaluates the
//              filter against the event payload before delivery; if it
//              returns false, the delivery is silently dropped (the
//              row is created with status SKIPPED so customers can
//              audit what was excluded).
//
//   • transform — JSON-template that reshapes the payload into what
//              the customer's endpoint actually wants. Saves operators
//              from running their own ETL Lambda just to flatten one
//              field.
//
// Both DSLs are intentionally small — we want them safe, fast, and
// readable. No arbitrary-code execution, no unbounded recursion.

import { BadRequestException, Injectable } from '@nestjs/common';

// ---------- Filter DSL ------------------------------------------------------

export type FilterExpr =
  | { all: FilterExpr[] }
  | { any: FilterExpr[] }
  | { not: FilterExpr }
  | { eq: [Path, Lit] }
  | { neq: [Path, Lit] }
  | { in: [Path, Lit[]] }
  | { contains: [Path, string] }
  | { startsWith: [Path, string] }
  | { endsWith: [Path, string] }
  | { exists: Path }
  | { regex: [Path, string] };

export type Path = `$.${string}`;        // dot-path: "$.message.channel"
export type Lit = string | number | boolean | null;

const MAX_FILTER_DEPTH = 8;

@Injectable()
export class WebhookTransformService {
  // ---------- Public API ------------------------------------------------

  validateFilter(expr: FilterExpr): void {
    walkFilter(expr, 0);
  }

  validateTransform(template: unknown): void {
    if (typeof template !== 'object' || template === null) {
      throw new BadRequestException('transform must be an object or array template');
    }
    walkTransform(template, 0);
  }

  // Returns true when the event satisfies the filter. Treats unknown
  // paths as null (so `{ exists: "$.foo" }` works as expected).
  apply(filter: FilterExpr | null, event: unknown): boolean {
    if (!filter) return true;
    return evalFilter(filter, event);
  }

  // Reshape `event` according to the JSON template.
  reshape(template: unknown, event: unknown): unknown {
    return reshape(template, event);
  }
}

// ---------- Filter eval ----------------------------------------------------

function evalFilter(expr: FilterExpr, ctx: unknown): boolean {
  if ('all' in expr) return expr.all.every((c) => evalFilter(c, ctx));
  if ('any' in expr) return expr.any.some((c) => evalFilter(c, ctx));
  if ('not' in expr) return !evalFilter(expr.not, ctx);
  if ('eq' in expr) return getPath(ctx, expr.eq[0]) === expr.eq[1];
  if ('neq' in expr) return getPath(ctx, expr.neq[0]) !== expr.neq[1];
  if ('in' in expr) return expr.in[1].includes(getPath(ctx, expr.in[0]) as Lit);
  if ('contains' in expr) {
    const v = getPath(ctx, expr.contains[0]);
    return typeof v === 'string' && v.includes(expr.contains[1]);
  }
  if ('startsWith' in expr) {
    const v = getPath(ctx, expr.startsWith[0]);
    return typeof v === 'string' && v.startsWith(expr.startsWith[1]);
  }
  if ('endsWith' in expr) {
    const v = getPath(ctx, expr.endsWith[0]);
    return typeof v === 'string' && v.endsWith(expr.endsWith[1]);
  }
  if ('exists' in expr) {
    const v = getPath(ctx, expr.exists);
    return v !== undefined && v !== null;
  }
  if ('regex' in expr) {
    const v = getPath(ctx, expr.regex[0]);
    if (typeof v !== 'string') return false;
    try {
      return new RegExp(expr.regex[1]).test(v);
    } catch {
      return false;
    }
  }
  return false;
}

function walkFilter(expr: FilterExpr, depth: number): void {
  if (depth > MAX_FILTER_DEPTH) {
    throw new BadRequestException('webhook filter expression too deep');
  }
  if ('all' in expr) {
    if (!Array.isArray(expr.all)) throw new BadRequestException('all must be array');
    for (const c of expr.all) walkFilter(c, depth + 1);
    return;
  }
  if ('any' in expr) {
    if (!Array.isArray(expr.any)) throw new BadRequestException('any must be array');
    for (const c of expr.any) walkFilter(c, depth + 1);
    return;
  }
  if ('not' in expr) {
    walkFilter(expr.not, depth + 1);
    return;
  }
  // Leaf — fine.
}

// ---------- Transform reshape ---------------------------------------------

const MAX_TRANSFORM_DEPTH = 8;

// Templates can use string interpolations like `"${$.message.id}"`
// (entire string) or `"prefix-${$.message.id}-suffix"` (mixed). Inside
// the placeholder, we accept dot-paths only — no expressions.
function reshape(template: unknown, ctx: unknown, depth = 0): unknown {
  if (depth > MAX_TRANSFORM_DEPTH) return null;
  if (template === null) return null;
  if (typeof template === 'string') {
    return interpolate(template, ctx);
  }
  if (Array.isArray(template)) {
    return template.map((t) => reshape(t, ctx, depth + 1));
  }
  if (typeof template === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) {
      out[k] = reshape(v, ctx, depth + 1);
    }
    return out;
  }
  return template;
}

function walkTransform(template: unknown, depth: number): void {
  if (depth > MAX_TRANSFORM_DEPTH) {
    throw new BadRequestException('webhook transform template too deep');
  }
  if (Array.isArray(template)) {
    for (const t of template) walkTransform(t, depth + 1);
    return;
  }
  if (template !== null && typeof template === 'object') {
    for (const v of Object.values(template as Record<string, unknown>)) {
      walkTransform(v, depth + 1);
    }
  }
}

function interpolate(s: string, ctx: unknown): unknown {
  // Whole-string placeholder: preserve the original type from ctx.
  const whole = /^\$\{(\$\.[^}]+)\}$/.exec(s);
  if (whole) return getPath(ctx, whole[1] as Path);
  // Otherwise stringify the substitutions inline.
  return s.replace(/\$\{(\$\.[^}]+)\}/g, (_match, path) => {
    const v = getPath(ctx, path as Path);
    return v === null || v === undefined ? '' : String(v);
  });
}

// ---------- Path resolver --------------------------------------------------

function getPath(root: unknown, path: Path): unknown {
  if (typeof path !== 'string' || !path.startsWith('$.')) return undefined;
  const parts = path.slice(2).split('.');
  let cur: unknown = root;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}
