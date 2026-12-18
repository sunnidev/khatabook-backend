import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Config } from '../../config/env.ts';
import type { AuthConfig } from '../../config/auth.ts';
import type { Tokens } from './tokens.ts';
import type { Store } from '../../infrastructure/database/identity.ts';
import { problem, ApplicationError } from '../../shared/problems.ts';
import { setTimeout as delay } from 'node:timers/promises';

export function abuse(
  app: FastifyInstance,
  c: Config,
  a: AuthConfig,
  tokens: Tokens,
  store: Store,
) {
  return async (req: FastifyRequest, reply: FastifyReply, purpose: string, value: string) => {
    const login = purpose === 'login';
    const window = login ? a.AUTH_LOGIN_WINDOW_SECONDS * 1000 : 60000;
    const budget = login
      ? a.AUTH_LOGIN_ATTEMPTS
      : purpose === 'refresh'
        ? 30
        : purpose === 'resend' || purpose === 'forgot' || purpose === 'invite-resend'
          ? 1
          : purpose === 'tenant-create' ||
              purpose === 'invite-create' ||
              purpose === 'invite-accept'
            ? 20
            : 5;
    const key = (kind: string, subject: string) =>
      [c.RATE_LIMIT_NAMESPACE, c.NODE_ENV, 'auth', purpose, kind, tokens.mac(kind, subject)].join(
        ':',
      );
    const counters = Promise.all([
      app.cache.count(key('ip', req.ip), window),
      app.cache.count(key('subject', value), window),
    ]);
    let timer: NodeJS.Timeout | undefined;
    try {
      const [ip, subject] = await Promise.race([
        counters,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ApplicationError(503)), c.PROBE_TIMEOUT_MS);
        }),
      ]);
      const ttl = Math.max(
        ip.current > (login ? budget : Math.max(10, budget)) ? ip.ttl : -1,
        subject.current > budget ? subject.ttl : -1,
      );
      if (ttl >= 0) {
        if (login)
          await store.transaction((r) =>
            r.audit(req.id, 'LOGIN_RATE_LIMITED', undefined, undefined, 'DENIED'),
          );
        reply.header('retry-after', String(Math.max(1, Math.ceil(ttl / 1000))));
        await problem(req, reply, 429);
        return false;
      }
      if (login && subject.current > 2) await delay(Math.min(250, (subject.current - 2) * 30));
      return true;
    } catch {
      throw new ApplicationError(503);
    } finally {
      clearTimeout(timer);
    }
  };
}
