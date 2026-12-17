import { buildApp } from './app.ts';
import { loadConfig } from './config/env.ts';
import { installShutdown } from './shared/shutdown.ts';
import pino from 'pino';

async function main() {
  const config = loadConfig();
  const app = buildApp(config);
  const stop = installShutdown(app, config.SHUTDOWN_MS);
  try {
    await app.listen({ host: config.HOST, port: config.PORT });
    app.log.info({ port: config.PORT }, 'Listener started');
  } catch {
    app.log.fatal('Listener startup failed');
    process.exitCode = 1;
    await stop();
  }
}
main().catch(() => {
  pino().fatal('Invalid configuration or bootstrap failure');
  process.exitCode = 1;
});
