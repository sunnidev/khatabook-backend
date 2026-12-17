import type { FastifyInstance } from 'fastify';
export function installShutdown(app: FastifyInstance, deadline: number) {
  let closing: Promise<void> | undefined;
  async function close() {
    app.log.info('Draining HTTP server');
    const timer = setTimeout(() => {
      app.log.fatal('Shutdown deadline exceeded');
      process.exit(1);
    }, deadline);
    try {
      await app.close();
      clearTimeout(timer);
      app.log.info('Shutdown complete');
    } catch {
      app.log.error('Shutdown failed');
      process.exitCode = 1;
    } finally {
      timer.unref();
      process.off('SIGTERM', handle);
      process.off('SIGINT', handle);
    }
  }
  function stop() {
    return (closing ??= close());
  }
  function handle() {
    void stop();
  }
  process.on('SIGTERM', handle);
  process.on('SIGINT', handle);
  return stop;
}
