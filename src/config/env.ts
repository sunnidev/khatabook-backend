import { platformConfig } from './platform.ts';
import { authConfig } from './auth.ts';
import { isIP } from 'node:net';
import { z } from 'zod';

import { security, positiveSetting as number } from './security.ts';
function endpoint(kind: 'db' | 'redis') {
  return z.string().refine((value) => {
    try {
      const u = new URL(value);
      if (!u.hostname || u.port === '0' || u.hash || /\s/.test(value)) return false;
      decodeURIComponent(u.password);
      if (kind === 'redis')
        return (
          ['redis:', 'rediss:'].includes(u.protocol) &&
          /^\/(\d+)?$|^$/.test(u.pathname) &&
          !u.search
        );
      return (
        ['postgresql:', 'postgres:'].includes(u.protocol) &&
        u.username === 'kf_application' &&
        !!u.password &&
        /^\/[\w-]+$/.test(u.pathname) &&
        (!u.search || /^\?sslmode=(verify-full|disable)$/.test(u.search))
      );
    } catch {
      return false;
    }
  });
}
const schema = z
  .object({
    ...security,
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z
      .string()
      .refine((h) => isIP(h) !== 0 || h === 'localhost')
      .default('127.0.0.1'),
    PORT: number(3000, 65535),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: endpoint('db'),
    REDIS_URL: endpoint('redis'),
    SWAGGER_ENABLED: z.enum(['true', 'false']).optional(),
    DB_POOL_MAX: number(5, 100),
    CONNECT_TIMEOUT_MS: number(2000),
    DB_IDLE_MS: number(30000),
    DB_QUERY_MS: number(3000),
    DB_TRANSACTION_MS: number(5000),
    PROBE_TIMEOUT_MS: number(1000, 10000),
    SHUTDOWN_MS: number(10000),
  })
  .refine(
    (v) =>
      v.NODE_ENV !== 'production' || v.CORS_ALLOWED_ORIGINS.every((o) => o.startsWith('https://')),
    { path: ['CORS_ALLOWED_ORIGINS'] },
  )
  .transform((v) => ({
    ...v,
    SWAGGER_ENABLED:
      v.NODE_ENV !== 'production' &&
      (v.SWAGGER_ENABLED === 'true' ||
        (v.SWAGGER_ENABLED === undefined && v.NODE_ENV === 'development')),
  }));
export type Config = Readonly<
  z.output<typeof schema> & {
    auth: ReturnType<typeof authConfig>;
    platform: ReturnType<typeof platformConfig>;
  }
>;
export function loadConfig(input: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new Error(
      'Invalid configuration fields: ' +
        [...new Set(result.error.issues.map((i) => i.path[0]))].join(', '),
    );
  return Object.freeze({
    ...result.data,
    platform: platformConfig(input),
    auth: authConfig(input, result.data.CORS_ALLOWED_ORIGINS),
  });
}
