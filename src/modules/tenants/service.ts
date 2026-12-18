import { randomUUID } from 'node:crypto';
import type { Database } from '../../infrastructure/database/database.ts';
import {
  databaseError,
  isSerializationConflict,
  isUniqueViolation,
} from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { initializeAccountingDefaults } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  ACTIVE_TENANT_PERMISSION_CODES,
  DEFAULT_ROLE_GRANTS,
  OWNER_ROLE_NAME,
} from '../permissions/catalog.ts';
import {
  auditSuccess,
  canonicalFingerprint,
  inAuthorizedTenant,
  resolveTenantContext,
  DeniedActionError,
  recordDenialAudit,
} from './context.ts';
import { setTimeout as delay } from 'node:timers/promises';

export interface BusinessDto {
  id: string;
  slug: string;
  name: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  currency: string;
  timezone: string;
  version: number;
  onboardingStatus: 'COMPLETE';
  createdAt: string;
  archivedAt: string | null;
}

export interface MembershipSummaryDto {
  tenantId: string;
  slug: string;
  name: string;
  businessStatus: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  membershipId: string;
  membershipStatus: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  membershipVersion: number;
  roles: string[];
  selectable: boolean;
  availableActions: 'switch'[];
}

export interface ContextDto {
  business: BusinessDto;
  membership: {
    id: string;
    status: 'ACTIVE';
    version: number;
    roles: { id: string; name: string }[];
  };
  permissions: string[];
}

function toBusinessDto(
  tenant: {
    id: string;
    slug: string;
    name: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
    createdAt: Date;
    archivedAt: Date | null;
  },
  settings: { currency: string; timezone: string; version: number },
): BusinessDto {
  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    status: tenant.status,
    currency: settings.currency,
    timezone: settings.timezone,
    version: settings.version,
    onboardingStatus: 'COMPLETE',
    createdAt: tenant.createdAt.toISOString(),
    archivedAt: tenant.archivedAt ? tenant.archivedAt.toISOString() : null,
  };
}

async function replayBusiness(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
): Promise<BusinessDto> {
  try {
    return await db.withTenant({ tenantId }, async (tx) => {
      // Revalidate current membership & tenant status before disclosing committed resource.
      await resolveTenantContext(tx, tenantId, principal, false, 'TENANT', tenantId);
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          slug: true,
          name: true,
          status: true,
          createdAt: true,
          archivedAt: true,
          tenantSettingsAsTenant: { select: { currency: true, timezone: true, version: true } },
        },
      });
      if (!tenant?.tenantSettingsAsTenant) throw new ApplicationError(404);
      return toBusinessDto(tenant, tenant.tenantSettingsAsTenant);
    });
  } catch (error) {
    if (error instanceof DeniedActionError) {
      await recordDenialAudit(db, tenantId, requestId, error.denial);
      throw new ApplicationError(error.status);
    }
    if (error instanceof ApplicationError) throw error;
    throw databaseError(error, 'scoped-lookup');
  }
}

export async function createBusiness(
  db: Database,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { name: string; slug: string; timezone: string; currency: 'PKR' },
): Promise<{ business: BusinessDto; replayed: boolean }> {
  const fingerprint = canonicalFingerprint({
    currency: input.currency,
    name: input.name,
    slug: input.slug,
    timezone: input.timezone,
  });

  const existing = await db
    .lookupTenantCreationIntent(principal.userId, clientKey)
    .catch((e: unknown) => {
      throw databaseError(e, 'scoped-lookup');
    });
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new ApplicationError(409);
    const business = await replayBusiness(db, existing.tenant_id, principal, requestId);
    return { business, replayed: true };
  }

  for (let attempt = 1; attempt <= 4; attempt++) {
    const tenantId = randomUUID();
    try {
      const business = await db.withTenant({ tenantId }, async (tx) => {
        const tenant = await tx.insertTenant({ slug: input.slug, name: input.name });
        const settings = await tx.insertTenantSettings({
          currency: 'PKR',
          timezone: input.timezone,
        });
        const membership = await tx.insertMembership({
          userId: principal.userId,
          status: 'ACTIVE',
        });
        const catalog = await tx.tenantPermissions();
        const permIdByCode = new Map(catalog.map((p) => [p.code, p.id]));
        for (const code of ACTIVE_TENANT_PERMISSION_CODES) {
          if (!permIdByCode.has(code)) throw new ApplicationError(503);
        }
        let ownerRoleId: string | undefined;
        for (const [roleName, codes] of Object.entries(DEFAULT_ROLE_GRANTS)) {
          const role = await tx.tenantRole.create({
            data: { tenantId, name: roleName },
            select: { id: true },
          });
          if (roleName === OWNER_ROLE_NAME) ownerRoleId = role.id;
          if (codes.length) {
            const grantRows = codes.map((code) => {
              const permissionId = permIdByCode.get(code);
              if (!permissionId) throw new ApplicationError(503);
              return { tenantId, roleId: role.id, permissionId, scope: 'TENANT' as const };
            });
            await tx.tenantGrant.createMany({ data: grantRows });
          }
        }
        if (!ownerRoleId) throw new ApplicationError(503);
        await tx.roleAssignment.create({
          data: { tenantId, membershipId: membership.id, roleId: ownerRoleId },
          select: { id: true },
        });
        // D-034: seed 10 system + 5 starter expense accounts, 2 payment methods,
        // 6 expense categories and 1 INVOICE (INV-) document series atomically.
        await initializeAccountingDefaults(tx, tenantId);
        await tx.recordTenantCreationIntent({
          userId: principal.userId,
          clientKey,
          fingerprint,
        });
        await auditSuccess(
          tx,
          tenantId,
          membership.id,
          requestId,
          'TENANT_CREATED',
          'TENANT',
          tenantId,
        );
        await auditSuccess(
          tx,
          tenantId,
          membership.id,
          requestId,
          'MEMBERSHIP_CREATED',
          'MEMBERSHIP',
          membership.id,
        );
        return toBusinessDto(tenant, settings);
      });
      return { business, replayed: false };
    } catch (error) {
      if (isUniqueViolation(error) || isSerializationConflict(error)) {
        const winner = await db
          .lookupTenantCreationIntent(principal.userId, clientKey)
          .catch(() => undefined);
        if (winner) {
          if (winner.fingerprint !== fingerprint) throw new ApplicationError(409);
          const business = await replayBusiness(db, winner.tenant_id, principal, requestId);
          return { business, replayed: true };
        }
        if (isUniqueViolation(error)) throw new ApplicationError(409);
        if (attempt < 4) {
          await delay(15 + Math.floor(Math.random() * 45) * attempt);
          continue;
        }
        throw new ApplicationError(409);
      }
      if (error instanceof ApplicationError) throw error;
      throw databaseError(error, 'authorized-write');
    }
  }
  throw new ApplicationError(409);
}

export async function listMemberships(
  db: Database,
  principal: AuthPrincipal,
): Promise<MembershipSummaryDto[]> {
  const rows = await db.listUserMemberships(principal.userId).catch((e: unknown) => {
    throw databaseError(e, 'scoped-lookup');
  });
  return rows.map((row) => {
    const selectable = row.membership_status === 'ACTIVE' && row.tenant_status === 'ACTIVE';
    return {
      tenantId: row.tenant_id,
      slug: row.tenant_slug,
      name: row.tenant_name,
      businessStatus: row.tenant_status,
      membershipId: row.membership_id,
      membershipStatus: row.membership_status,
      membershipVersion: row.membership_version,
      roles: [...row.role_names],
      selectable,
      availableActions: selectable ? ['switch'] : [],
    };
  });
}

export async function getContext(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
): Promise<ContextDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.switch'],
    { resource: 'TENANT', resourceId: tenantId },
    async (tx, ctx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          slug: true,
          name: true,
          status: true,
          createdAt: true,
          archivedAt: true,
          tenantSettingsAsTenant: { select: { currency: true, timezone: true, version: true } },
        },
      });
      if (!tenant?.tenantSettingsAsTenant) throw new ApplicationError(404);
      return {
        business: toBusinessDto(tenant, tenant.tenantSettingsAsTenant),
        membership: {
          id: ctx.membershipId,
          status: 'ACTIVE',
          version: ctx.membershipVersion,
          roles: ctx.roles.map((r) => ({ id: r.id, name: r.name })),
        },
        permissions: [...ctx.permissions].sort(),
      };
    },
  );
}

export async function getBusiness(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
): Promise<BusinessDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.read'],
    { resource: 'TENANT', resourceId: tenantId },
    async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          slug: true,
          name: true,
          status: true,
          createdAt: true,
          archivedAt: true,
          tenantSettingsAsTenant: { select: { currency: true, timezone: true, version: true } },
        },
      });
      if (!tenant?.tenantSettingsAsTenant) throw new ApplicationError(404);
      return toBusinessDto(tenant, tenant.tenantSettingsAsTenant);
    },
  );
}

export async function updateBusiness(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  input: { name?: string | undefined; timezone?: string | undefined; version: number },
): Promise<BusinessDto> {
  if (input.name === undefined && input.timezone === undefined) throw new ApplicationError(400);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.update'],
    { lock: true, retry: true, resource: 'TENANT', resourceId: tenantId },
    async (tx, ctx) => {
      const settings = await tx.lockSettings();
      if (!settings) throw new ApplicationError(404);
      if (settings.version !== input.version) throw new ApplicationError(409);
      const nextVersion = settings.version + 1;
      const tenant =
        input.name !== undefined
          ? await tx.tenant.update({
              where: { id: tenantId },
              data: { name: input.name },
              select: {
                id: true,
                slug: true,
                name: true,
                status: true,
                createdAt: true,
                archivedAt: true,
              },
            })
          : await tx.tenant.findUniqueOrThrow({
              where: { id: tenantId },
              select: {
                id: true,
                slug: true,
                name: true,
                status: true,
                createdAt: true,
                archivedAt: true,
              },
            });
      const updated = await tx.tenantSettings.update({
        where: { tenantId_id: { tenantId, id: settings.id } },
        data: {
          version: nextVersion,
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        },
        select: { currency: true, timezone: true, version: true },
      });
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'BUSINESS_UPDATED',
        'TENANT',
        tenantId,
      );
      return toBusinessDto(tenant, updated);
    },
  );
}
