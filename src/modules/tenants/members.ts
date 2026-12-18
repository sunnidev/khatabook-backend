import type { Database } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import { isSubset, OWNER_ROLE_NAME, type TenantPermissionCode } from '../permissions/catalog.ts';
import {
  auditSuccess,
  DeniedActionError,
  enforceOffsetBudget,
  inAuthorizedTenant,
  loadMembershipAuthority,
  loadRolePermissions,
} from './context.ts';

export interface MemberDto {
  id: string;
  userId: string;
  email: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  version: number;
  roles: { id: string; name: string }[];
}

export async function listMembers(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    sortBy: 'status' | 'id';
    sortOrder: 'asc' | 'desc';
    status?: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | undefined;
    search?: string | undefined;
  },
): Promise<{ items: MemberDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['staff.read'],
    { resource: 'MEMBERSHIP', resourceId: tenantId },
    async (tx) => {
      const emails = await tx.memberEmails();
      let matchingUserIds: string[] | undefined;
      if (query.search !== undefined) {
        const needle = query.search.trim().toLowerCase();
        matchingUserIds = [...emails.entries()]
          .filter(([, mail]) => mail.toLowerCase().includes(needle))
          .map(([uid]) => uid);
        if (!matchingUserIds.length) return { items: [], total: 0 };
      }
      const where = {
        tenantId,
        ...(query.status ? { status: query.status } : {}),
        ...(matchingUserIds ? { userId: { in: matchingUserIds } } : {}),
      };
      const orderBy =
        query.sortBy === 'id'
          ? [{ id: query.sortOrder }]
          : [{ status: query.sortOrder }, { id: 'asc' as const }];
      const [total, rows] = await Promise.all([
        tx.membership.count({ where }),
        tx.membership.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            userId: true,
            status: true,
            version: true,
            roleAssignmentAsMembership: {
              where: { tenantId },
              select: { role: { select: { id: true, name: true, archivedAt: true } } },
            },
          },
        }),
      ]);
      const items: MemberDto[] = rows.map((row) => ({
        id: row.id,
        userId: row.userId,
        email: emails.get(row.userId) ?? '',
        status: row.status,
        version: row.version,
        roles: row.roleAssignmentAsMembership
          .filter((a) => a.role.archivedAt === null)
          .map((a) => ({ id: a.role.id, name: a.role.name }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      }));
      return { items, total };
    },
  );
}

export async function getMember(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  memberId: string,
): Promise<MemberDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['staff.read'],
    { resource: 'MEMBERSHIP', resourceId: memberId },
    async (tx) => {
      const row = await tx.membership.findUnique({
        where: { tenantId_id: { tenantId, id: memberId } },
        select: {
          id: true,
          userId: true,
          status: true,
          version: true,
          roleAssignmentAsMembership: {
            where: { tenantId },
            select: { role: { select: { id: true, name: true, archivedAt: true } } },
          },
        },
      });
      if (!row) throw new ApplicationError(404);
      const emails = await tx.memberEmails();
      return {
        id: row.id,
        userId: row.userId,
        email: emails.get(row.userId) ?? '',
        status: row.status,
        version: row.version,
        roles: row.roleAssignmentAsMembership
          .filter((a) => a.role.archivedAt === null)
          .map((a) => ({ id: a.role.id, name: a.role.name }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      };
    },
  );
}

export async function updateMember(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  memberId: string,
  input: {
    status?: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | undefined;
    roleIds?: string[] | undefined;
    version: number;
  },
): Promise<MemberDto> {
  if (input.status === undefined && input.roleIds === undefined) throw new ApplicationError(400);
  const required: TenantPermissionCode[] = [];
  if (input.roleIds !== undefined) required.push('staff.manage');
  if (input.status !== undefined) required.push('staff.suspend');

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    required,
    { lock: true, retry: true, resource: 'MEMBERSHIP', resourceId: memberId },
    async (tx, initialCtx) => {
      if (memberId === initialCtx.membershipId) {
        throw new DeniedActionError(403, {
          membershipId: initialCtx.membershipId,
          action: 'SELF_MEMBERSHIP_MUTATION_DENIED',
          resource: 'MEMBERSHIP',
          resourceId: memberId,
        });
      }
      // Lock memberships in sorted ID order + all active owners to prevent deadlocks & races.
      const ownerIds = await tx.lockActiveOwners();
      const locked = await tx.lockMemberships([initialCtx.membershipId, memberId, ...ownerIds]);
      const actor = locked.find((m) => m.id === initialCtx.membershipId);
      const target = locked.find((m) => m.id === memberId);
      if (!actor || actor.status !== 'ACTIVE') {
        throw new DeniedActionError(403, {
          membershipId: initialCtx.membershipId,
          action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
          resource: 'MEMBERSHIP',
          resourceId: memberId,
        });
      }
      if (!target) throw new ApplicationError(404);
      if (target.version !== input.version) throw new ApplicationError(409);

      // Recheck actor and target authority after locking.
      const actorAuth = await loadMembershipAuthority(tx, tenantId, actor.id);
      for (const perm of required) {
        if (!actorAuth.permissions.has(perm)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'AUTHORIZATION_DENIED',
            resource: 'MEMBERSHIP',
            resourceId: memberId,
          });
        }
      }
      const targetAuth = await loadMembershipAuthority(tx, tenantId, target.id);
      if (targetAuth.isOwner && !actorAuth.isOwner) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'OWNER_MODIFICATION_DENIED',
          resource: 'MEMBERSHIP',
          resourceId: memberId,
        });
      }

      if (target.status === 'REVOKED' && input.status !== undefined && input.status !== 'REVOKED') {
        throw new ApplicationError(409);
      }

      const nextStatus = input.status ?? target.status;
      if (
        targetAuth.isOwner &&
        target.status === 'ACTIVE' &&
        (nextStatus === 'SUSPENDED' || nextStatus === 'REVOKED')
      ) {
        const activeOwnerCount = ownerIds.filter(
          (id) => locked.find((m) => m.id === id)?.status === 'ACTIVE',
        ).length;
        if (activeOwnerCount <= 1) {
          throw new DeniedActionError(409, {
            membershipId: actor.id,
            action: 'LAST_OWNER_PROTECTION_TRIGGERED',
            resource: 'MEMBERSHIP',
            resourceId: memberId,
          });
        }
      }

      let rolesChanged = false;
      let addedCount = 0;
      let removedCount = 0;
      if (input.roleIds !== undefined) {
        if (target.status === 'REVOKED') throw new ApplicationError(409);
        const requestedIds = [...new Set(input.roleIds)].sort();
        const existingRoleIds = targetAuth.roles.map((r) => r.id).sort();
        const lockedRoles = await tx.lockRoles(
          requestedIds.length ? [...requestedIds, ...existingRoleIds] : existingRoleIds,
        );
        const roleById = new Map(lockedRoles.map((r) => [r.id, r]));
        for (const rid of requestedIds) {
          const role = roleById.get(rid);
          if (!role || role.archived_at !== null) throw new ApplicationError(400);
        }
        const hadOwner = targetAuth.roles.some((r) => r.name === OWNER_ROLE_NAME);
        const wantsOwner = requestedIds.some((rid) => roleById.get(rid)?.name === OWNER_ROLE_NAME);
        // Prevent assigning or removing Business Owner via generic PATCH /members (D-029/D-031).
        if (hadOwner !== wantsOwner) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'OWNER_ROLE_ASSIGNMENT_DENIED',
            resource: 'MEMBERSHIP',
            resourceId: memberId,
          });
        }
        // Check delegation ceiling against the combined union of all requested role permissions.
        const combinedPerms = await loadRolePermissions(tx, tenantId, requestedIds);
        if (!isSubset(combinedPerms, actorAuth.permissions)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'PRIVILEGE_ESCALATION_DENIED',
            resource: 'MEMBERSHIP',
            resourceId: memberId,
          });
        }
        const existingSet = new Set(existingRoleIds);
        const requestedSet = new Set(requestedIds);
        const toAdd = requestedIds.filter((id) => !existingSet.has(id));
        const toRemove = existingRoleIds.filter((id) => !requestedSet.has(id));
        addedCount = toAdd.length;
        removedCount = toRemove.length;
        rolesChanged = addedCount > 0 || removedCount > 0;
        if (rolesChanged) {
          if (toRemove.length) {
            await tx.roleAssignment.deleteMany({
              where: { tenantId, membershipId: target.id, roleId: { in: toRemove } },
            });
          }
          if (toAdd.length) {
            await tx.roleAssignment.createMany({
              data: toAdd.map((roleId) => ({ tenantId, membershipId: target.id, roleId })),
            });
          }
        }
      }

      const statusChanged = nextStatus !== target.status;
      let nextVersion = target.version;
      if (statusChanged || rolesChanged) {
        nextVersion = target.version + 1;
        await tx.membership.update({
          where: { tenantId_id: { tenantId, id: target.id } },
          data: { status: nextStatus, version: nextVersion },
          select: { id: true },
        });
        if (statusChanged) {
          const action =
            nextStatus === 'SUSPENDED'
              ? 'MEMBERSHIP_SUSPENDED'
              : nextStatus === 'REVOKED'
                ? 'MEMBERSHIP_REVOKED'
                : 'MEMBERSHIP_ACTIVATED';
          await auditSuccess(tx, tenantId, actor.id, requestId, action, 'MEMBERSHIP', target.id);
        }
        if (addedCount > 0) {
          await auditSuccess(
            tx,
            tenantId,
            actor.id,
            requestId,
            'ROLE_ASSIGNED',
            'MEMBERSHIP',
            target.id,
          );
        }
        if (removedCount > 0) {
          await auditSuccess(
            tx,
            tenantId,
            actor.id,
            requestId,
            'ROLE_REMOVED',
            'MEMBERSHIP',
            target.id,
          );
        }
      }

      const updatedAuth = await loadMembershipAuthority(tx, tenantId, target.id);
      const emails = await tx.memberEmails();
      return {
        id: target.id,
        userId: target.user_id,
        email: emails.get(target.user_id) ?? '',
        status: nextStatus,
        version: nextVersion,
        roles: updatedAuth.roles.map((r) => ({ id: r.id, name: r.name })),
      };
    },
  );
}
