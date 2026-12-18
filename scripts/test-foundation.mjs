import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

function docker(...args) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  }).trim();
}

export async function withRedis(run) {
  const id = docker(
    'run',
    '--rm',
    '-d',
    '-p',
    '127.0.0.1::6379',
    'redis:8-alpine',
    'redis-server',
    '--save',
    '',
    '--appendonly',
    'no',
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  try {
    const address = docker('port', id, '6379/tcp');
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    console.log(docker('exec', id, 'redis-server', '--version'));
    await run('redis://' + address);
  } finally {
    docker('stop', '-t', '2', id);
  }
}

export async function runFoundation(appUrl, owner) {
  await withRedis(async (redisUrl) => {
    const marker = randomUUID();
    const env = {
      ...process.env,
      KF_FIXTURE: marker,
      KF_DATABASE: appUrl,
      KF_REDIS: redisUrl,
    };
    delete env.DATABASE_URL;
    delete env.REDIS_URL;
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'tests/database'], {
      env,
      stdio: 'inherit',
      timeout: 100000,
      windowsHide: true,
    });
    const active = await owner.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND usename='kf_application'",
    );
    assert.equal(active.rows[0].n, 0);
    console.log('PASS all application connections released');
  });
}
