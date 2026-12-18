import type { FastifyInstance } from 'fastify';
declare module 'fastify' {
  interface FastifyInstance {
    identityReady?: () => Promise<boolean>;
  }
}
export function readiness(app: FastifyInstance, timeout: number) {
  let pending: Promise<boolean> | undefined;
  async function check(dependency: 'database' | 'cache' | 'identity') {
    let timer: NodeJS.Timeout | undefined;
    try {
      const ready = await Promise.race([
        dependency === 'identity'
          ? (app.identityReady?.() ?? Promise.resolve(false))
          : app[dependency].ready(),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeout);
        }),
      ]);
      if (ready) return true;
    } catch {
      /* Only the failed service label may reach the log. */
    } finally {
      clearTimeout(timer);
    }
    app.log.warn({ dependency }, 'Readiness check failed');
    return false;
  }
  return () =>
    (pending ??= Promise.all([
      check('database'),
      check('cache'),
      ...(app.identityReady ? [check('identity')] : []),
    ])
      .then((results) => results.every(Boolean))
      .finally(() => {
        pending = undefined;
      }));
}
