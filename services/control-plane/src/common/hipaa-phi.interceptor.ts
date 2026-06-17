// HIPAA PHI interceptor — scrubs Protected Health Information from API
// responses when the requesting tenant has hipaa_enabled = true.
//
// What we scrub: message body, recipient identifiers, and rendered payload
// fields that could carry PHI. We do NOT scrub metadata, analytics counters,
// status codes, or timestamps — those are needed for platform operations and
// contain no PHI under the covered-entity definition.
//
// The tenant's HIPAA flag is cached per process (60 s TTL) so every request
// doesn't hit Postgres. A stale positive (hipaa=true when it became false) is
// safe — just slightly over-conservative. A stale negative on a just-enabled
// HIPAA tenant is resolved within 60 s.
//
// Registration: add `{ provide: APP_INTERCEPTOR, useClass: HipaaPhiInterceptor }`
// to the root AppModule providers.

import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { PrismaService } from './prisma.service.js';

// Field names whose values are replaced when present in any response object.
// Chosen to be specific enough that they only appear on message / conversation
// rows, not on unrelated entities (e.g. "body" is used in many contexts, but
// "to_identifier" / "payload_json" / "rendered_json" are message-domain only).
const PHI_FIELDS = new Set([
  'body',
  'to_identifier',
  'from_identifier',
  'payload_json',
  'rendered_json',
]);

const REDACTED = '[PHI REDACTED]';
const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  hipaa: boolean;
  expires: number;
}

@Injectable()
export class HipaaPhiInterceptor implements NestInterceptor {
  private readonly log = new Logger(HipaaPhiInterceptor.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();

    const req = context.switchToHttp().getRequest();
    // tenantId from URL path param (set by TenantResolutionGuard) or JWT claim.
    const tenantId: string | undefined =
      req?.params?.tenantId ?? (req?.user as Record<string, unknown> | undefined)?.tenantId;

    if (!tenantId || typeof tenantId !== 'string') return next.handle();

    const hipaa = await this._isHipaa(tenantId);
    if (!hipaa) return next.handle();

    return next.handle().pipe(map((data) => scrubPhi(data, 0)));
  }

  private async _isHipaa(tenantId: string): Promise<boolean> {
    const cached = this.cache.get(tenantId);
    if (cached && cached.expires > Date.now()) return cached.hipaa;

    try {
      const rows = await this.prisma.$queryRawUnsafe<{ hipaa_enabled: boolean }[]>(
        `SELECT COALESCE(hipaa_enabled, FALSE) AS hipaa_enabled
         FROM tenants WHERE id = $1::uuid LIMIT 1`,
        tenantId,
      );
      const hipaa = rows[0]?.hipaa_enabled ?? false;
      this.cache.set(tenantId, { hipaa, expires: Date.now() + CACHE_TTL_MS });
      return hipaa;
    } catch (err) {
      this.log.warn(
        `HIPAA flag lookup failed for tenant ${tenantId}: ${(err as Error).message}`,
      );
      // Fail open — don't block requests on a DB blip, but don't cache the
      // miss so the next request retries.
      return false;
    }
  }
}

function scrubPhi(data: unknown, depth: number): unknown {
  if (depth > 5 || data == null) return data;
  if (Array.isArray(data)) return data.map((item) => scrubPhi(item, depth));
  if (typeof data !== 'object') return data;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    out[k] = PHI_FIELDS.has(k) ? REDACTED : scrubPhi(v, depth + 1);
  }
  return out;
}
