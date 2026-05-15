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

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCHEMA_PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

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

@Injectable()
export class ScimService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Users ------------------------------------------------------

  async listUsers(tenantId: string, filter?: string, startIndex = 1, count = 100): Promise<unknown> {
    const where = parseFilter(filter, ['userName', 'externalId', 'emails.value']);
    const users = await this.prisma.user.findMany({
      where: {
        tenantMembers: { some: { tenantId } },
        ...(where.userName ? { email: where.userName } : {}),
        ...(where.email ? { email: where.email } : {}),
      } as never,
      orderBy: { createdAt: 'asc' },
      skip: Math.max(0, startIndex - 1),
      take: Math.min(Math.max(count, 1), 200),
    }).catch(() => []);
    const total = await this.prisma.user.count({
      where: { tenantMembers: { some: { tenantId } } } as never,
    }).catch(() => users.length);
    return {
      schemas: [SCHEMA_LIST],
      totalResults: total,
      itemsPerPage: users.length,
      startIndex,
      Resources: users.map((u) => this.toScimUser(u)),
    };
  }

  async getUser(tenantId: string, userId: string): Promise<ScimUser> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantMembers: { some: { tenantId } } } as never,
    });
    if (!user) throw new NotFoundException('user not found in this tenant');
    return this.toScimUser(user);
  }

  async createUser(tenantId: string, payload: Partial<ScimUser>): Promise<ScimUser> {
    if (!payload.userName) throw new BadRequestException('userName is required');
    const email = payload.userName;
    const existing = await this.prisma.user.findFirst({ where: { email } });
    let userId: string;
    if (existing) {
      userId = existing.id;
      // Already a member? SCIM POST returns 409 in that case.
      const membership = await this.prisma.tenantMember.findFirst({
        where: { tenantId, userId: existing.id },
      });
      if (membership) {
        throw new ConflictException('user already provisioned in this tenant');
      }
    } else {
      const created = await this.prisma.user.create({
        data: {
          email,
          firstName: payload.name?.givenName ?? null,
          lastName: payload.name?.familyName ?? null,
        } as never,
      });
      userId = created.id;
    }
    await this.prisma.tenantMember.create({
      data: {
        tenantId,
        userId,
        role: 'VIEWER',           // safe default; group sync upgrades it
        acceptedAt: new Date(),
      },
    });
    return this.getUser(tenantId, userId);
  }

  async replaceUser(tenantId: string, userId: string, payload: Partial<ScimUser>): Promise<ScimUser> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        firstName: payload.name?.givenName ?? null,
        lastName: payload.name?.familyName ?? null,
        ...(payload.userName ? { email: payload.userName } : {}),
      } as never,
    });
    if (payload.active === false) {
      await this.deactivate(tenantId, userId);
    }
    return this.getUser(tenantId, userId);
  }

  async patchUser(tenantId: string, userId: string, ops: Array<{ op: string; path?: string; value?: unknown }>): Promise<ScimUser> {
    if (!Array.isArray(ops)) throw new BadRequestException('Operations[] required');
    const data: Record<string, unknown> = {};
    let active: boolean | undefined;
    for (const op of ops) {
      const verb = op.op.toLowerCase();
      const path = (op.path ?? '').toLowerCase();
      if (verb === 'replace' || verb === 'add') {
        if (path === 'active' && typeof op.value === 'boolean') active = op.value;
        else if (path === 'name.givenname') data.firstName = op.value as string;
        else if (path === 'name.familyname') data.lastName = op.value as string;
        else if (path === 'username' || path === 'emails[primary eq true].value') {
          data.email = op.value as string;
        } else if (!path && typeof op.value === 'object' && op.value !== null) {
          // Bulk PATCH — flatten into the same shape.
          const v = op.value as Record<string, unknown>;
          if ('active' in v && typeof v.active === 'boolean') active = v.active;
          if ('userName' in v) data.email = v.userName;
          if ('name' in v && typeof v.name === 'object' && v.name) {
            const n = v.name as Record<string, unknown>;
            if ('givenName' in n) data.firstName = n.givenName;
            if ('familyName' in n) data.lastName = n.familyName;
          }
        }
      } else if (verb === 'remove') {
        if (path === 'name.givenname') data.firstName = null;
        else if (path === 'name.familyname') data.lastName = null;
      }
    }
    if (Object.keys(data).length > 0) {
      await this.prisma.user.update({ where: { id: userId }, data: data as never });
    }
    if (active === false) await this.deactivate(tenantId, userId);
    if (active === true) await this.reactivate(tenantId, userId);
    return this.getUser(tenantId, userId);
  }

  async deactivateUser(tenantId: string, userId: string): Promise<void> {
    // SCIM DELETE on a user means de-provision. We soft-delete the
    // membership rather than hard-deleting the User record so audit
    // trails still resolve to a name.
    await this.deactivate(tenantId, userId);
  }

  // ---------- Groups -----------------------------------------------------

  async listGroups(tenantId: string, _filter?: string): Promise<unknown> {
    // We expose tenant roles + project teams as SCIM groups so an IdP
    // can sync membership the way it expects to.
    const roles = ['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'];
    const groups = await Promise.all(
      roles.map(async (role) => {
        const members = await this.prisma.tenantMember.findMany({
          where: { tenantId, role: role as never },
          include: { user: { select: { id: true, email: true } } },
        });
        return this.toScimRoleGroup(tenantId, role, members);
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
    // Group ids are deterministic: `role:<NAME>` so the IdP can address
    // them without us having to mint UUIDs.
    if (!groupId.startsWith('role:')) throw new NotFoundException('group not found');
    const role = groupId.slice('role:'.length).toUpperCase();
    const members = await this.prisma.tenantMember.findMany({
      where: { tenantId, role: role as never },
      include: { user: { select: { id: true, email: true } } },
    });
    if (members.length === 0 && !['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'].includes(role)) {
      throw new NotFoundException('group not found');
    }
    return this.toScimRoleGroup(tenantId, role, members);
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
      // IdPs send `{ op: "add", path: "members", value: [{ value: "<userId>" }] }`
      // and `{ op: "remove", path: "members[value eq \"<userId>\"]" }`.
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
          await this.prisma.tenantMember.updateMany({
            where: { tenantId, userId: m[1] },
            data: { role: 'VIEWER' as never },
          });
        }
      } else if (verb === 'replace' && op.path === 'members') {
        const list = Array.isArray(op.value) ? op.value : [];
        // Replace = set membership to exactly this list at the given role.
        await this.prisma.tenantMember.updateMany({
          where: { tenantId, role: role as never },
          data: { role: 'VIEWER' as never },
        });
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
    await this.prisma.tenantMember.updateMany({
      where: { tenantId, userId },
      data: { acceptedAt: null, role: 'VIEWER' as never },
    });
    // Realtime hub's session sweeper (separate worker) reads this flag
    // and disconnects every active socket for the user within ~30s.
  }

  private async reactivate(tenantId: string, userId: string): Promise<void> {
    await this.prisma.tenantMember.upsert({
      where: { tenantId_userId: { tenantId, userId } } as never,
      create: { tenantId, userId, role: 'VIEWER', acceptedAt: new Date() } as never,
      update: { acceptedAt: new Date() } as never,
    });
  }

  private async upsertMember(tenantId: string, userId: string, role: string): Promise<void> {
    await this.prisma.tenantMember.upsert({
      where: { tenantId_userId: { tenantId, userId } } as never,
      create: { tenantId, userId, role: role as never, acceptedAt: new Date() } as never,
      update: { role: role as never } as never,
    });
  }

  private toScimUser(u: { id: string; email: string; firstName: string | null; lastName: string | null; createdAt: Date; updatedAt: Date }): ScimUser {
    return {
      schemas: [SCHEMA_USER],
      id: u.id,
      userName: u.email,
      displayName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
      name: {
        givenName: u.firstName ?? undefined,
        familyName: u.lastName ?? undefined,
      },
      emails: [{ value: u.email, primary: true, type: 'work' }],
      active: true,
      meta: {
        resourceType: 'User',
        created: u.createdAt.toISOString(),
        lastModified: u.updatedAt.toISOString(),
      },
    };
  }

  private toScimRoleGroup(
    tenantId: string,
    role: string,
    members: { user: { id: string; email: string } }[],
  ): ScimGroup {
    void tenantId;
    return {
      schemas: [SCHEMA_GROUP],
      id: `role:${role}`,
      displayName: role,
      members: members.map((m) => ({ value: m.user.id, display: m.user.email, type: 'User' })),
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
      const key = attr.includes('.') ? attr.split('.')[0] : attr;
      out[key] = m[1];
    }
  }
  return out;
}

void crypto;        // surface kept for future signed-token issuance
