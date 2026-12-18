import { createHash } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config/env.ts';
import { problem } from '../shared/problems.ts';

export async function registerQuota(app: FastifyInstance, c: Config) {
  // Keep the plugin's IPv4 / mapped IPv4 and IPv6 /64 normalization.
  // Only server-selected constants become key prefixes.
  class Store {
    group = 'api';
    child(options: unknown) {
      const store = new Store();
      if (
        options &&
        typeof options === 'object' &&
        'groupId' in options &&
        typeof options.groupId === 'string'
      )
        store.group = options.groupId;
      return store;
    }
    incr(
      ip: string,
      done: (err: Error | null, result?: { current: number; ttl: number }) => void,
      windowMs: number,
    ) {
      const digest = createHash('sha256').update(ip).digest('hex');
      const key = [c.RATE_LIMIT_NAMESPACE, c.NODE_ENV, 'quota', this.group, digest].join(':');
      void app.cache.count(key, windowMs).then(
        (value) => done(null, value),
        () => done(Error('Counter unavailable')),
      );
    }
  }
  await app.register(rateLimit, {
    global: false,
    store: Store,
    max: c.RATE_LIMIT_MAX,
    timeWindow: c.RATE_LIMIT_WINDOW_MS,
    skipOnError: false,
  });
  const create = (groupId: string, max = c.RATE_LIMIT_MAX) => {
    const options = { groupId, max };
    return app.createRateLimit(options);
  };
  const general = create('api'),
    identity = create('version'),
    missing = create('unknown', Math.min(30, c.RATE_LIMIT_MAX)),
    preflight = create('options'),
    docs = create('docs');
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url;
    if (req.method === 'GET' && (route === '/health/live' || route === '/health/ready')) return;
    const check =
      req.method === 'OPTIONS'
        ? preflight
        : !route
          ? missing
          : route === '/api/v1'
            ? identity
            : route.startsWith('/docs')
              ? docs
              : general;
    let timer: NodeJS.Timeout | undefined;
    try {
      const quota = await Promise.race([
        check(req),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('Counter deadline')), c.PROBE_TIMEOUT_MS);
        }),
      ]);
      if (!quota.isAllowed && quota.isExceeded) {
        reply.header('retry-after', String(Math.max(1, quota.ttlInSeconds)));
        return problem(req, reply, 429);
      }
    } catch {
      req.log.warn({ dependency: 'redis' }, 'Quota check unavailable');
      return problem(req, reply, 503);
    } finally {
      clearTimeout(timer);
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });
}
