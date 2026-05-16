// SCIM 2.0 (System for Cross-domain Identity Management) — RFC 7644.
//
// Lets enterprise IdPs (Okta, Entra/Azure AD, Google Workspace,
// JumpCloud, OneLogin) push user + group lifecycle into Com0:
//
//   • Create / update / disable users when provisioning rules fire
//   • Sync groups to Com0 RBAC roles via attribute mapping
//   • De-provision when an employee leaves the IdP — and the
//     dispatcher loses their JWT within minutes
//
// We implement the subset of SCIM that real IdPs actually use, not
// the full RFC. That subset is:
//
//   • GET /Schemas, /ResourceTypes, /ServiceProviderConfig
//   • Users:     GET (list/filter), GET/:id, POST, PUT/:id, PATCH/:id, DELETE/:id
//   • Groups:    GET (list), GET/:id, POST, PATCH/:id, DELETE/:id
//
// Auth is via a tenant-specific bearer token issued out-of-band; SCIM
// IdPs don't speak OAuth, just static bearer.
//
// Schema: the `users` table stores a single `full_name` column (not
// firstName/lastName). We split on first space when projecting to the
// SCIM givenName/familyName shape and recombine on write.

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';

export interface ScimUser {
  schemas: string[];
  id: string;
  userName: string;
  displayName?: string;
  name?: { givenName?: string; familyName?: string };
  emails?: { value: string; primary?: boolean; type?: string }[];
  active: boolean;
  meta: { resourceType: 'User'; created: string; lastModified: string; location?: string };
}

export interface ScimGroup {
  schemas: string[];
  id: string;
  displayName: string;
  members: { value: string; display?: string; type?: string }[];
  meta: { resourceType: 'Group'; created: string; lastModified: string };
}

interface UserRow {
  id: string;
  email: string;
  full_name: string | null;
  created_at: Date;
  updated_at: Date;
}

interface RoleMemberRow {
  user_id: string;
  email: string;
}

@Injectable()
export class ScimService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Users ------------------------------------------------------

  async listUsers(tenantId: string, filter?: string, startIndex = 1, count = 100): Promise<unknown> {
    const where = parseFilter(filter, ['userName', 'externalId', 'emails.value']);
    const params: unknown[] = [tenantId];
    const conds: string[] = [
      `EXISTS (SELECT 1 FROM tenant_members tm WHERE tm.user_id = u.id AND tm.tenant_id = $1::uuid)`,
    ];
    const emailFilter = where.userName ?? where.email;
    if (emailFilter) {
      params.push(emailFilter);
      conds.push(`u.email = $${params.length}`);
    }
    params.push(Math.min(Math.max(count, 1), 200));
    params.push(Math.max(0, startIndex - 1));
    const users = await this.prisma.$queryRawUnsafe<UserRow[]>(
      `SELECT u.id, u.email, u.full_name, u.created_at, u.updated_at
       FROM users u
       WHERE ${conds.join(' AND ')}
       ORDER BY u.created_at ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      ...params,
    ).catch(() => [] as UserRow[]);

    const totalRows = await this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*)::bigint AS n FROM users u
       WHERE EXISTS (SELECT 1 FROM tenant_members tm WHERE tm.user_id = u.id AND tm.tenant_id = $1::uuid)`,
      tenantId,
    ).catch(() => [{ n: BigInt(users.length) }] as { n: bigint }[]);

    return {
      schemas: [SCHEMA_LIST],
      totalResults: Number(totalRows[0]?.n ?? 0n),
      itemsPerPage: users.length,
      startIndex,
      Resources: users.map((u) => this.toScimUser(u)),
    };
  }

  async getUser(tenantId: string, userId: string): Promise<ScimUser> {
    const rows = await this.prisma.$queryRawUnsafe<UserRow[]>(
      `SELECT u.id, u.email, u.full_name, u.created_at, u.updated_at
       FROM users u
       WHERE u.id = $1::uuid
         AND EXISTS (SELECT 1 FROM tenant_members tm WHERE tm.user_id = u.id AND tm.tenant_id = $2::uuid)
       LIMIT 1`,
      userId, tenantId,
    );
    if (!rows[0]) throw new NotFoundException('user not found in this tenant');
    return this.toScimUser(rows[0]);
  }

  async createUser(tenantId: string, payload: Partial<ScimUser>): Promise<ScimUser> {
    if (!payload.userName) throw new BadRequestException('userName is required');
    const email = payload.userName;
    const fullName = joinName(payload.name?.givenName, payload.name?.familyName);

    const existingRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      email,
    );
    let userId: string;
    if (existingRows[0]) {
      userId = existingRows[0].id;
      // Already a member? SCIM POST returns 409 in that case.
      const memberRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
        tenantId, userId,
      );
      if (memberRows[0]) {
        throw new ConflictException('user already provisioned in this tenant');
      }
    } else {
      const created = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO users (email, full_name, email_verified)
         VALUES ($1, $2, FALSE)
         RETURNING id`,
        email, fullName,
      );
      userId = created[0]!.id;
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_members (tenant_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, 'VIEWER', now())
       ON CONFLICT (tenant_id, user_id) DO UPDATE
         SET accepted_at = now()`,
      tenantId, userId,
    );
    return this.getUser(tenantId, userId);
  }

  async replaceUser(tenantId: string, userId: string, payload: Partial<ScimUser>): Promise<ScimUser> {
    const fullName = joinName(payload.name?.givenName, payload.name?.familyName);
    await this.prisma.$executeRawUnsafe(
      `UPDATE users
       SET full_name = $2,
           email = COALESCE($3, email),
           updated_at = now()
       WHERE id = $1::uuid`,
      userId, fullName, payload.userName ?? null,
    );
    if (payload.active === false) {
      await this.deactivate(tenantId, userId);
    }
    return this.getUser(tenantId, userId);
  }

  async patchUser(tenantId: string, userId: string, ops: Array<{ op: string; path?: string; value?: unknown }>): Promise<ScimUser> {
    if (!Array.isArray(ops)) throw new BadRequestException('Operations[] required');
    let givenName: string | undefined;
    let familyName: string | undefined;
    let email: string | undefined;
    let active: boolean | undefined;

    // Pre-load current name so partial patches don't blank the other half.
    const currentRows = await this.prisma.$queryRawUnsafe<{ full_name: string | null }[]>(
      `SELECT full_name FROM users WHERE id = $1::uuid LIMIT 1`,
      userId,
    );
    const [curGiven, curFamily] = splitName(currentRows[0]?.full_name ?? null);

    for (const op of ops) {
      const verb = op.op.toLowerCase();
      const path = (op.path ?? '').toLowerCase();
      if (verb === 'replace' || verb === 'add') {
        if (path === 'active' && typeof op.value === 'boolean') active = op.value;
        else if (path === 'name.givenname') givenName = String(op.value ?? '');
        else if (path === 'name.familyname') familyName = String(op.value ?? '');
        else if (path === 'username' || path === 'emails[primary eq true].value') {
          email = String(op.value ?? '');
        } else if (!path && typeof op.value === 'object' && op.value !== null) {
          const v = op.value as Record<string, unknown>;
          if ('active' in v && typeof v.active === 'boolean') active = v.active;
          if ('userName' in v) email = String(v.userName ?? '');
          if ('name' in v && typeof v.name === 'object' && v.name) {
            const n = v.name as Record<string, unknown>;
            if ('givenName' in n) givenName = String(n.givenName ?? '');
            if ('familyName' in n) familyName = String(n.familyName ?? '');
          }
        }
      } else if (verb === 'remove') {
        if (path === 'name.givenname') givenName = '';
        else if (path === 'name.familyname') familyName = '';
      }
    }

    const nextFull = joinName(givenName ?? curGiven, familyName ?? curFamily);
    if (nextFull !== (currentRows[0]?.full_name ?? null) || email !== undefined) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE users
         SET full_name = $2,
             email = COALESCE($3, email),
             updated_at = now()
         WHERE id = $1::uuid`,
        userId, nextFull, email ?? null,
      );
    }
    if (active === false) await this.deactivate(tenantId, userId);
    if (active === true) await this.reactivate(tenantId, userId);
    return this.getUser(tenantId, userId);
  }

  async deactivateUser(tenantId: string, userId: string): Promise<void> {
    // SCIM DELETE on a user means de-provision. We clear `accepted_at` on
    // the membership rather than hard-deleting so audit trails still
    // resolve to a name.
    await this.deactivate(tenantId, userId);
  }

  // ---------- Groups -----------------------------------------------------

  async listGroups(tenantId: string, _filter?: string): Promise<unknown> {
    // We expose tenant roles as SCIM groups so an IdP can sync membership
    // the way it expects to.
    const roles = ['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'];
    const groups = await Promise.all(
      roles.map(async (role) => {
        const members = await this.membersForRole(tenantId, role);
        return this.toScimRoleGroup(role, members);
      }),
    );
    return {
      schemas: [SCHEMA_LIST],
      totalResults: groups.length,
      itemsPerPage: groups.length,
      startIndex: 1,
      Resources: groups,
    };
  }

  async getGroup(tenantId: string, groupId: string): Promise<ScimGroup> {
    if (!groupId.startsWith('role:')) throw new NotFoundException('group not found');
    const role = groupId.slice('role:'.length).toUpperCase();
    if (!['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'].includes(role)) {
      throw new NotFoundException('group not found');
    }
    const members = await this.membersForRole(tenantId, role);
    return this.toScimRoleGroup(role, members);
  }

  async patchGroup(
    tenantId: string,
    groupId: string,
    ops: Array<{ op: string; path?: string; value?: unknown }>,
  ): Promise<ScimGroup> {
    if (!groupId.startsWith('role:')) throw new NotFoundException('group not found');
    const role = groupId.slice('role:'.length).toUpperCase();
    for (const op of ops) {
      const verb = op.op.toLowerCase();
      if (verb === 'add' && (op.path === 'members' || !op.path)) {
        const list = Array.isArray(op.value) ? op.value : [op.value];
        for (const m of list) {
          const userId = (m as { value?: string }).value;
          if (!userId) continue;
          await this.upsertMember(tenantId, userId, role);
        }
      } else if (verb === 'remove' && op.path?.startsWith('members[')) {
        const m = /value\s+eq\s+"([^"]+)"/.exec(op.path);
        if (m) {
          await this.prisma.$executeRawUnsafe(
            `UPDATE tenant_members SET role = 'VIEWER', updated_at = now()
             WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
            tenantId, m[1],
          );
        }
      } else if (verb === 'replace' && op.path === 'members') {
        const list = Array.isArray(op.value) ? op.value : [];
        // Replace = demote everyone currently in this role, then promote the new list.
        await this.prisma.$executeRawUnsafe(
          `UPDATE tenant_members SET role = 'VIEWER', updated_at = now()
           WHERE tenant_id = $1::uuid AND role = $2`,
          tenantId, role,
        );
        for (const m of list) {
          const userId = (m as { value?: string }).value;
          if (!userId) continue;
          await this.upsertMember(tenantId, userId, role);
        }
      }
    }
    return this.getGroup(tenantId, groupId);
  }

  // ---------- Service-discovery endpoints --------------------------------

  schemas() {
    return {
      schemas: [SCHEMA_LIST],
      totalResults: 2,
      Resources: [{ id: SCHEMA_USER, name: 'User' }, { id: SCHEMA_GROUP, name: 'Group' }],
    };
  }

  resourceTypes() {
    return {
      schemas: [SCHEMA_LIST],
      totalResults: 2,
      Resources: [
        { id: 'User', name: 'User', endpoint: '/Users', schema: SCHEMA_USER },
        { id: 'Group', name: 'Group', endpoint: '/Groups', schema: SCHEMA_GROUP },
      ],
    };
  }

  serviceProviderConfig() {
    return {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          name: 'OAuth Bearer Token',
          description: 'Authentication via tenant-scoped SCIM bearer token',
          type: 'oauthbearertoken',
        },
      ],
    };
  }

  // ---------- Internals --------------------------------------------------

  private async deactivate(tenantId: string, userId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_members SET accepted_at = NULL, role = 'VIEWER', updated_at = now()
       WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
      tenantId, userId,
    );
    // Realtime hub's session sweeper (separate worker) reads this flag
    // and disconnects every active socket for the user within ~30s.
  }

  private async reactivate(tenantId: string, userId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_members (tenant_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, 'VIEWER', now())
       ON CONFLICT (tenant_id, user_id) DO UPDATE
         SET accepted_at = now(), updated_at = now()`,
      tenantId, userId,
    );
  }

  private async upsertMember(tenantId: string, userId: string, role: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_members (tenant_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, $3, now())
       ON CONFLICT (tenant_id, user_id) DO UPDATE
         SET role = EXCLUDED.role, updated_at = now()`,
      tenantId, userId, role,
    );
  }

  private async membersForRole(tenantId: string, role: string): Promise<RoleMemberRow[]> {
    return this.prisma.$queryRawUnsafe<RoleMemberRow[]>(
      `SELECT u.id AS user_id, u.email
       FROM tenant_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.tenant_id = $1::uuid AND tm.role = $2 AND tm.accepted_at IS NOT NULL`,
      tenantId, role,
    );
  }

  private toScimUser(u: UserRow): ScimUser {
    const [given, family] = splitName(u.full_name);
    return {
      schemas: [SCHEMA_USER],
      id: u.id,
      userName: u.email,
      displayName: u.full_name ?? u.email,
      name: {
        givenName: given || undefined,
        familyName: family || undefined,
      },
      emails: [{ value: u.email, primary: true, type: 'work' }],
      active: true,
      meta: {
        resourceType: 'User',
        created: u.created_at.toISOString(),
        lastModified: u.updated_at.toISOString(),
      },
    };
  }

  private toScimRoleGroup(role: string, members: RoleMemberRow[]): ScimGroup {
    return {
      schemas: [SCHEMA_GROUP],
      id: `role:${role}`,
      displayName: role,
      members: members.map((m) => ({ value: m.user_id, display: m.email, type: 'User' })),
      meta: {
        resourceType: 'Group',
        created: new Date(0).toISOString(),
        lastModified: new Date().toISOString(),
      },
    };
  }
}

// Tiny SCIM filter parser. Real implementations (Okta, Entra, etc) only
// hit a handful of paths: `userName eq "x"`, `externalId eq "x"`,
// `emails.value eq "x"`. We support those + return everything for
// anything richer.
function parseFilter(
  filter: string | undefined,
  attrs: string[],
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!filter) return out;
  for (const attr of attrs) {
    const re = new RegExp(`${attr.replace(/\./g, '\\.')}\\s+eq\\s+"([^"]+)"`, 'i');
    const m = re.exec(filter);
    if (m) {
      const key = attr.includes('.') ? attr.split('.')[0]! : attr;
      out[key] = m[1];
    }
  }
  return out;
}

function splitName(fullName: string | null): [string, string] {
  if (!fullName) return ['', ''];
  const trimmed = fullName.trim();
  const idx = trimmed.indexOf(' ');
  if (idx < 0) return [trimmed, ''];
  return [trimmed.slice(0, idx), trimmed.slice(idx + 1).trim()];
}

function joinName(given: string | undefined, family: string | undefined): string | null {
  const joined = [given, family].filter((s) => s && s.trim().length > 0).join(' ').trim();
  return joined.length > 0 ? joined : null;
}

void crypto;        // surface kept for future signed-token issuance
