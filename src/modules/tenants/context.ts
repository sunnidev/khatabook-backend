import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { databaseError, isSerializationConflict } from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  ACTIVE_PERMISSION_SET,
  OWNER_ROLE_NAME,
  type TenantPermissionCode,
} from '../permissions/catalog.ts';

// Deterministic lock ordering across all tenancy transactions (prevents deadlocks):
//   1. tenants  2. tenant_settings  3. invitations  4. memberships (id ASC)  5. tenant_roles (id ASC)

export const VALID_TIMEZONES = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
export const MAX_PAGINATION_OFFSET = 10000;

export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/);

export const businessNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .refine((v) => v.length >= 2);

export const roleNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .refine((v) => v.length >= 2);

export const timezoneSchema = z
  .string()
  .trim()
  .max(100)
  .refine((v) => VALID_TIMEZONES.has(v));

export const versionSchema = z.int().positive().max(2147483647);

export function parseIdempotencyKey(req: FastifyRequest): string {
  const raw = req.headers['idempotency-key'];
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) throw new ApplicationError(400);
  return parsed.data;
}

export function canonicalFingerprint(fields: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(fields).sort()) ordered[key] = fields[key];
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

export function enforceOffsetBudget(page: number, limit: number): void {
  if ((page - 1) * limit > MAX_PAGINATION_OFFSET) throw new ApplicationError(400);
}

export async function withSerializableRetry<T>(
  work: () => Promise<T>,
  maxAttempts = 4,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await work();
    } catch (error) {
      if (isSerializationConflict(error) && attempt < maxAttempts) {
        await delay(15 + Math.floor(Math.random() * 45) * attempt);
        continue;
      }
      if (error instanceof ApplicationError) throw error;
      throw databaseError(error, 'authorized-write');
    }
  }
}

export interface RoleSummary {
  readonly id: string;
  readonly name: string;
}

export interface MembershipAuthority {
  readonly roles: readonly RoleSummary[];
  readonly permissions: ReadonlySet<string>;
  readonly isOwner: boolean;
}

export async function loadMembershipAuthority(
  tx: TenantTransaction,
  tenantId: string,
  membershipId: string,
): Promise<MembershipAuthority> {
  const assignments = await tx.roleAssignment.findMany({
    where: { tenantId, membershipId },
    select: {
      role: {
        select: {
          id: true,
          name: true,
          archivedAt: true,
          tenantGrantAsRole: {
            where: { tenantId, scope: 'TENANT' },
            select: { permission: { select: { code: true } } },
          },
        },
      },
    },
  });
  const roles: RoleSummary[] = [];
  const permissions = new Set<string>();
  let isOwner = false;
  for (const row of assignments) {
    if (row.role.archivedAt !== null) continue;
    roles.push({ id: row.role.id, name: row.role.name });
    if (row.role.name === OWNER_ROLE_NAME) isOwner = true;
    for (const grant of row.role.tenantGrantAsRole) {
      if (ACTIVE_PERMISSION_SET.has(grant.permission.code)) permissions.add(grant.permission.code);
    }
  }
  roles.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return Object.freeze({ roles: Object.freeze(roles), permissions, isOwner });
}

export async function loadRolePermissions(
  tx: TenantTransaction,
  tenantId: string,
  roleIds: readonly string[],
): Promise<Set<string>> {
  if (!roleIds.length) return new Set();
  const grants = await tx.tenantGrant.findMany({
    where: { tenantId, roleId: { in: [...roleIds] }, scope: 'TENANT' },
    select: { permission: { select: { code: true } } },
  });
  const out = new Set<string>();
  for (const g of grants)
    if (ACTIVE_PERMISSION_SET.has(g.permission.code)) out.add(g.permission.code);
  return out;
}

export interface TenantContext {
  readonly tenantId: string;
  readonly tenantSlug: string;
  readonly tenantName: string;
  readonly tenantStatus: 'ACTIVE';
  readonly membershipId: string;
  readonly membershipVersion: number;
  readonly userId: string;
  readonly userEmail: string;
  readonly sessionId: string;
  readonly roles: readonly RoleSummary[];
  readonly permissions: ReadonlySet<string>;
  readonly isOwner: boolean;
}

export interface PendingDenial {
  readonly membershipId: string;
  readonly action: string;
  readonly resource: string;
  readonly resourceId: string;
}

export class DeniedActionError extends ApplicationError {
  readonly denial: PendingDenial;
  constructor(status: 403 | 409, denial: PendingDenial) {
    super(status);
    this.denial = denial;
  }
}

export async function recordDenialAudit(
  db: Database,
  tenantId: string,
  requestId: string,
  denial: PendingDenial,
): Promise<void> {
  try {
    await db.withTenant({ tenantId }, async (tx) => {
      await tx.insertAuditEvent({
        actorId: denial.membershipId,
        action: denial.action,
        resource: denial.resource,
        resourceId: denial.resourceId,
        requestId,
        outcome: 'DENIED',
      });
    });
  } catch {
    // Bounded denial audit must never override the HTTP error or leak internal causes.
  }
}

export async function auditSuccess(
  tx: TenantTransaction,
  _tenantId: string,
  actorId: string,
  requestId: string,
  action: string,
  resource: string,
  resourceId: string,
  intentId?: string,
): Promise<void> {
  await tx.insertAuditEvent({
    actorId,
    intentId,
    action,
    resource,
    resourceId,
    requestId,
    outcome: 'SUCCESS',
  });
}

export async function resolveTenantContext(
  tx: TenantTransaction,
  tenantId: string,
  principal: AuthPrincipal,
  lock: boolean,
  auditResource: string,
  auditResourceId: string,
): Promise<TenantContext> {
  const tenant = lock
    ? await tx.lockTenant()
    : await tx.tenant
        .findUnique({
          where: { id: tenantId },
          select: {
            id: true,
            slug: true,
            name: true,
            status: true,
            createdAt: true,
            archivedAt: true,
          },
        })
        .then(
          (t) =>
            t && {
              id: t.id,
              slug: t.slug,
              name: t.name,
              status: t.status,
              created_at: t.createdAt,
              archived_at: t.archivedAt,
            },
        );
  const membership = await tx.membership.findUnique({
    where: { tenantId_userId: { tenantId, userId: principal.userId } },
    select: { id: true, status: true, version: true },
  });
  if (!tenant || !membership || membership.status === 'REVOKED') throw new ApplicationError(404);
  if (tenant.status !== 'ACTIVE') {
    throw new DeniedActionError(403, {
      membershipId: membership.id,
      action: 'TENANT_INACTIVE_ACCESS_DENIED',
      resource: auditResource,
      resourceId: auditResourceId,
    });
  }
  if (membership.status !== 'ACTIVE') {
    throw new DeniedActionError(403, {
      membershipId: membership.id,
      action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
      resource: auditResource,
      resourceId: auditResourceId,
    });
  }
  const auth = await loadMembershipAuthority(tx, tenantId, membership.id);
  return Object.freeze({
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    tenantName: tenant.name,
    tenantStatus: 'ACTIVE',
    membershipId: membership.id,
    membershipVersion: membership.version,
    userId: principal.userId,
    userEmail: principal.email,
    sessionId: principal.sessionId,
    roles: auth.roles,
    permissions: auth.permissions,
    isOwner: auth.isOwner,
  });
}

export async function inAuthorizedTenant<T>(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  required: readonly TenantPermissionCode[],
  options: { lock?: boolean; retry?: boolean; resource: string; resourceId?: string },
  work: (tx: TenantTransaction, ctx: TenantContext) => Promise<T>,
): Promise<T> {
  const resourceId = options.resourceId ?? tenantId;
  const run = async () => {
    try {
      return await db.withTenant({ tenantId }, async (tx) => {
        const ctx = await resolveTenantContext(
          tx,
          tenantId,
          principal,
          options.lock === true,
          options.resource,
          resourceId,
        );
        for (const perm of required) {
          if (!ctx.permissions.has(perm)) {
            throw new DeniedActionError(403, {
              membershipId: ctx.membershipId,
              action: 'AUTHORIZATION_DENIED',
              resource: options.resource,
              resourceId,
            });
          }
        }
        return work(tx, ctx);
      });
    } catch (error) {
      if (error instanceof DeniedActionError) {
        await recordDenialAudit(db, tenantId, requestId, error.denial);
        throw new ApplicationError(error.status);
      }
      throw error;
    }
  };
  return options.retry ? withSerializableRetry(run) : run().catch(mapReadError);
}

export async function lockAndVerifyActor(
  tx: TenantTransaction,
  tenantId: string,
  ctx: TenantContext,
  required: readonly TenantPermissionCode[],
  resource: string,
  resourceId: string,
): Promise<MembershipAuthority> {
  const [actor] = await tx.lockMemberships([ctx.membershipId]);
  if (!actor || actor.status !== 'ACTIVE') {
    throw new DeniedActionError(403, {
      membershipId: ctx.membershipId,
      action: 'MEMBERSHIP_SUSPENDED_ACCESS_DENIED',
      resource,
      resourceId,
    });
  }
  const auth = await loadMembershipAuthority(tx, tenantId, actor.id);
  for (const perm of required) {
    if (!auth.permissions.has(perm)) {
      throw new DeniedActionError(403, {
        membershipId: actor.id,
        action: 'AUTHORIZATION_DENIED',
        resource,
        resourceId,
      });
    }
  }
  return auth;
}

export async function inAuthorizedTenantAny<T>(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  anyOf: readonly TenantPermissionCode[],
  options: { lock?: boolean; retry?: boolean; resource: string; resourceId?: string },
  work: (tx: TenantTransaction, ctx: TenantContext) => Promise<T>,
): Promise<T> {
  const resourceId = options.resourceId ?? tenantId;
  return inAuthorizedTenant(db, tenantId, principal, requestId, [], options, (tx, ctx) => {
    if (!anyOf.some((perm) => ctx.permissions.has(perm))) {
      throw new DeniedActionError(403, {
        membershipId: ctx.membershipId,
        action: 'AUTHORIZATION_DENIED',
        resource: options.resource,
        resourceId,
      });
    }
    return work(tx, ctx);
  });
}

function mapReadError(error: unknown): never {
  if (error instanceof ApplicationError) throw error;
  throw databaseError(error, 'scoped-lookup');
}
