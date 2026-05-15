// Email link allow/deny policies.
//
// Two surfaces:
//
//   • CRUD over rules (operator-facing).
//   • check() — extracts every URL from a draft body, evaluates each
//     against the rule list, and returns the verdicts. Used by the
//     compose-time scorer + the dispatcher's pre-send guard.
//
// Pattern grammar is intentionally small: bare domain ("example.com"),
// wildcard subdomain ("*.example.com"), or a host+path-prefix
// ("example.com/promo"). The "/" matters — `example.com` matches
// every URL on that host, while `example.com/promo` only matches
// `https://example.com/promo*`.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type LinkVerdict = 'ALLOW' | 'DENY' | 'WARN';

export interface LinkPolicy {
  id: string;
  projectId: string;
  verdict: LinkVerdict;
  pattern: string;
  priority: number;
  reason: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface LinkCheck {
  url: string;
  verdict: LinkVerdict;
  matchedPolicyId: string | null;
  reason: string | null;
}

@Injectable()
export class LinkPoliciesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD -------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<LinkPolicy[]> {
    type Row = RawPolicy;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM link_policies
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY priority ASC, created_at ASC`,
      tenantId,
      projectId,
    );
    return rows.map(toPolicy);
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    verdict: LinkVerdict;
    pattern: string;
    priority?: number;
    reason?: string;
  }): Promise<LinkPolicy> {
    if (!isValidPattern(input.pattern)) {
      throw new BadRequestException(
        `pattern must be domain (example.com), wildcard (*.example.com), or host+path (example.com/promo)`,
      );
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO link_policies
        (id, tenant_id, project_id, verdict, pattern, priority, reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)`,
      id,
      input.tenantId,
      input.projectId,
      input.verdict,
      input.pattern,
      input.priority ?? 100,
      input.reason ?? null,
    );
    return this.get(input.tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM link_policies WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async get(tenantId: string, id: string): Promise<LinkPolicy> {
    type Row = RawPolicy;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM link_policies WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('policy not found');
    return toPolicy(rows[0]);
  }

  // ---------- Check (compose-time + send-time hot path) -----------------

  async check(input: {
    tenantId: string;
    projectId: string;
    bodyHtml?: string | null;
    bodyText?: string | null;
  }): Promise<{ verdict: LinkVerdict; checks: LinkCheck[] }> {
    const urls = extractUrls(`${input.bodyText ?? ''}\n${input.bodyHtml ?? ''}`);
    if (urls.length === 0) return { verdict: 'ALLOW', checks: [] };

    const policies = await this.list(input.tenantId, input.projectId);
    const enabled = policies.filter((p) => p.enabled);

    const checks: LinkCheck[] = urls.map((url) => evaluate(url, enabled));
    let aggregate: LinkVerdict = 'ALLOW';
    for (const c of checks) {
      if (c.verdict === 'DENY') {
        aggregate = 'DENY';
        break;
      }
      if (c.verdict === 'WARN' && aggregate === 'ALLOW') {
        aggregate = 'WARN';
      }
    }
    return { verdict: aggregate, checks };
  }
}

// ---------- Pure helpers (testable without the DB) -------------------------

interface RawPolicy {
  id: string;
  project_id: string;
  verdict: LinkVerdict;
  pattern: string;
  priority: number;
  reason: string | null;
  enabled: boolean;
  created_at: Date;
}

function toPolicy(r: RawPolicy): LinkPolicy {
  return {
    id: r.id,
    projectId: r.project_id,
    verdict: r.verdict,
    pattern: r.pattern,
    priority: r.priority,
    reason: r.reason,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}

function isValidPattern(p: string): boolean {
  if (!p || p.length > 256) return false;
  if (p === '*') return true;
  // Wildcard subdomain.
  if (p.startsWith('*.')) {
    const rest = p.slice(2);
    return /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(rest);
  }
  return /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(p);
}

export function extractUrls(input: string): string[] {
  const out = new Set<string>();
  const re = /https?:\/\/[^\s<>"']+[^\s<>"'.,)]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    // Strip a few common trailing-punctuation cases the regex picks
    // up — periods + commas before whitespace get included otherwise.
    const cleaned = m[0].replace(/[.,;:!?)]+$/, '');
    out.add(cleaned);
  }
  return Array.from(out);
}

function evaluate(url: string, policies: LinkPolicy[]): LinkCheck {
  const parsed = parseUrl(url);
  if (!parsed) {
    return {
      url,
      verdict: 'WARN',
      matchedPolicyId: null,
      reason: 'URL could not be parsed — recipient mail clients may reject the message',
    };
  }
  for (const p of policies) {
    if (matchesPattern(parsed, p.pattern)) {
      return {
        url,
        verdict: p.verdict,
        matchedPolicyId: p.id,
        reason: p.reason,
      };
    }
  }
  return { url, verdict: 'ALLOW', matchedPolicyId: null, reason: null };
}

function parseUrl(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname.toLowerCase(), path: u.pathname };
  } catch {
    return null;
  }
}

function matchesPattern(parsed: { host: string; path: string }, pattern: string): boolean {
  if (pattern === '*') return true;
  // Split host vs path-prefix.
  const slash = pattern.indexOf('/');
  const hostPart = slash === -1 ? pattern : pattern.slice(0, slash);
  const pathPart = slash === -1 ? '' : pattern.slice(slash);

  let hostMatches: boolean;
  if (hostPart.startsWith('*.')) {
    const rest = hostPart.slice(2);
    hostMatches = parsed.host === rest || parsed.host.endsWith('.' + rest);
  } else {
    hostMatches = parsed.host === hostPart;
  }
  if (!hostMatches) return false;
  if (pathPart === '') return true;
  return parsed.path === pathPart || parsed.path.startsWith(pathPart);
}
