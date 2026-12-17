import type { FastifyInstance } from 'fastify';
export function readiness(app: FastifyInstance, timeout: number) {
  let pending: Promise<boolean> | undefined;
  async function check(dependency: 'database' | 'cache') {
    let timer: NodeJS.Timeout | undefined;
    try {
      const ready = await Promise.race([
        app[dependency].ready(),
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
    (pending ??= Promise.all([check('database'), check('cache')])
      .then((results) => results.every(Boolean))
      .finally(() => {
        pending = undefined;
      }));
}
