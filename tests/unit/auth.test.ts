import { expect, it, afterAll, vi } from 'vitest';
import { randomUUID, createPrivateKey } from 'node:crypto';
import { SignJWT } from 'jose';
import { config } from '../helpers/fixture.ts';
import { temporaryKeys, signingPair } from '../helpers/keys.ts';
import { secret, tokenService } from '../../src/modules/auth/tokens.ts';
import { passwordService, email, newPassword } from '../../src/modules/auth/password.ts';
import { dispatcher } from '../../src/modules/auth/mail.ts';

const keys = temporaryKeys();
afterAll(() => keys.close());
const c = config(keys.env).auth;
if (!c) throw Error('Invalid test setup');
const issuer = tokenService(c);
const uid = randomUUID(),
  sid = randomUUID();
it('rejects malformed auth settings and insecure cost reductions', () => {
  for (const change of [
    { AUTH_ENABLED: 'yes' },
    { AUTH_WEB_ORIGIN: 'http://app.example.test' },
    { AUTH_MOBILE_AUDIENCE: 'web' },
    { AUTH_ABSOLUTE_SECONDS: '3600' },
    { ARGON2_MEMORY_KIB: '19455' },
    { ARGON2_TIME_COST: '1' },
    { IDENTITY_DATABASE_URL: keys.env.IDENTITY_DATABASE_URL.replace('kf_identity', 'kf_migrator') },
  ]) {
    expect(() => config({ ...keys.env, ...change })).toThrow(
      'Invalid authentication configuration',
    );
  }
});
it('preserves passphrase spaces and canonicalizes only NFC and email case', () => {
  expect(email.parse('  TeST.A+B@example.test ')).toBe('test.a+b@example.test');
  expect(newPassword.parse(' e\u0301' + ' hello '.repeat(12))).toBe(' é' + ' hello '.repeat(12));
  for (const value of [
    'a'.repeat(15),
    'passwordpassword',
    'a'.repeat(256) + 'b',
    '\ud800' + 'b'.repeat(20),
  ])
    expect(newPassword.safeParse(value).success).toBe(false);
});
it('uses independent salts and compares the full normalized value', async () => {
  const service = passwordService(c);
  await service.ready;
  const p = 'سلام ' + secret().repeat(4) + '  ';
  const a = await service.encode(p),
    b = await service.encode(p);
  expect(a).toMatch(/^\$argon2id\$/);
  expect(a === b).toBe(false);
  expect(await service.check(p, a)).toBe(true);
  expect(await service.check(p.trim(), a)).toBe(false);
  expect(await service.check(p, undefined)).toBe(false);
  expect(await service.check(p, 'malformed')).toBe(false);
  expect(service.needsUpgrade(a)).toBe(false);
  expect(service.needsUpgrade(a.replace('m=32768', 'm=19456'))).toBe(true);
});
it('bounds simultaneous native work and releases capacity', async () => {
  const service = passwordService({ ...c, AUTH_HASH_CONCURRENCY: 1 });
  await service.ready;
  const first = service.encode(secret());
  await expect(service.encode(secret())).rejects.toMatchObject({ status: 503 });
  await first;
  expect((await service.encode(secret())).startsWith('$argon2id$')).toBe(true);
});
it('verifies the intended audience only and rejects bad signatures', async () => {
  const token = await issuer.issue(uid, sid, 'web');
  expect(await issuer.validate(token, 'web')).toMatchObject({ sub: uid, sid });
  for (const bad of ['bad', token.slice(0, -10) + '1234567890', token + '.extra'])
    await expect(issuer.validate(bad, 'web')).rejects.toMatchObject({ status: 401 });
  await expect(issuer.validate(token, 'mobile')).rejects.toMatchObject({ status: 401 });
});
it('allows an approved overlap and rejects retired or withdrawn keys immediately', async () => {
  const old = await issuer.issue(uid, sid, 'mobile');
  const replacement = signingPair('new');
  try {
    keys.write(replacement, [replacement, keys.key]);
    const overlap = tokenService(c);
    expect((await overlap.validate(old, 'mobile')).sub).toBe(uid);
    const current = await overlap.issue(uid, sid, 'mobile');
    await expect(issuer.validate(current, 'mobile')).rejects.toMatchObject({ status: 401 });
    keys.write(replacement);
    const retired = tokenService(c);
    await expect(retired.validate(old, 'mobile')).rejects.toMatchObject({ status: 401 });
    expect((await retired.validate(current, 'mobile')).sid).toBe(sid);
    keys.write(keys.key, [replacement]);
    expect(() => tokenService(c)).toThrow();
  } finally {
    keys.write();
  }
});
const now = Math.floor(Date.now() / 1000);
it.each([
  'missing',
  'expired',
  'issuer',
  'platform',
  'future',
  'type',
  'algorithm',
  'lifetime',
  'kid',
])('rejects invalid JWT profile %s', async (kind) => {
  const jwt = new SignJWT(kind === 'missing' ? {} : { sid })
    .setSubject(uid)
    .setIssuedAt(kind === 'future' ? now + 100 : now)
    .setNotBefore(now)
    .setExpirationTime(kind === 'expired' ? now - 10 : kind === 'lifetime' ? now + 400 : now + 300)
    .setJti(randomUUID())
    .setIssuer(kind === 'issuer' ? 'https://wrong.example.test' : c.AUTH_ISSUER)
    .setAudience(kind === 'platform' ? c.AUTH_PLATFORM_AUDIENCE : c.AUTH_MOBILE_AUDIENCE);
  const value = await jwt
    .setProtectedHeader({
      kid: kind === 'kid' ? 'unknown' : keys.key.kid,
      typ: kind === 'type' ? 'refresh' : 'at+jwt',
      alg: kind === 'algorithm' ? 'HS256' : 'EdDSA',
    })
    .sign(kind === 'algorithm' ? Buffer.from(secret()) : createPrivateKey(keys.key.privateKey));
  await expect(issuer.validate(value, 'mobile')).rejects.toMatchObject({ status: 401 });
});
it('rejects cross-session, malformed and expired CSRF tokens', () => {
  const binding = secret(),
    proof = issuer.csrf(binding);
  issuer.checkCsrf(binding, proof);
  expect(() => issuer.checkCsrf(secret(), proof)).toThrow();
  expect(() => issuer.checkCsrf(binding, proof + 'x')).toThrow();
  vi.useFakeTimers();
  try {
    vi.advanceTimersByTime(601000);
    expect(() => issuer.checkCsrf(binding, proof)).toThrow();
  } finally {
    vi.useRealTimers();
  }
});
it('handles transport failures without forwarding the secret to the logger', async () => {
  const marker = secret(),
    failed = vi.fn();
  const mail = dispatcher(
    () => Promise.reject(Error(marker)),
    () => {
      failed();
    },
  );
  mail.deliver({ purpose: 'VERIFY', email: 'person@example.test', proof: marker });
  await mail.close();
  expect(failed.mock.calls).toEqual([[]]);
});
