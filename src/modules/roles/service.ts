import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { isUniqueViolation } from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  ACTIVE_PERMISSION_SET,
  ACTIVE_TENANT_PERMISSIONS,
  isOwnerRoleName,
  isSubset,
  isSystemRoleName,
} from '../permissions/catalog.ts';
import {
  auditSuccess,
  canonicalFingerprint,
  DeniedActionError,
  enforceOffsetBudget,
  inAuthorizedTenant,
  loadMembershipAuthority,
} from '../tenants/context.ts';

export interface RoleDto {
  id: string;
  name: string;
  system: boolean;
  archivedAt: string | null;
  permissions: string[];
}

export interface PermissionDto {
  code: string;
  scope: 'TENANT';
  category: string;
  description: string;
  delegation: string;
  delegableByCaller: boolean;
}

async function fetchRoleDto(
  tx: TenantTransaction,
  tenantId: string,
  roleId: string,
): Promise<RoleDto> {
  const row = await tx.tenantRole.findUnique({
    where: { tenantId_id: { tenantId, id: roleId } },
    select: {
      id: true,
      name: true,
      archivedAt: true,
      tenantGrantAsRole: {
        where: { tenantId, scope: 'TENANT' },
        select: { permission: { select: { code: true } } },
      },
    },
  });
  if (!row) throw new ApplicationError(404);
  return {
    id: row.id,
    name: row.name,
    system: isSystemRoleName(row.name),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    permissions: row.tenantGrantAsRole
      .map((g) => g.permission.code)
      .filter((c) => ACTIVE_PERMISSION_SET.has(c))
      .sort(),
  };
}

export async function listRoles(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    sortBy: 'name' | 'id';
    sortOrder: 'asc' | 'desc';
    includeArchived: boolean;
  },
): Promise<{ items: RoleDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['roles.read'],
    { resource: 'ROLE', resourceId: tenantId },
    async (tx) => {
      const where = {
        tenantId,
        ...(query.includeArchived ? {} : { archivedAt: null }),
      };
      const orderBy =
        query.sortBy === 'id'
          ? [{ id: query.sortOrder }]
          : [{ name: query.sortOrder }, { id: 'asc' as const }];
      const [total, rows] = await Promise.all([
        tx.tenantRole.count({ where }),
        tx.tenantRole.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            name: true,
            archivedAt: true,
            tenantGrantAsRole: {
              where: { tenantId, scope: 'TENANT' },
              select: { permission: { select: { code: true } } },
            },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          system: isSystemRoleName(row.name),
          archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
          permissions: row.tenantGrantAsRole
            .map((g) => g.permission.code)
            .filter((c) => ACTIVE_PERMISSION_SET.has(c))
            .sort(),
        })),
      };
    },
  );
}

export async function listPermissions(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
): Promise<PermissionDto[]> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['roles.read'],
    { resource: 'PERMISSION', resourceId: tenantId },
    async (tx, ctx) => {
      const seeded = new Set((await tx.tenantPermissions()).map((p) => p.code));
      return ACTIVE_TENANT_PERMISSIONS.filter((p) => seeded.has(p.code)).map((p) => ({
        code: p.code,
        scope: 'TENANT',
        category: p.category,
        description: p.description,
        delegation: p.delegation,
        delegableByCaller: ctx.permissions.has(p.code),
      }));
    },
  );
}

export async function createRole(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { name: string; permissions: string[] },
): Promise<{ role: RoleDto; replayed: boolean }> {
  const perms = [...new Set(input.permissions)].sort();
  for (const code of perms) if (!ACTIVE_PERMISSION_SET.has(code)) throw new ApplicationError(400);
  const fingerprint = canonicalFingerprint({ name: input.name, permissions: perms });

  const attempt = () =>
    inAuthorizedTenant(
      db,
      tenantId,
      principal,
      requestId,
      ['roles.manage'],
      { lock: true, retry: true, resource: 'ROLE', resourceId: tenantId },
      async (tx, initialCtx) => {
        const [actor] = await tx.lockMemberships([initialCtx.membershipId]);
        if (!actor || actor.status !== 'ACTIVE') {
          throw new DeniedActionError(403, {
            membershipId: initialCtx.membershipId,
            action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
            resource: 'ROLE',
            resourceId: tenantId,
          });
        }
        const actorAuth = await loadMembershipAuthority(tx, tenantId, actor.id);
        if (!actorAuth.permissions.has('roles.manage')) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'AUTHORIZATION_DENIED',
            resource: 'ROLE',
            resourceId: tenantId,
          });
        }
        if (isOwnerRoleName(input.name)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'OWNER_ROLE_MUTATION_DENIED',
            resource: 'ROLE',
            resourceId: tenantId,
          });
        }
        const existingIntent = await tx.operationIntent.findUnique({
          where: {
            tenantId_actorId_action_clientKey: {
              tenantId,
              actorId: actor.id,
              action: 'roles.create',
              clientKey,
            },
          },
          select: { id: true, fingerprint: true },
        });
        if (existingIntent) {
          if (existingIntent.fingerprint !== fingerprint) throw new ApplicationError(409);
          const ev = await tx.auditEvent.findFirst({
            where: { tenantId, intentId: existingIntent.id, outcome: 'SUCCESS' },
            select: { resourceId: true },
          });
          if (!ev) throw new ApplicationError(409);
          return { role: await fetchRoleDto(tx, tenantId, ev.resourceId), replayed: true };
        }
        if (!isSubset(perms, actorAuth.permissions)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'PRIVILEGE_ESCALATION_DENIED',
            resource: 'ROLE',
            resourceId: tenantId,
          });
        }
        const catalog = await tx.tenantPermissions();
        const idByCode = new Map(catalog.map((p) => [p.code, p.id]));
        for (const code of perms) if (!idByCode.has(code)) throw new ApplicationError(400);
        const now = await tx.now();
        const intent = await tx.insertOperationIntent({
          actorId: actor.id,
          action: 'roles.create',
          clientKey,
          fingerprint,
          completedAt: now,
        });
        const role = await tx.tenantRole.create({
          data: { tenantId, name: input.name },
          select: { id: true },
        });
        const grantRows = perms.map((code) => {
          const permissionId = idByCode.get(code);
          if (!permissionId) throw new ApplicationError(400);
          return { tenantId, roleId: role.id, permissionId, scope: 'TENANT' as const };
        });
        if (grantRows.length) {
          await tx.tenantGrant.createMany({ data: grantRows });
        }
        await auditSuccess(
          tx,
          tenantId,
          actor.id,
          requestId,
          'ROLE_CREATED',
          'ROLE',
          role.id,
          intent.id,
        );
        return { role: await fetchRoleDto(tx, tenantId, role.id), replayed: false };
      },
    );

  try {
    return await attempt();
  } catch (error) {
    if (error instanceof ApplicationError && error.status === 409) {
      // Check whether a concurrent winner committed the same operation intent.
      return inAuthorizedTenant(
        db,
        tenantId,
        principal,
        requestId,
        ['roles.manage'],
        { resource: 'ROLE', resourceId: tenantId },
        async (tx, ctx) => {
          const existing = await tx.operationIntent.findUnique({
            where: {
              tenantId_actorId_action_clientKey: {
                tenantId,
                actorId: ctx.membershipId,
                action: 'roles.create',
                clientKey,
              },
            },
            select: { id: true, fingerprint: true },
          });
          if (!existing || existing.fingerprint !== fingerprint) throw error;
          const ev = await tx.auditEvent.findFirst({
            where: { tenantId, intentId: existing.id, outcome: 'SUCCESS' },
            select: { resourceId: true },
          });
          if (!ev) throw error;
          return { role: await fetchRoleDto(tx, tenantId, ev.resourceId), replayed: true };
        },
      );
    }
    throw isUniqueViolation(error) ? new ApplicationError(409) : error;
  }
}

export async function updateRole(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  roleId: string,
  input: {
    name?: string | undefined;
    permissions?: string[] | undefined;
    archive?: boolean | undefined;
  },
): Promise<RoleDto> {
  if (input.name === undefined && input.permissions === undefined && input.archive === undefined) {
    throw new ApplicationError(400);
  }
  const perms =
    input.permissions !== undefined ? [...new Set(input.permissions)].sort() : undefined;
  if (perms) {
    for (const code of perms) if (!ACTIVE_PERMISSION_SET.has(code)) throw new ApplicationError(400);
  }

  // Optional Schema Decision A: no version column on tenant_roles; Serializable + FOR UPDATE + retry.
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['roles.manage'],
    { lock: true, retry: true, resource: 'ROLE', resourceId: roleId },
    async (tx, initialCtx) => {
      const [actor] = await tx.lockMemberships([initialCtx.membershipId]);
      if (!actor || actor.status !== 'ACTIVE') {
        throw new DeniedActionError(403, {
          membershipId: initialCtx.membershipId,
          action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      const [role] = await tx.lockRoles([roleId]);
      if (!role) throw new ApplicationError(404);
      if (isOwnerRoleName(role.name)) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'OWNER_ROLE_MUTATION_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      const actorAuth = await loadMembershipAuthority(tx, tenantId, actor.id);
      if (!actorAuth.permissions.has('roles.manage')) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'AUTHORIZATION_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      // Also prevent editing a role whose existing permissions exceed the actor's ceiling.
      const existingGrants = await tx.tenantGrant.findMany({
        where: { tenantId, roleId, scope: 'TENANT' },
        select: { permission: { select: { code: true } } },
      });
      const existingCodes = existingGrants.map((g) => g.permission.code);
      if (!isSubset(existingCodes, actorAuth.permissions)) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'PRIVILEGE_ESCALATION_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      if (input.name !== undefined && isOwnerRoleName(input.name)) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'OWNER_ROLE_MUTATION_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      if (input.name !== undefined && isSystemRoleName(role.name) && input.name !== role.name) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'SYSTEM_ROLE_MUTATION_DENIED',
          resource: 'ROLE',
          resourceId: roleId,
        });
      }
      if (input.archive === true) {
        if (isSystemRoleName(role.name)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'SYSTEM_ROLE_MUTATION_DENIED',
            resource: 'ROLE',
            resourceId: roleId,
          });
        }
        const activeAssignments = await tx.roleAssignment.count({
          where: { tenantId, roleId, membership: { status: { in: ['ACTIVE', 'SUSPENDED'] } } },
        });
        if (activeAssignments > 0) throw new ApplicationError(409);
      }
      if (perms !== undefined) {
        if (!isSubset(perms, actorAuth.permissions)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'PRIVILEGE_ESCALATION_DENIED',
            resource: 'ROLE',
            resourceId: roleId,
          });
        }
        if (role.archived_at !== null && input.archive !== false) throw new ApplicationError(409);
        const catalog = await tx.tenantPermissions();
        const idByCode = new Map(catalog.map((p) => [p.code, p.id]));
        const grantRows = perms.map((code) => {
          const permissionId = idByCode.get(code);
          if (!permissionId) throw new ApplicationError(400);
          return { tenantId, roleId, permissionId, scope: 'TENANT' as const };
        });
        await tx.tenantGrant.deleteMany({ where: { tenantId, roleId } });
        if (grantRows.length) {
          await tx.tenantGrant.createMany({ data: grantRows });
        }
        await auditSuccess(
          tx,
          tenantId,
          actor.id,
          requestId,
          'ROLE_PERMISSIONS_CHANGED',
          'ROLE',
          roleId,
        );
      }
      const now = await tx.now();
      const nextArchivedAt =
        input.archive === true
          ? (role.archived_at ?? now)
          : input.archive === false
            ? null
            : role.archived_at;
      if (input.name !== undefined || input.archive !== undefined) {
        await tx.tenantRole.update({
          where: { tenantId_id: { tenantId, id: roleId } },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.archive !== undefined ? { archivedAt: nextArchivedAt } : {}),
          },
          select: { id: true },
        });
        await auditSuccess(
          tx,
          tenantId,
          actor.id,
          requestId,
          input.archive === true ? 'ROLE_ARCHIVED' : 'ROLE_UPDATED',
          'ROLE',
          roleId,
        );
      }
      return fetchRoleDto(tx, tenantId, roleId);
    },
  );
}
