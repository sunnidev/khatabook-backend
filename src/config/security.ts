import { isIP } from 'node:net';
import { z } from 'zod';

export const positiveSetting = (fallback: number, max = 120000, min = 1) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().min(min).max(max))
    .default(fallback);

export function origin(value: string) {
  if (!/^https?:\/\/[^/?#@\\%*,\s]+$/i.test(value) || value.endsWith(':')) return;
  try {
    const u = new URL(value);
    if (u.port === '0' || u.hostname.length > 253) return;
    if (
      !u.hostname.startsWith('[') &&
      u.hostname.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      return;
    return u.origin;
  } catch {
    return;
  }
}

function network(entry: string) {
  const [address = '', bits, ...extra] = entry.split('/');
  const family = isIP(address);
  if (!family || address.includes('%') || extra.length) return false;
  return (
    bits === undefined || (/^[1-9]\d{0,2}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128))
  );
}
const list = (entry: z.ZodType<string, string>) =>
  z
    .string()
    .max(4096)
    .default('')
    .transform((v) => (v === '' ? [] : v.split(',').map((s) => s.trim())))
    .pipe(z.array(entry).max(32))
    .readonly();

export const security = {
  CORS_ALLOWED_ORIGINS: list(
    z
      .string()
      .refine((v) => !!origin(v))
      .transform((v) => origin(v)!),
  ),
  TRUSTED_PROXY_CIDRS: list(z.string().refine(network)),
  SECURITY_HSTS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RATE_LIMIT_MAX: positiveSetting(120, 100000),
  RATE_LIMIT_WINDOW_MS: positiveSetting(60000, 3600000, 1000),
  RATE_LIMIT_NAMESPACE: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .default('khataflow'),
  REQUEST_BODY_LIMIT_BYTES: positiveSetting(65536, 1048576, 1024),
  REQUEST_TIMEOUT_MS: positiveSetting(15000, 120000, 1000),
  CONNECTION_TIMEOUT_MS: positiveSetting(10000, 120000, 500),
  KEEP_ALIVE_TIMEOUT_MS: positiveSetting(5000, 60000, 500),
};
export const limits = { headers: 16384, url: 2048, queryPairs: 20 } as const;
