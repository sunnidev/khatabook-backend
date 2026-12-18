import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../helpers/fixture.ts';
import {
  dateRange,
  decimalString,
  listing,
  ordering,
  idParams,
} from '../../src/shared/validation.ts';
import {
  resource,
  collection,
  pageResult,
  paginated,
  accepted,
} from '../../src/shared/responses.ts';
import { databaseError } from '../../src/infrastructure/database/errors.ts';
import { Prisma } from '../../generated/prisma/client.ts';

it('normalizes exact origins, freezes lists and accepts multiple explicit networks', () => {
  const c = config({
    CORS_ALLOWED_ORIGINS: 'https://EXAMPLE.org:443, http://[::1]:3000',
    TRUSTED_PROXY_CIDRS: '127.0.0.1, 10.0.0.0/8, ::1/128',
  });
  expect(c.CORS_ALLOWED_ORIGINS).toEqual(['https://example.org', 'http://[::1]:3000']);
  expect(Object.isFrozen(c.TRUSTED_PROXY_CIDRS)).toBe(true);
  expect(c.SECURITY_HSTS_ENABLED).toBe(false);
});
it.each([
  { CORS_ALLOWED_ORIGINS: 'https://*.test' },
  { CORS_ALLOWED_ORIGINS: 'https://private@site.test' },
  { CORS_ALLOWED_ORIGINS: 'https://site.test/path' },
  { CORS_ALLOWED_ORIGINS: 'null' },
  { NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'http://localhost:3000' },
  { TRUSTED_PROXY_CIDRS: '10.0.0.300' },
  { TRUSTED_PROXY_CIDRS: '::/0' },
  { TRUSTED_PROXY_CIDRS: '::1/129' },
  { TRUSTED_PROXY_CIDRS: '10.0.0.1/33' },
  { RATE_LIMIT_MAX: '0' },
  { RATE_LIMIT_WINDOW_MS: '-100' },
  { RATE_LIMIT_NAMESPACE: 'invalid:key' },
  { REQUEST_BODY_LIMIT_BYTES: '1e4' },
  { REQUEST_TIMEOUT_MS: '9999999' },
  { KEEP_ALIVE_TIMEOUT_MS: '0' },
  { CONNECTION_TIMEOUT_MS: ' 500' },
  { SECURITY_HSTS_ENABLED: 'yes' },
])('rejects unsafe setting %# without its value', (entry) => {
  expect(() => config(entry)).toThrow(/^Invalid configuration fields: [A-Z_]+$/);
});
it('rejects invalid host labels, bracket syntax and reserved ports', () => {
  for (const v of ['https://bad..example', 'https://[bad', 'http://host:0'])
    expect(() => config({ CORS_ALLOWED_ORIGINS: v })).toThrow('CORS_ALLOWED_ORIGINS');
});
it('preserves exact decimals, international text and strict identifiers', () => {
  expect(decimalString.parse('-123456789123456789.0100')).toBe('-123456789123456789.0100');
  for (const value of [0.5, '1e2', '01', ' 2', '1,000', '1.'])
    expect(decimalString.safeParse(value).success).toBe(false);
  expect(idParams.safeParse({ id: randomUUID(), tenantId: randomUUID() }).success).toBe(false);
  expect(listing(['name']).parse({ search: ' کھاتہ ' }).search).toBe(' کھاتہ ');
  expect(dateRange.safeParse({ from: '2024-02-29', to: '2024-03-01' }).success).toBe(true);
});
it('bounds pages, allowlists filters and orders ties by ID', () => {
  const schema = listing(['name', 'id']);
  const query = schema.parse({});
  expect(query).toEqual({ page: 1, limit: 25, sortBy: 'name', sortOrder: 'asc' });
  expect(ordering(query)).toEqual([
    { field: 'name', direction: 'asc' },
    { field: 'id', direction: 'asc' },
  ]);
  expect(ordering(schema.parse({ sortBy: 'id', sortOrder: 'desc' }))).toHaveLength(1);
  expect(listing(['name'], 5).parse({}).limit).toBe(5);
  expect(() => listing(['name'], 101)).toThrow();
  for (const input of [
    { limit: '101' },
    { page: '0' },
    { page: '1.0' },
    { limit: ['2', '3'] },
    { where: {} },
    { sortBy: 'tenantId' },
    { sortOrder: 'DESC' },
    { search: 'a'.repeat(101) },
    { from: '2026-02-29' },
    { from: '2026-12-31', to: '2026-12-01' },
  ])
    expect(schema.safeParse(input).success).toBe(false);
});
it('validates response projections, empty lists, totals and job references', () => {
  const requestId = randomUUID(),
    meta = { requestId },
    dto = z.strictObject({ label: z.string() });
  expect(resource(dto).safeParse({ data: { label: 'x', private: 'secret' }, meta }).success).toBe(
    false,
  );
  expect(collection(dto).parse({ data: [], meta }).data).toEqual([]);
  expect(accepted.parse({ data: { jobId: requestId }, meta }).meta).toEqual(meta);
  for (const [total, pages] of [
    [0, 0],
    [26, 2],
  ] as const)
    expect(
      paginated(dto).parse(pageResult([], requestId, { page: 1, limit: 25 }, total)).meta
        .totalPages,
    ).toBe(pages);
});
it('maps only verified Prisma error types in the proper disclosure context', () => {
  const error = (code: string) =>
    new Prisma.PrismaClientKnownRequestError('private', { code, clientVersion: 'test' });
  for (const code of ['P2002', 'P2003']) {
    expect(databaseError(error(code)).status).toBe(500);
    expect(databaseError(error(code), 'authorized-write').status).toBe(409);
  }
  expect(databaseError(error('P2025'), 'scoped-lookup').status).toBe(404);
  expect(databaseError(error('P2025')).status).toBe(500);
  expect(databaseError(error('P2034')).status).toBe(409);
  for (const code of ['P1001', 'P1002', 'P1008', 'P1017', 'P2024'])
    expect(databaseError(error(code)).status).toBe(503);
  expect(databaseError(error('P9999')).status).toBe(500);
  expect(databaseError({ code: 'P2024' }).status).toBe(500);
  expect(
    databaseError(new Prisma.PrismaClientInitializationError('private', 'test', 'P1001')).status,
  ).toBe(503);
});

it('keeps unknown initialization failures private even in an authorized lookup', () => {
  for (const code of [undefined, 'P1000', 'P9999']) {
    const failure = new Prisma.PrismaClientInitializationError('synthetic-marker', 'test', code);
    const translated = databaseError(failure, 'scoped-lookup');
    expect(translated.status).toBe(500);
    expect(translated.message).toBe('INTERNAL_ERROR');
    expect(translated.cause).toBe(failure);
  }
});
it('accepts exact configuration limits and rejects oversized allowlists and invalid networks', () => {
  const entries = Array.from({ length: 32 }, (_, i) => 'https://app' + i + '.example').join(',');
  expect(
    config({
      CORS_ALLOWED_ORIGINS: entries,
      REQUEST_BODY_LIMIT_BYTES: '1048576',
      TRUSTED_PROXY_CIDRS: '::1/128,192.0.2.1/32',
    }).CORS_ALLOWED_ORIGINS,
  ).toHaveLength(32);
  expect(() => config({ CORS_ALLOWED_ORIGINS: entries + ',https://extra.example' })).toThrow(
    'CORS_ALLOWED_ORIGINS',
  );
  for (const value of ['::1%lo', '10.0.0.0/0', '192.0.2.1/24/1', '::1,'])
    expect(() => config({ TRUSTED_PROXY_CIDRS: value })).toThrow('TRUSTED_PROXY_CIDRS');
});
