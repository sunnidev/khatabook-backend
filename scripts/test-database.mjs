import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { verify } from './verify-boundaries.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const bin = process.env.PG_BIN || '';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'khataflow-db-test-'));
const data = path.join(base, 'data');
const passwordFile = path.join(base, 'init-password');
const secret = () => randomBytes(32).toString('hex');
const password = secret();
const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject).listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});
const database = 'khataflow_phase04_test';
const url = (role, pass, db = database) =>
  'postgresql://' + role + ':' + pass + '@127.0.0.1:' + port + '/' + db;
function command(program, args, env = process.env) {
  const log = path.join(base, 'command.log');
  const fd = fs.openSync(log, 'w');
  try {
    execFileSync(program, args, {
      cwd: root,
      env,
      timeout: 90000,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } catch (error) {
    throw new Error(
      path.basename(program) +
        ' failed: ' +
        fs.readFileSync(log, 'utf8').replace(/postgres(?:ql)?:\/\/[^\s]+/g, '[database address]') +
        ' ' +
        (error.code || ''),
    );
  } finally {
    fs.closeSync(fd);
  }
}
function prisma(args, connection) {
  return command(process.execPath, ['node_modules/prisma/build/index.js', ...args], {
    ...process.env,
    DATABASE_URL: connection,
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
  });
}
const exe = (name) => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
let started = false;
const clients = [];
async function connect(uri) {
  const c = new pg.Client({ connectionString: uri });
  await c.connect();
  clients.push(c);
  return c;
}
try {
  fs.writeFileSync(passwordFile, password + '\n', { mode: 0o600 });
  command(exe('initdb'), [
    '-D',
    data,
    '-U',
    'fixture_admin',
    '--pwfile=' + passwordFile,
    '--auth=scram-sha-256',
    '--encoding=UTF8',
    '--locale=C',
  ]);
  fs.unlinkSync(passwordFile);
  command(exe('pg_ctl'), [
    '-D',
    data,
    '-l',
    path.join(base, 'postgres.log'),
    '-o',
    '-h 127.0.0.1 -p ' + port,
    '-w',
    'start',
  ]);
  started = true;
  const admin = await connect(url('fixture_admin', password, 'postgres'));
  const pass = {};
  const platform = process.argv.includes('--platform');
  const needAuth =
    platform ||
    process.argv.includes('--auth') ||
    process.argv.includes('--tenancy') ||
    process.argv.includes('--core');
  for (const role of [
    'kf_migrator',
    'kf_application',
    'kf_worker',
    ...(platform ? ['kf_platform'] : []),
    ...(needAuth ? ['kf_identity'] : []),
  ]) {
    pass[role] = secret();
    await admin.query(
      'CREATE ROLE ' +
        role +
        (role === 'kf_identity' || role === 'kf_platform' ? ' NOINHERIT' : '') +
        " LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '" +
        pass[role] +
        "'",
    );
  }
  await admin.query('CREATE DATABASE ' + database + ' OWNER kf_migrator');
  const migrationUrl = url('kf_migrator', pass.kf_migrator);
  prisma(['migrate', 'deploy'], migrationUrl);
  prisma(['migrate', 'deploy'], migrationUrl);
  prisma(['migrate', 'status'], migrationUrl);
  const owner = await connect(migrationUrl);
  assert.equal(
    (
      await owner.query(
        'SELECT count(*)::int AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL',
      )
    ).rows[0].n,
    5,
  );
  console.log('PASS fresh migration, repeat deploy and migration status');
  await owner.query("SELECT set_config('khata.fixture','disposable',false)");
  for (let i = 0; i < 2; i++)
    await owner.query(fs.readFileSync(path.join(root, 'prisma/seed/reference.sql'), 'utf8'));
  const combined = process.argv.includes('--combined');
  const tenancy = process.argv.includes('--tenancy');
  const core = process.argv.includes('--core');
  const authOnly = process.argv.includes('--auth') && !tenancy && !core;
  if (tenancy || core || platform) {
    // Apply strictly minimal D-023 + D-028 + D-035 grants (NOT test-roles.sql) to prove least-privilege boundaries.
    const { withRedis } = await import('./test-foundation.mjs');
    await owner.query(fs.readFileSync(path.join(root, 'scripts/local-grants.sql'), 'utf8'));
    await owner.query(fs.readFileSync(path.join(root, 'prisma/access/identity.sql'), 'utf8'));
    await owner.query(fs.readFileSync(path.join(root, 'prisma/access/tenancy.sql'), 'utf8'));
    await owner.query(fs.readFileSync(path.join(root, 'prisma/access/core-business.sql'), 'utf8'));
    await owner.query(fs.readFileSync(path.join(root, 'prisma/access/sync.sql'), 'utf8'));
    const extra = {};
    if (platform) {
      await owner.query(fs.readFileSync(path.join(root, 'prisma/access/platform.sql'), 'utf8'));
      await owner.query(fs.readFileSync(path.join(root, 'prisma/seed/disposable.sql'), 'utf8'));
      const { operators } = await import('./platform-fixtures.mjs');
      extra.KF_PLATFORM = url('kf_platform', pass.kf_platform);
      extra.KF_FACTOR = secret();
      extra.KF_OPERATORS = JSON.stringify(await operators(migrationUrl, extra.KF_FACTOR));
    }
    await withRedis(async (redis) => {
      const env = {
        ...process.env,
        KF_AUTH_TEST: url('kf_identity', pass.kf_identity),
        KF_AUTH_OWNER: migrationUrl,
        KF_AUTH_APP: url('kf_application', pass.kf_application),
        KF_AUTH_REDIS: redis,
        ...extra,
        KF_WORKER_APP: url('kf_worker', pass.kf_worker),
      };
      delete env.DATABASE_URL;
      delete env.IDENTITY_DATABASE_URL;
      delete env.REDIS_URL;
      const suites =
        platform && !core
          ? ['tests/platform']
          : core
            ? [
                'tests/core-business',
                ...(platform ? ['tests/platform'] : []),
                ...(combined
                  ? [
                      'tests/tenancy',
                      'tests/auth',
                      'tests/unit',
                      'tests/integration',
                      'tests/security',
                    ]
                  : []),
              ]
            : [
                'tests/tenancy',
                ...(combined
                  ? ['tests/auth', 'tests/unit', 'tests/integration', 'tests/security']
                  : []),
              ];
      execFileSync(
        process.execPath,
        ['node_modules/vitest/vitest.mjs', 'run', ...suites, '--coverage', '--no-file-parallelism'],
        { env, stdio: 'inherit', timeout: 420000, windowsHide: true },
      );
    });
    assert.equal(
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename IN ('kf_identity','kf_application')",
        )
      ).rows[0].n,
      0,
    );
    console.log('PASS identity and application pools released');
  }
  await owner.query(fs.readFileSync(path.join(root, 'prisma/access/test-roles.sql'), 'utf8'));
  await owner.query(fs.readFileSync(path.join(root, 'prisma/access/sync.sql'), 'utf8'));
  for (let i = 0; i < 2; i++)
    await owner.query(fs.readFileSync(path.join(root, 'prisma/seed/disposable.sql'), 'utf8'));
  console.log('PASS reference and two-business fixtures loaded twice');
  if (authOnly) {
    const { withRedis } = await import('./test-foundation.mjs');
    await owner.query(fs.readFileSync(path.join(root, 'prisma/access/identity.sql'), 'utf8'));
    await withRedis(async (redis) => {
      const env = {
        ...process.env,
        KF_AUTH_TEST: url('kf_identity', pass.kf_identity),
        KF_AUTH_OWNER: migrationUrl,
        KF_AUTH_APP: url('kf_application', pass.kf_application),
        KF_AUTH_REDIS: redis,
      };
      delete env.DATABASE_URL;
      delete env.IDENTITY_DATABASE_URL;
      delete env.REDIS_URL;
      execFileSync(
        process.execPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          'tests/auth',
          ...(combined ? ['tests/unit', 'tests/integration', 'tests/security'] : []),
          '--coverage',
          '--no-file-parallelism',
        ],
        { env, stdio: 'inherit', timeout: 240000, windowsHide: true },
      );
    });
    assert.equal(
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='kf_identity'",
        )
      ).rows[0].n,
      0,
    );
    console.log('PASS identity pool released');
  }
  if (process.argv.includes('--foundation')) {
    const { runFoundation } = await import('./test-foundation.mjs');
    await runFoundation(url('kf_application', pass.kf_application), owner);
  }
  await verify({
    appUrl: url('kf_application', pass.kf_application),
    workerUrl: url('kf_worker', pass.kf_worker),
    owner,
  });
  const archive = path.join(base, 'review.dump');
  const dbEnv = {
    ...process.env,
    PGHOST: '127.0.0.1',
    PGPORT: String(port),
    PGUSER: 'fixture_admin',
    PGPASSWORD: password,
  };
  command(exe('pg_dump'), ['-Fc', '-f', archive, database], dbEnv);
  await admin.query('CREATE DATABASE khataflow_restore OWNER kf_migrator');
  command(exe('pg_restore'), ['--exit-on-error', '-d', 'khataflow_restore', archive], dbEnv);
  const restored = await connect(url('kf_application', pass.kf_application, 'khataflow_restore'));
  assert.equal((await restored.query('SELECT count(*)::int AS n FROM journals')).rows[0].n, 0);
  await restored.query('BEGIN');
  await restored.query(
    "SELECT set_config('khata.tenant_id','10000000-0000-4000-8000-000000000001',true)",
  );
  const balance = await restored.query(
    "SELECT count(DISTINCT journal_id)::int AS journals, sum(CASE side WHEN 'DEBIT' THEN amount ELSE -amount END) AS net FROM journal_lines",
  );
  assert(balance.rows[0].journals >= 4);
  assert.equal(Number(balance.rows[0].net), 0);
  await restored.query('ROLLBACK');
  console.log('PASS disposable logical restore retained posted balances and fail-closed RLS');
} finally {
  await Promise.allSettled(clients.map((c) => c.end()));
  if (started) command(exe('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
  const target = fs.realpathSync(base);
  if (
    path.dirname(target).toLowerCase() === fs.realpathSync(os.tmpdir()).toLowerCase() &&
    path.basename(target).startsWith('khataflow-db-test-')
  ) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}
