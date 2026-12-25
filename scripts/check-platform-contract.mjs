import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const contractPath = fileURLToPath(new URL('../docs/openapi.json', import.meta.url));
const platform = '/api/v1/platform/';
const methods = new Set(['get', 'put', 'patch', 'post', 'delete', 'options', 'head', 'trace']);

// Pin the approved Phase 10 wire contract even after both repositories update their snapshots.
// Only JSON object ordering is normalized. Arrays, descriptions and security objects are retained.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

function operations(paths) {
  return Object.entries(paths).flatMap(([path, item]) =>
    Object.keys(item)
      .filter((method) => methods.has(method))
      .map((method) => method.toUpperCase() + ' ' + path),
  );
}

export function checkInheritedContract(spec) {
  assert.equal(spec.openapi, '3.1.0');
  const paths = Object.fromEntries(
    Object.entries(spec.paths).filter(([path]) =>
      !path.startsWith(platform) &&
      path !== '/api/v1/tenants/{tenantId}/sync/devices' &&
      path !== '/api/v1/tenants/{tenantId}/sync/changes'
    ),
  );
  assert.equal(Object.keys(paths).length, 64, 'Inherited path count changed');
  assert.equal(operations(paths).length, 82, 'Inherited operation count changed');

  // The baseline schemas are inline. New component names may be added for platform operations.
  const securitySchemes = Object.fromEntries(
    ['bearerAuth', 'webAccess', 'webRefresh'].map((key) => [
      key,
      spec.components.securitySchemes[key],
    ]),
  );
  const inherited = {
    paths,
    securitySchemes,
    security: spec.security,
    servers: spec.servers,
  };
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical(inherited)))
    .digest('hex');
  assert.equal(
    digest,
    '4d84dd791cb211b288aab92c9956dd3f1839de55bfb8fb3a91a7a9b2c546341f',
    'Inherited operation, server or security definition changed',
  );
  return operations(spec.paths)
    .filter((op) => op.split(' ')[1].startsWith(platform))
    .sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? contractPath;
  const additions = checkInheritedContract(JSON.parse(readFileSync(file, 'utf8')));
  console.log('PASS 82 inherited operations on 64 paths and their security definitions');
  console.log('Platform operations for separate scope review:', additions.length);
  for (const op of additions) console.log(op);
}
