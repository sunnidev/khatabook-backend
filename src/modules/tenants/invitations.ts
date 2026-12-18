import type { AuthConfig } from '../../config/auth.ts';
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { databaseError } from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { Notice } from '../auth/mail.ts';
import type { AuthGateway, AuthPrincipal } from '../auth/routes.ts';
import { isOwnerRoleName, isSubset } from '../permissions/catalog.ts';
import {
  auditSuccess,
  canonicalFingerprint,
  DeniedActionError,
  enforceOffsetBudget,
  inAuthorizedTenant,
  loadMembershipAuthority,
  loadRolePermissions,
  recordDenialAudit,
  withSerializableRetry,
} from './context.ts';

export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';

export interface InvitationDto {
  id: string;
  email: string;
  roleId: string;
  roleName: string;
  invitedById: string | null;
  status: InvitationStatus;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}

export interface AcceptInvitationDto {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  membershipId: string;
  membershipStatus: 'ACTIVE';
  roles: { id: string; name: string }[];
}

export function deriveInvitationStatus(
  inv: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now: Date,
): InvitationStatus {
  if (inv.acceptedAt !== null) return 'ACCEPTED';
  if (inv.revokedAt !== null) return 'REVOKED';
  if (inv.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return 'PENDING';
}

async function fetchInvitationDto(
  tx: TenantTransaction,
  tenantId: string,
  invitationId: string,
  now: Date,
): Promise<InvitationDto> {
  const row = await tx.invitation.findUnique({
    where: { tenantId_id: { tenantId, id: invitationId } },
    select: {
      id: true,
      email: true,
      roleId: true,
      invitedById: true,
      expiresAt: true,
      acceptedAt: true,
      revokedAt: true,
      role: { select: { name: true } },
    },
  });
  if (!row) throw new ApplicationError(404);
  return {
    id: row.id,
    email: row.email,
    roleId: row.roleId,
    roleName: row.role.name,
    invitedById: row.invitedById,
    status: deriveInvitationStatus(row, now),
    expiresAt: row.expiresAt.toISOString(),
    acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

export async function createInvitation(
  db: Database,
  auth: AuthGateway,
  config: AuthConfig,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { email: string; roleId: string },
): Promise<{ invitation: InvitationDto; replayed: boolean; notice?: Notice }> {
  const fingerprint = canonicalFingerprint({ email: input.email, roleId: input.roleId });

  const run = () =>
    inAuthorizedTenant(
      db,
      tenantId,
      principal,
      requestId,
      ['staff.invite'],
      { lock: true, retry: true, resource: 'INVITATION', resourceId: tenantId },
      async (tx, initialCtx) => {
        const [actor] = await tx.lockMemberships([initialCtx.membershipId]);
        if (!actor || actor.status !== 'ACTIVE') {
          throw new DeniedActionError(403, {
            membershipId: initialCtx.membershipId,
            action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
            resource: 'INVITATION',
            resourceId: tenantId,
          });
        }
        const actorAuth = await loadMembershipAuthority(tx, tenantId, actor.id);
        if (!actorAuth.permissions.has('staff.invite')) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'AUTHORIZATION_DENIED',
            resource: 'INVITATION',
            resourceId: tenantId,
          });
        }
        const now = await tx.now();
        const existingIntent = await tx.operationIntent.findUnique({
          where: {
            tenantId_actorId_action_clientKey: {
              tenantId,
              actorId: actor.id,
              action: 'staff.invite',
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
          return {
            invitation: await fetchInvitationDto(tx, tenantId, ev.resourceId, now),
            replayed: true,
          };
        }

        const [role] = await tx.lockRoles([input.roleId]);
        if (!role || role.archived_at !== null) throw new ApplicationError(404);
        if (isOwnerRoleName(role.name)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'OWNER_INVITATION_DENIED',
            resource: 'INVITATION',
            resourceId: tenantId,
          });
        }
        const rolePerms = await loadRolePermissions(tx, tenantId, [role.id]);
        if (!isSubset(rolePerms, actorAuth.permissions)) {
          throw new DeniedActionError(403, {
            membershipId: actor.id,
            action: 'PRIVILEGE_ESCALATION_DENIED',
            resource: 'INVITATION',
            resourceId: tenantId,
          });
        }

        // Check whether email already belongs to an ACTIVE or SUSPENDED member of this tenant.
        const emails = await tx.memberEmails();
        const existingUserId = [...emails.entries()].find(([, e]) => e === input.email)?.[0];
        if (existingUserId) {
          const existingMember = await tx.membership.findUnique({
            where: { tenantId_userId: { tenantId, userId: existingUserId } },
            select: { status: true },
          });
          if (existingMember && existingMember.status !== 'REVOKED') {
            throw new ApplicationError(409);
          }
        }

        // Retire any expired unaccepted/unrevoked rows so uq_invitation_pending never blocks permanently.
        await tx.retireExpiredInvitations(input.email);

        const activePending = await tx.invitation.findFirst({
          where: { tenantId, email: input.email, acceptedAt: null, revokedAt: null },
          select: { id: true },
        });
        if (activePending) throw new ApplicationError(409);

        const proof = auth.secret();
        const digest = auth.mac('invite', proof);
        const expiresAt = new Date(now.getTime() + config.TENANT_INVITE_SECONDS * 1000);
        const intent = await tx.insertOperationIntent({
          actorId: actor.id,
          action: 'staff.invite',
          clientKey,
          fingerprint,
          completedAt: now,
        });
        const created = await tx.invitation.create({
          data: {
            tenantId,
            roleId: role.id,
            email: input.email,
            digest,
            expiresAt,
            invitedById: actor.id, // Server-assigned strictly from verified principal membership.
          },
          select: { id: true },
        });
        await auditSuccess(
          tx,
          tenantId,
          actor.id,
          requestId,
          'INVITATION_CREATED',
          'INVITATION',
          created.id,
          intent.id,
        );
        return {
          invitation: await fetchInvitationDto(tx, tenantId, created.id, now),
          replayed: false,
          notice: { email: input.email, purpose: 'INVITE' as const, proof },
        };
      },
    );

  try {
    return await run();
  } catch (error) {
    if (error instanceof ApplicationError && error.status === 409) {
      return inAuthorizedTenant(
        db,
        tenantId,
        principal,
        requestId,
        ['staff.invite'],
        { resource: 'INVITATION', resourceId: tenantId },
        async (tx, ctx) => {
          const existing = await tx.operationIntent.findUnique({
            where: {
              tenantId_actorId_action_clientKey: {
                tenantId,
                actorId: ctx.membershipId,
                action: 'staff.invite',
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
          return {
            invitation: await fetchInvitationDto(tx, tenantId, ev.resourceId, await tx.now()),
            replayed: true,
          };
        },
      );
    }
    throw error;
  }
}

export async function listInvitations(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    sortBy: 'expiresAt' | 'email' | 'id';
    sortOrder: 'asc' | 'desc';
    status?: InvitationStatus | undefined;
  },
): Promise<{ items: InvitationDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['staff.invite'],
    { resource: 'INVITATION', resourceId: tenantId },
    async (tx) => {
      const now = await tx.now();
      const where = {
        tenantId,
        ...(query.status === 'ACCEPTED'
          ? { acceptedAt: { not: null } }
          : query.status === 'REVOKED'
            ? { acceptedAt: null, revokedAt: { not: null } }
            : query.status === 'EXPIRED'
              ? { acceptedAt: null, revokedAt: null, expiresAt: { lte: now } }
              : query.status === 'PENDING'
                ? { acceptedAt: null, revokedAt: null, expiresAt: { gt: now } }
                : {}),
      };
      const orderBy =
        query.sortBy === 'id'
          ? [{ id: query.sortOrder }]
          : [{ [query.sortBy]: query.sortOrder }, { id: 'asc' as const }];
      const [total, rows] = await Promise.all([
        tx.invitation.count({ where }),
        tx.invitation.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            email: true,
            roleId: true,
            invitedById: true,
            expiresAt: true,
            acceptedAt: true,
            revokedAt: true,
            role: { select: { name: true } },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          email: row.email,
          roleId: row.roleId,
          roleName: row.role.name,
          invitedById: row.invitedById,
          status: deriveInvitationStatus(row, now),
          expiresAt: row.expiresAt.toISOString(),
          acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
          revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
        })),
      };
    },
  );
}

export async function resendInvitation(
  db: Database,
  auth: AuthGateway,
  config: AuthConfig,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invitationId: string,
): Promise<{ invitation: InvitationDto; notice: Notice }> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['staff.invite'],
    { lock: true, retry: true, resource: 'INVITATION', resourceId: invitationId },
    async (tx, initialCtx) => {
      const inv = await tx.lockInvitation(invitationId);
      if (!inv) throw new ApplicationError(404);
      if (inv.accepted_at !== null || inv.revoked_at !== null) throw new ApplicationError(409);
      const [actor] = await tx.lockMemberships([initialCtx.membershipId]);
      if (!actor || actor.status !== 'ACTIVE') {
        throw new DeniedActionError(403, {
          membershipId: initialCtx.membershipId,
          action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
          resource: 'INVITATION',
          resourceId: invitationId,
        });
      }
      const [role] = await tx.lockRoles([inv.role_id]);
      if (!role || role.archived_at !== null) throw new ApplicationError(409);
      const actorAuth = await loadMembershipAuthority(tx, tenantId, actor.id);
      if (!actorAuth.permissions.has('staff.invite')) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'AUTHORIZATION_DENIED',
          resource: 'INVITATION',
          resourceId: invitationId,
        });
      }
      const rolePerms = await loadRolePermissions(tx, tenantId, [role.id]);
      if (isOwnerRoleName(role.name) || !isSubset(rolePerms, actorAuth.permissions)) {
        throw new DeniedActionError(403, {
          membershipId: actor.id,
          action: 'PRIVILEGE_ESCALATION_DENIED',
          resource: 'INVITATION',
          resourceId: invitationId,
        });
      }
      const now = await tx.now();
      const proof = auth.secret();
      const digest = auth.mac('invite', proof);
      const expiresAt = new Date(now.getTime() + config.TENANT_INVITE_SECONDS * 1000);
      // Reissue attribution policy (D-030 Optional Decision B): update invitedById to the
      // authorized reissuing admin; original creator remains in the INVITATION_CREATED audit row.
      await tx.invitation.update({
        where: { tenantId_id: { tenantId, id: inv.id } },
        data: { digest, expiresAt, invitedById: actor.id },
        select: { id: true },
      });
      await auditSuccess(
        tx,
        tenantId,
        actor.id,
        requestId,
        'INVITATION_RESENT',
        'INVITATION',
        inv.id,
      );
      return {
        invitation: await fetchInvitationDto(tx, tenantId, inv.id, now),
        notice: { email: inv.email, purpose: 'INVITE', proof },
      };
    },
  );
}

export async function revokeInvitation(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invitationId: string,
): Promise<InvitationDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['staff.invite'],
    { lock: true, retry: true, resource: 'INVITATION', resourceId: invitationId },
    async (tx, initialCtx) => {
      const inv = await tx.lockInvitation(invitationId);
      if (!inv) throw new ApplicationError(404);
      if (inv.accepted_at !== null) throw new ApplicationError(409);
      const now = await tx.now();
      if (inv.revoked_at !== null) {
        return fetchInvitationDto(tx, tenantId, inv.id, now);
      }
      await tx.invitation.update({
        where: { tenantId_id: { tenantId, id: inv.id } },
        data: { revokedAt: now },
        select: { id: true },
      });
      await auditSuccess(
        tx,
        tenantId,
        initialCtx.membershipId,
        requestId,
        'INVITATION_REVOKED',
        'INVITATION',
        inv.id,
      );
      return fetchInvitationDto(tx, tenantId, inv.id, now);
    },
  );
}

export async function acceptInvitation(
  db: Database,
  auth: AuthGateway,
  principal: AuthPrincipal,
  requestId: string,
  proof: string,
): Promise<{ accepted: AcceptInvitationDto; replayed: boolean }> {
  const digest = auth.mac('invite', proof);
  const found = await db.findInvitationByDigest(digest).catch((e: unknown) => {
    throw databaseError(e, 'scoped-lookup');
  });
  if (!found) throw new ApplicationError(400);

  return withSerializableRetry(async () => {
    try {
      return await db.withTenant({ tenantId: found.tenant_id }, async (tx) => {
        // Consistent lock order: tenants -> invitations -> memberships (sorted) -> tenant_roles.
        const tenant = await tx.lockTenant();
        const inv = await tx.lockInvitation(found.id);
        if (!tenant || !inv) throw new ApplicationError(400);
        const now = await tx.now();

        // Already consumed invitation: authorized idempotent replay ONLY for the same verified
        // invitee who STILL holds an ACTIVE membership in an ACTIVE tenant.
        // Never reactivates a REVOKED/SUSPENDED membership or restores removed permissions/grants.
        if (inv.accepted_at !== null) {
          if (inv.email !== principal.email) throw new ApplicationError(400);
          if (tenant.status !== 'ACTIVE') throw new ApplicationError(403);
          const existing = await tx.membership.findUnique({
            where: { tenantId_userId: { tenantId: tenant.id, userId: principal.userId } },
            select: { id: true, status: true },
          });
          if (!existing || existing.status !== 'ACTIVE') throw new ApplicationError(400);
          const memberAuth = await loadMembershipAuthority(tx, tenant.id, existing.id);
          return {
            replayed: true,
            accepted: {
              tenantId: tenant.id,
              tenantSlug: tenant.slug,
              tenantName: tenant.name,
              membershipId: existing.id,
              membershipStatus: 'ACTIVE',
              roles: memberAuth.roles.map((r) => ({ id: r.id, name: r.name })),
            },
          };
        }

        // Check all 11 owner-mandated acceptance conditions.
        if (inv.revoked_at !== null || inv.expires_at.getTime() <= now.getTime()) {
          throw new ApplicationError(400);
        }
        if (inv.email !== principal.email) throw new ApplicationError(400);
        if (tenant.status !== 'ACTIVE') throw new ApplicationError(403);

        // Legacy invitation without inviter attribution is rejected until reissued by an admin.
        if (inv.invited_by_id === null) throw new ApplicationError(400);

        const inviteeExisting = await tx.membership.findUnique({
          where: { tenantId_userId: { tenantId: tenant.id, userId: principal.userId } },
          select: { id: true },
        });
        const lockIds = inviteeExisting
          ? [inv.invited_by_id, inviteeExisting.id]
          : [inv.invited_by_id];
        const lockedMembers = await tx.lockMemberships(lockIds);
        const inviter = lockedMembers.find((m) => m.id === inv.invited_by_id);
        const inviteeRow = inviteeExisting
          ? lockedMembers.find((m) => m.id === inviteeExisting.id)
          : undefined;

        const [role] = await tx.lockRoles([inv.role_id]);
        if (!role || role.archived_at !== null || isOwnerRoleName(role.name)) {
          throw new ApplicationError(400);
        }
        if (!inviter || inviter.status !== 'ACTIVE') throw new ApplicationError(400);

        const inviterAuth = await loadMembershipAuthority(tx, tenant.id, inviter.id);
        const rolePerms = await loadRolePermissions(tx, tenant.id, [role.id]);
        if (
          !inviterAuth.permissions.has('staff.invite') ||
          !isSubset(rolePerms, inviterAuth.permissions)
        ) {
          throw new ApplicationError(400);
        }

        // Revalidate inviter and invitee global account eligibility via D-023 kf_identity pool.
        const [inviterEligible, inviteeEligible] = await Promise.all([
          auth.isEligibleUser(inviter.user_id),
          auth.isEligibleUser(principal.userId),
        ]);
        if (!inviteeEligible) throw new ApplicationError(401);
        if (!inviterEligible) throw new ApplicationError(400);

        if (inviteeRow && inviteeRow.status !== 'REVOKED') {
          throw new ApplicationError(409);
        }

        const consumed = await tx.consumeInvitation(inv.id);
        if (!consumed) throw new ApplicationError(400);

        let membershipId: string;
        let reactivated = false;
        if (inviteeRow && inviteeRow.status === 'REVOKED') {
          reactivated = true;
          membershipId = inviteeRow.id;
          await tx.membership.update({
            where: { tenantId_id: { tenantId: tenant.id, id: membershipId } },
            data: { status: 'ACTIVE', version: inviteeRow.version + 1 },
            select: { id: true },
          });
          await tx.roleAssignment.deleteMany({
            where: { tenantId: tenant.id, membershipId },
          });
          await tx.roleAssignment.create({
            data: { tenantId: tenant.id, membershipId, roleId: role.id },
            select: { id: true },
          });
        } else {
          const created = await tx.insertMembership({
            userId: principal.userId,
            status: 'ACTIVE',
          });
          membershipId = created.id;
          await tx.roleAssignment.create({
            data: { tenantId: tenant.id, membershipId, roleId: role.id },
            select: { id: true },
          });
        }

        await auditSuccess(
          tx,
          tenant.id,
          membershipId,
          requestId,
          'INVITATION_ACCEPTED',
          'INVITATION',
          inv.id,
        );
        await auditSuccess(
          tx,
          tenant.id,
          membershipId,
          requestId,
          reactivated ? 'MEMBERSHIP_ACTIVATED' : 'MEMBERSHIP_CREATED',
          'MEMBERSHIP',
          membershipId,
        );

        const memberAuth = await loadMembershipAuthority(tx, tenant.id, membershipId);
        return {
          replayed: false,
          accepted: {
            tenantId: tenant.id,
            tenantSlug: tenant.slug,
            tenantName: tenant.name,
            membershipId,
            membershipStatus: 'ACTIVE',
            roles: memberAuth.roles.map((r) => ({ id: r.id, name: r.name })),
          },
        };
      });
    } catch (error) {
      if (error instanceof DeniedActionError) {
        await recordDenialAudit(db, found.tenant_id, requestId, error.denial);
        throw new ApplicationError(error.status);
      }
      throw error;
    }
  });
}
