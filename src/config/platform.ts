import { z } from 'zod';
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const options = z.object({
  PLATFORM_DATABASE_URL: z
    .string()
    .refine((v) =>
      /^postgres(?:ql)?:\/\/kf_platform:[a-zA-Z0-9_-]{24,}@127\.0\.0\.1:\d+\/[\w-]+$/.test(v),
    ),
  PLATFORM_SIGNING_KEY: hex,
  PLATFORM_FACTOR_KEY: hex,
  PLATFORM_STATE_KEY: hex,
});
export function platformConfig(input: NodeJS.ProcessEnv) {
  if (input.PLATFORM_ENABLED === undefined || input.PLATFORM_ENABLED === 'false') return;
  const config = options.safeParse(input);
  if (
    !config.success ||
    input.PLATFORM_ENABLED !== 'true' ||
    input.AUTH_ENABLED !== 'true' ||
    input.NODE_ENV === 'production'
  )
    throw Error('Invalid platform configuration');
  const p = config.data;
  if (new Set([p.PLATFORM_SIGNING_KEY, p.PLATFORM_FACTOR_KEY, p.PLATFORM_STATE_KEY]).size !== 3)
    throw Error('Separate platform keys required');
  const db = new URL(p.PLATFORM_DATABASE_URL);
  for (const conn of [input.DATABASE_URL, input.IDENTITY_DATABASE_URL]) {
    const source = new URL(conn ?? '');
    if (
      source.host !== db.host ||
      source.pathname !== db.pathname ||
      source.password === db.password
    )
      throw Error('Invalid operator pool boundary');
  }
  return Object.freeze(p);
}
export type PlatformConfig = NonNullable<ReturnType<typeof platformConfig>>;
