import { expect, it, beforeAll, afterAll, vi } from 'vitest';
import { Redis } from 'ioredis';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config/env.ts';
import { createProducer } from '../../src/infrastructure/queue/producer.ts';
import { createCache } from '../../src/infrastructure/cache/redis.ts';
import { createDatabase } from '../../src/infrastructure/database/database.ts';
import { installShutdown } from '../../src/shared/shutdown.ts';

const database = process.env.KF_DATABASE,
  redis = process.env.KF_REDIS;
if (
  !process.env.KF_FIXTURE ||
  !database ||
  !redis ||
  !/^redis:\/\/127\.0\.0\.1:\d+$/.test(redis) ||
  !/^postgresql:\/\/kf_application:[a-f0-9]+@127\.0\.0\.1:\d+\/khataflow_phase04_test$/.test(
    database,
  )
)
  throw Error('Use npm run test:infra with disposable fixtures');
const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: database,
  REDIS_URL: redis,
  DB_POOL_MAX: '1',
  PROBE_TIMEOUT_MS: '3000',
  DB_TRANSACTION_MS: '8000',
  CONNECT_TIMEOUT_MS: '750',
};
const config = loadConfig(env);
const app = buildApp(config);
const first = { tenantId: '10000000-0000-4000-8000-000000000001' };
const second = { tenantId: '10000000-0000-4000-8000-000000000002' };
const inspector = new Redis(redis, { lazyConnect: true, maxRetriesPerRequest: 1 });
beforeAll(async () => {
  await app.ready();
  await inspector.connect();
});
afterAll(async () => {
  await app.close();
  inspector.disconnect();
});
it('uses real dependencies for readiness', async () => {
  const response = await app.inject('/health/ready');
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe('{"status":"ready"}');
});
it('rejects missing scope and confines delegates to a single business', async () => {
  await expect(
    app.database.withTenant({ tenantId: '' }, (tx) => tx.party.count()),
  ).rejects.toThrow();
  for (const scope of [first, second]) {
    const rows = await app.database.withTenant(scope, (tx) => {
      expect(tx).not.toHaveProperty('$queryRaw');
      expect(tx).not.toHaveProperty('user');
      return tx.party.findMany();
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((p) => p.tenantId === scope.tenantId)).toBe(true);
    expect(await app.database.ready()).toBe(true);
  }
});
it('denies foreign reads and inserts, rolls back and reuses a clean session', async () => {
  expect(await app.database.withTenant(first, (tx) => tx.party.count({ where: second }))).toBe(0);
  await expect(
    app.database.withTenant(first, (tx) =>
      tx.party.create({ data: { ...second, kind: 'CUSTOMER', code: 'foreign', name: 'foreign' } }),
    ),
  ).rejects.toThrow();
  await expect(
    app.database.withTenant(first, async (tx) => {
      await tx.party.create({
        data: { ...first, kind: 'CUSTOMER', code: 'rollback', name: 'rollback' },
      });
      throw Error('rollback fixture');
    }),
  ).rejects.toThrow('rollback fixture');
  expect(await app.database.ready()).toBe(true);
  expect(await app.database.withTenant(first, (tx) => tx.party.count())).toBe(2);
});
it('fails a competing acquisition on a saturated one-connection pool', async () => {
  const acquired = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const held = app.database.withTenant(first, async (tx) => {
    await tx.party.count();
    acquired.resolve();
    await release.promise;
  });
  await acquired.promise;
  try {
    await expect(app.database.ready()).rejects.toThrow();
  } finally {
    release.resolve();
    await held;
  }
  expect(await app.database.ready()).toBe(true);
});
it('reports unavailable real services without leaking addresses', async () => {
  const down = loadConfig({
    ...env,
    DATABASE_URL: database?.replace(/:\d+\//, ':1/'),
    REDIS_URL: 'redis://127.0.0.1:1',
    CONNECT_TIMEOUT_MS: '100',
  });
  const fail = vi.fn();
  const cache = createCache(down, fail),
    db = createDatabase(down, fail);
  try {
    await expect(cache.ready()).rejects.toThrow();
    await expect(db.ready()).rejects.toThrow();
    expect(fail).toHaveBeenCalled();
  } finally {
    await cache.close();
    await db.close();
  }
});
it('opens and closes a dedicated BullMQ producer without jobs or workers', async () => {
  const fail = vi.fn();
  const queue = createProducer(config, fail);
  try {
    await queue.waitUntilReady();
    expect(await queue.getWaitingCount()).toBe(0);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await queue.close();
  }
});
it('closes both resource plugins through the shutdown path', async () => {
  const stop = installShutdown(app, 5000);
  await stop();
  expect(await app.cache.ready()).toBe(false);
  await expect(app.database.ready()).rejects.toThrow();
  await vi.waitFor(async () => {
    expect(
      String(await inspector.client('LIST'))
        .trim()
        .split('\n'),
    ).toHaveLength(1);
  });
});
