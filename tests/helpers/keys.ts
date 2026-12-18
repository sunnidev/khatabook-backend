import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export function signingPair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    kid,
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    pem: publicKey.export({ format: 'pem', type: 'spki' }),
  };
}
export function temporaryKeys() {
  const root = mkdtempSync(join(tmpdir(), 'kf-keys-'));
  const path = join(root, 'bundle.json');
  const key = signingPair('current');
  const binding = randomBytes(32).toString('base64url');
  function write(active = key, keys = [active]) {
    writeFileSync(
      path,
      JSON.stringify({
        active: active.kid,
        privateKey: active.privateKey,
        binding,
        keys: keys.map(({ kid, pem }) => ({ kid, pem })),
      }),
      { mode: 0o600 },
    );
  }
  write();
  const origin = 'https://app.example.test';
  const env = {
    AUTH_ENABLED: 'true',
    AUTH_KEYS_PATH: path,
    AUTH_ISSUER: 'https://issuer.example.test',
    AUTH_WEB_AUDIENCE: 'web',
    AUTH_MOBILE_AUDIENCE: 'mobile',
    AUTH_PLATFORM_AUDIENCE: 'platform',
    AUTH_WEB_ORIGIN: origin,
    CORS_ALLOWED_ORIGINS: origin,
    IDENTITY_DATABASE_URL: 'postgresql://kf_identity:' + randomUUID() + '@127.0.0.1:1/test',
  };
  return {
    env,
    key,
    write,
    close: () => {
      unlinkSync(path);
      rmdirSync(root);
    },
  };
}
