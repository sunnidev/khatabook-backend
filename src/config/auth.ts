import { z } from 'zod';
import { origin, positiveSetting as n } from './security.ts';
import { isAbsolute } from 'node:path';

const https = z.string().refine((v) => v.startsWith('https://') && origin(v) === v);
const audience = z.string().regex(/^[a-zA-Z0-9._:-]{3,96}$/);
const enabled = z
  .object({
    IDENTITY_DATABASE_URL: z.string().refine((value) => {
      try {
        const u = new URL(value);
        decodeURIComponent(u.password);
        return (
          /^postgres(ql)?:$/.test(u.protocol) &&
          u.username === 'kf_identity' &&
          !!u.password &&
          !!u.hostname &&
          u.port !== '0' &&
          /^\/[\w-]+$/.test(u.pathname) &&
          !u.hash &&
          (!u.search || u.search === '?sslmode=verify-full') &&
          !/\s/.test(value)
        );
      } catch {
        return false;
      }
    }),
    IDENTITY_POOL_MAX: n(4, 16),
    AUTH_ISSUER: https,
    AUTH_WEB_ORIGIN: https,
    AUTH_WEB_AUDIENCE: audience,
    AUTH_MOBILE_AUDIENCE: audience,
    AUTH_PLATFORM_AUDIENCE: audience,
    AUTH_KEYS_PATH: z.string().refine(isAbsolute),
    AUTH_ACCESS_SECONDS: n(300, 900, 60),
    AUTH_IDLE_SECONDS: n(604800, 2592000, 900),
    AUTH_ABSOLUTE_SECONDS: n(2592000, 7776000, 3600),
    AUTH_VERIFY_SECONDS: n(86400, 172800, 60),
    AUTH_RESET_SECONDS: n(900, 1800, 60),
    TENANT_INVITE_SECONDS: n(604800, 2592000, 300),
    AUTH_LOGIN_ATTEMPTS: n(10, 30, 2),
    AUTH_LOGIN_WINDOW_SECONDS: n(900, 3600, 60),
    AUTH_HASH_CONCURRENCY: n(2, 4),
    ARGON2_MEMORY_KIB: n(32768, 65536, 19456),
    ARGON2_TIME_COST: n(3, 6, 2),
    ARGON2_PARALLELISM: n(1, 2),
    AUTH_LOCAL_MAIL_PORT: n(8025, 65535, 1024),
  })
  .refine(
    (v) =>
      new Set([v.AUTH_WEB_AUDIENCE, v.AUTH_MOBILE_AUDIENCE, v.AUTH_PLATFORM_AUDIENCE]).size === 3 &&
      v.AUTH_ACCESS_SECONDS <= v.AUTH_IDLE_SECONDS &&
      v.AUTH_IDLE_SECONDS <= v.AUTH_ABSOLUTE_SECONDS,
  );
export type AuthConfig = Readonly<z.infer<typeof enabled>>;
export function authConfig(
  input: NodeJS.ProcessEnv,
  origins: readonly string[],
): AuthConfig | undefined {
  if (input.AUTH_ENABLED === undefined || input.AUTH_ENABLED === 'false') return;
  const parsed = enabled.safeParse(input);
  if (
    input.AUTH_ENABLED !== 'true' ||
    !parsed.success ||
    !origins.includes(parsed.data.AUTH_WEB_ORIGIN)
  )
    throw Error('Invalid authentication configuration');
  return Object.freeze(parsed.data);
}
