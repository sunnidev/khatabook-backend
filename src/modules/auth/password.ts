import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '../../shared/problems.ts';
import type { AuthConfig } from '../../config/auth.ts';

export const email = z
  .string()
  .max(320)
  .regex(/^[\x20-\x7e]+$/)
  .meta({
    examples: ['reader@example.test'],
    description:
      'ASCII email, trimmed and lowercased before validation. Maximum 254 characters after normalization.',
  })
  .trim()
  .toLowerCase()
  .pipe(
    z
      .email()
      .max(254)
      .regex(/^[\x21-\x7e]+$/),
  );
export const password = z
  .string()
  .max(512)
  .refine((p) => p.isWellFormed())
  .normalize('NFC')
  .refine((p) => Array.from(p).length <= 256);
const common = new Set([
  'password123456789',
  'correct horse battery staple',
  'letmeinletmeinletmein',
  'qwertyuiopasdfgh',
  '12345678901234567890',
  'passwordpassword',
]);
export const newPassword = password.refine(
  (p) =>
    Array.from(p).length >= 15 &&
    p.trim().length > 0 &&
    !common.has(p.toLowerCase()) &&
    !/^(.)\1+$/su.test(p) &&
    !/^1234567890\d+$/.test(p),
  'Choose a longer, less common passphrase.',
);

export function passwordService(c: AuthConfig) {
  const opts = {
    algorithm: 2,
    memoryCost: c.ARGON2_MEMORY_KIB,
    timeCost: c.ARGON2_TIME_COST,
    parallelism: c.ARGON2_PARALLELISM,
    outputLen: 32,
  };
  let active = 0;
  async function limited<T>(work: () => Promise<T>) {
    if (active >= c.AUTH_HASH_CONCURRENCY) throw new ApplicationError(503);
    active++;
    try {
      return await work();
    } finally {
      active--;
    }
  }
  const encode = (value: string) => limited(() => hash(value, { ...opts, salt: randomBytes(16) }));
  const dummy = encode(randomBytes(32).toString('hex'));
  const prefix =
    '$argon2id$v=19$m=' + opts.memoryCost + ',t=' + opts.timeCost + ',p=' + opts.parallelism + '$';
  return {
    encode,
    ready: dummy.then(() => undefined),
    needsUpgrade: (encoded: string) => !encoded.startsWith(prefix),
    async check(value: string, encoded?: string) {
      const match = encoded?.match(
        /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
      );
      const valid =
        match && Number(match[1]) <= 65536 && Number(match[2]) <= 6 && Number(match[3]) <= 2;
      const candidate = valid && encoded ? encoded : await dummy;
      return (await limited(() => verify(candidate, value))) && !!valid;
    },
  };
}
