// Explicit development provisioning only. Run with an existing private directory outside Git.
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, parse, isAbsolute } from 'node:path';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
if (!dir || !isAbsolute(dir)) throw Error('Provide an absolute private directory outside Git');
const directory = realpathSync(dir);
const workspace = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
for (let path = directory; path !== parse(path).root; path = dirname(path)) {
  if (path === workspace || existsSync(join(path, '.git')))
    throw Error('Choose a private directory outside the workspace and Git');
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const active = randomUUID();
const bundle = {
  active,
  privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  keys: [{ kid: active, pem: publicKey.export({ format: 'pem', type: 'spki' }) }],
  binding: randomBytes(32).toString('base64url'),
};
writeFileSync(join(directory, 'keys.json'), JSON.stringify(bundle), { flag: 'wx', mode: 0o600 });
