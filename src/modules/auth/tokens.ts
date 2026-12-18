import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { ApplicationError } from '../../shared/problems.ts';
import type { AuthConfig } from '../../config/auth.ts';

export type Client = 'web' | 'mobile';
export const secret = () => randomBytes(32).toString('base64url');
const kid = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const bundle = z.strictObject({
  active: kid,
  privateKey: z.string(),
  keys: z
    .array(z.strictObject({ kid, pem: z.string() }))
    .min(1)
    .max(8),
  binding: z.string().regex(/^[\w-]{43}$/),
});
const claims = z.strictObject({
  sub: z.uuid(),
  sid: z.uuid(),
  iss: z.string(),
  aud: z.string(),
  exp: z.int(),
  iat: z.int(),
  nbf: z.int(),
  jti: z.uuid(),
});
const header = z.strictObject({ alg: z.literal('EdDSA'), typ: z.literal('at+jwt'), kid });
export function tokenService(c: AuthConfig) {
  const config = bundle.parse(JSON.parse(readFileSync(c.AUTH_KEYS_PATH, 'utf8')));
  const signing = createPrivateKey(config.privateKey);
  const keys = new Map(
    config.keys.map(({ kid, pem }) => {
      if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Invalid public key');
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ed25519') throw Error('Invalid signing algorithm');
      return [kid, key];
    }),
  );
  const active = keys.get(config.active);
  if (!active || keys.size !== config.keys.length || !active.equals(createPublicKey(signing)))
    throw Error('Invalid signing set');
  const scope = (client: Client) =>
    client === 'web' ? c.AUTH_WEB_AUDIENCE : c.AUTH_MOBILE_AUDIENCE;
  const mac = (purpose: string, ...values: string[]) =>
    createHmac('sha256', Buffer.from(config.binding, 'base64url'))
      .update(JSON.stringify([purpose, ...values]))
      .digest('base64url');
  const issue = (user: string, sid: string, client: Client) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: config.active })
      .setSubject(user)
      .setIssuer(c.AUTH_ISSUER)
      .setAudience(scope(client))
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + c.AUTH_ACCESS_SECONDS)
      .sign(signing);
  };
  async function validate(token: string, client: Client) {
    try {
      const { payload } = await jwtVerify(
        token,
        (h) => {
          const key = keys.get(header.parse(h).kid);
          if (!key) throw Error('Unknown key');
          return key;
        },
        {
          algorithms: ['EdDSA'],
          issuer: c.AUTH_ISSUER,
          audience: scope(client),
          clockTolerance: 3,
          maxTokenAge: c.AUTH_ACCESS_SECONDS,
          typ: 'at+jwt',
        },
      );
      const data = claims.parse(payload);
      if (
        data.nbf !== data.iat ||
        data.exp <= data.iat ||
        data.exp - data.iat > c.AUTH_ACCESS_SECONDS
      )
        throw Error('Invalid window');
      return data;
    } catch {
      throw new ApplicationError(401);
    }
  }
  function csrf(binding: string) {
    const stamp = String(Date.now());
    return stamp + '.' + mac('csrf', binding, stamp);
  }
  function checkCsrf(binding: string, proof: string) {
    const [stamp = '', sig = '', ...extra] = proof.split('.');
    const age = Date.now() - Number(stamp);
    const expected = Buffer.from(mac('csrf', binding, stamp));
    if (
      !binding ||
      extra.length ||
      !/^\d{13}$/.test(stamp) ||
      age < 0 ||
      age > 600000 ||
      Buffer.byteLength(sig) !== expected.length ||
      !timingSafeEqual(Buffer.from(sig), expected)
    )
      throw new ApplicationError(403);
  }
  return { issue, validate, mac, csrf, checkCsrf };
}
export type Tokens = ReturnType<typeof tokenService>;
