import { afterAll, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { config } from '../helpers/fixture.ts';
import { temporaryKeys } from '../helpers/keys.ts';
import {
  ACTIVE_PERMISSION_SET,
  ACTIVE_TENANT_PERMISSIONS,
  ACTIVE_TENANT_PERMISSION_CODES,
  ADMIN_ROLE_NAME,
  DEFAULT_ROLE_GRANTS,
  MANAGER_ROLE_NAME,
  OWNER_ROLE_NAME,
  STAFF_ROLE_NAME,
  isOwnerRoleName,
  isSubset,
  isSystemRoleName,
} from '../../src/modules/permissions/catalog.ts';
import {
  businessNameSchema,
  canonicalFingerprint,
  enforceOffsetBudget,
  idempotencyKeySchema,
  parseIdempotencyKey,
  roleNameSchema,
  slugSchema,
  timezoneSchema,
  versionSchema,
  withSerializableRetry,
} from '../../src/modules/tenants/context.ts';
import { deriveInvitationStatus } from '../../src/modules/tenants/invitations.ts';
import {
  isForeignKeyOrCheckViolation,
  isSerializationConflict,
  isUniqueViolation,
  pgCode,
} from '../../src/infrastructure/database/errors.ts';
import { ApplicationError } from '../../src/shared/problems.ts';

const keys = temporaryKeys();
afterAll(() => keys.close());

it('defines the 39 canonical Phase 08+09 TENANT permissions without legacy stubs', () => {
  expect(ACTIVE_TENANT_PERMISSION_CODES).toHaveLength(39);
  expect(ACTIVE_TENANT_PERMISSIONS).toHaveLength(39);
  expect(ACTIVE_PERMISSION_SET.size).toBe(39);
  for (const legacy of [
    'party.view',
    'invoice.issue',
    'payment.post',
    'payment.allocate',
    'audit.view',
    'platform.registry.read',
    'platform.lifecycle.manage',
    'invoices.export',
    'invoices.share',
    'expenses.attach',
    'reports.export',
    'inbox.readOwn',
    'inbox.manageOwn',
    'sync.register',
    'sync.read',
    'billing.read',
  ]) {
    expect(ACTIVE_PERMISSION_SET.has(legacy)).toBe(false);
  }
  expect(ACTIVE_PERMISSION_SET.has('ledger.reverse')).toBe(true);
  expect(ACTIVE_PERMISSION_SET.has('customers.read')).toBe(true);
  expect(DEFAULT_ROLE_GRANTS[OWNER_ROLE_NAME]).toHaveLength(39);
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).toHaveLength(34);
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).not.toContain('roles.manage');
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).not.toContain('audit.read');
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).not.toContain('ledger.reverse');
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).not.toContain('invoices.reverse');
  expect(DEFAULT_ROLE_GRANTS[ADMIN_ROLE_NAME]).not.toContain('payments.reverse');
  expect(DEFAULT_ROLE_GRANTS[MANAGER_ROLE_NAME]).toHaveLength(19);
  expect(DEFAULT_ROLE_GRANTS[STAFF_ROLE_NAME]).toHaveLength(8);
});

it('matches owner and system role names case-insensitively and evaluates subsets strictly', () => {
  expect(isOwnerRoleName('Business Owner')).toBe(true);
  expect(isOwnerRoleName('  business owner ')).toBe(true);
  expect(isOwnerRoleName('Business Admin')).toBe(false);
  for (const name of [OWNER_ROLE_NAME, ADMIN_ROLE_NAME, MANAGER_ROLE_NAME, STAFF_ROLE_NAME]) {
    expect(isSystemRoleName(name.toUpperCase())).toBe(true);
  }
  expect(isSystemRoleName('Cashier')).toBe(false);

  const granted = new Set(['business.read', 'staff.read']);
  expect(isSubset([], granted)).toBe(true);
  expect(isSubset(['business.read'], granted)).toBe(true);
  expect(isSubset(['business.read', 'staff.read'], granted)).toBe(true);
  expect(isSubset(['business.read', 'audit.read'], granted)).toBe(false);
});

it('validates tenancy input schemas and enforces pagination offset budget', () => {
  expect(slugSchema.parse('  Acme-Traders-01 ')).toBe('acme-traders-01');
  expect(slugSchema.safeParse('a').success).toBe(false);
  expect(slugSchema.safeParse('-bad').success).toBe(false);
  expect(slugSchema.safeParse('bad-').success).toBe(false);
  expect(slugSchema.safeParse('bad_slug').success).toBe(false);
  expect(slugSchema.safeParse('a'.repeat(64)).success).toBe(false);

  expect(businessNameSchema.parse('  Karachi Mart  ')).toBe('Karachi Mart');
  expect(businessNameSchema.safeParse('   a  ').success).toBe(false);
  expect(roleNameSchema.parse('  Sales Clerk  ')).toBe('Sales Clerk');
  expect(roleNameSchema.safeParse('x').success).toBe(false);

  expect(timezoneSchema.parse('Asia/Karachi')).toBe('Asia/Karachi');
  expect(timezoneSchema.parse('UTC')).toBe('UTC');
  expect(timezoneSchema.safeParse('Mars/Olympus').success).toBe(false);

  expect(idempotencyKeySchema.parse('key-12345678')).toBe('key-12345678');
  expect(idempotencyKeySchema.safeParse('short').success).toBe(false);
  expect(idempotencyKeySchema.safeParse('has space inside').success).toBe(false);
  expect(idempotencyKeySchema.safeParse('k'.repeat(129)).success).toBe(false);

  expect(versionSchema.parse(1)).toBe(1);
  expect(versionSchema.safeParse(0).success).toBe(false);
  expect(versionSchema.safeParse(1.5).success).toBe(false);

  expect(() => enforceOffsetBudget(1, 100)).not.toThrow();
  expect(() => enforceOffsetBudget(101, 100)).not.toThrow();
  expect(() => enforceOffsetBudget(102, 100)).toThrow(ApplicationError);
  expect(() => parseIdempotencyKey({ headers: {} } as unknown as FastifyRequest)).toThrow(
    ApplicationError,
  );
  expect(() =>
    parseIdempotencyKey({ headers: { 'idempotency-key': 'bad' } } as unknown as FastifyRequest),
  ).toThrow(ApplicationError);
  expect(
    parseIdempotencyKey({
      headers: { 'idempotency-key': 'valid-key-0001' },
    } as unknown as FastifyRequest),
  ).toBe('valid-key-0001');
});

it('produces order-independent canonical fingerprints', () => {
  const a = canonicalFingerprint({ slug: 'shop', name: 'Shop', currency: 'PKR' });
  const b = canonicalFingerprint({ currency: 'PKR', slug: 'shop', name: 'Shop' });
  const c = canonicalFingerprint({ currency: 'PKR', slug: 'shop', name: 'Other' });
  expect(a).toMatch(/^[a-f0-9]{64}$/);
  expect(a).toBe(b);
  expect(a).not.toBe(c);
});

it('derives invitation lifecycle status in priority order', () => {
  const now = new Date('2026-12-18T12:00:00.000Z');
  const future = new Date('2026-12-25T12:00:00.000Z');
  const past = new Date('2026-12-17T12:00:00.000Z');
  expect(deriveInvitationStatus({ acceptedAt: past, revokedAt: null, expiresAt: past }, now)).toBe(
    'ACCEPTED',
  );
  expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: past, expiresAt: past }, now)).toBe(
    'REVOKED',
  );
  expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: null, expiresAt: past }, now)).toBe(
    'EXPIRED',
  );
  expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: null, expiresAt: now }, now)).toBe(
    'EXPIRED',
  );
  expect(
    deriveInvitationStatus({ acceptedAt: null, revokedAt: null, expiresAt: future }, now),
  ).toBe('PENDING');
});

it('enforces TENANT_INVITE_SECONDS bounds in auth configuration', () => {
  expect(config(keys.env).auth?.TENANT_INVITE_SECONDS).toBe(604800);
  expect(config({ ...keys.env, TENANT_INVITE_SECONDS: '300' }).auth?.TENANT_INVITE_SECONDS).toBe(
    300,
  );
  expect(
    config({ ...keys.env, TENANT_INVITE_SECONDS: '2592000' }).auth?.TENANT_INVITE_SECONDS,
  ).toBe(2592000);
  for (const bad of ['299', '2592001', 'abc']) {
    expect(() => config({ ...keys.env, TENANT_INVITE_SECONDS: bad })).toThrow(
      'Invalid authentication configuration',
    );
  }
});

it('classifies PostgreSQL error codes and retries serialization conflicts up to the bound', async () => {
  expect(pgCode({ code: '40001' })).toBe('40001');
  expect(pgCode({ cause: { code: '23505' } })).toBe('23505');
  expect(pgCode({ meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } })).toBe(
    '40P01',
  );
  expect(isSerializationConflict({ code: 'P2034' })).toBe(true);
  expect(isSerializationConflict({ code: '40001' })).toBe(true);
  expect(isSerializationConflict({ code: '40P01' })).toBe(true);
  expect(isUniqueViolation({ code: 'P2002' })).toBe(true);
  expect(isUniqueViolation({ code: '23505' })).toBe(true);
  expect(isForeignKeyOrCheckViolation({ code: '23503' })).toBe(true);
  expect(isForeignKeyOrCheckViolation({ code: '23514' })).toBe(true);

  const work = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce({ code: 'P2034' })
    .mockRejectedValueOnce({ code: '40001' })
    .mockResolvedValueOnce('ok');
  expect(await withSerializableRetry(work, 4)).toBe('ok');
  expect(work).toHaveBeenCalledTimes(3);

  const alwaysConflict = vi.fn<() => Promise<string>>().mockRejectedValue({ code: '40001' });
  await expect(withSerializableRetry(alwaysConflict, 2)).rejects.toMatchObject({ status: 409 });
  expect(alwaysConflict).toHaveBeenCalledTimes(2);

  const appErr = vi.fn<() => Promise<string>>().mockRejectedValue(new ApplicationError(403));
  await expect(withSerializableRetry(appErr, 3)).rejects.toMatchObject({ status: 403 });
  expect(appErr).toHaveBeenCalledTimes(1);
});
