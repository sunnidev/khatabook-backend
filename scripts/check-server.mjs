// Run after build. Probe the two entry points without connecting to an existing database.
import { withRedis } from './test-foundation.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, writeFile, appendFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const directory = await mkdtemp(join(tmpdir(), 'kf-server-'));
const hook = join(directory, 'control.mjs');
const signal = join(directory, 'signal');
// Windows cannot deliver Unix termination signals to a child via process.kill.
// Have the child emit the selected signal locally. The real container also handles OS SIGTERM.
await writeFile(
  hook,
  `import {existsSync,readFileSync} from 'node:fs'
const filename=${JSON.stringify(signal)}
const interval=setInterval(()=>{
 if(existsSync(filename)){
  const sig=readFileSync(filename,'utf8')
  if(sig){clearInterval(interval);process.emit(sig)}
 }
},50)
interval.unref()
setTimeout(()=>process.emit('SIGTERM'),45000).unref()
`,
);
const secret = randomUUID();
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
const base = 'http://127.0.0.1:' + port;
const env = {
  ...process.env,
  HOST: '127.0.0.1',
  PORT: String(port),
  DATABASE_URL: 'postgresql://kf_application:' + secret + '@127.0.0.1:1/unused',
  REDIS_URL: 'redis://127.0.0.1:1',
  LOG_LEVEL: 'info',
};
function start(args, extra) {
  const child = spawn(process.execPath, args, {
    env: { ...env, ...extra },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      log += data;
    });
  const ended = once(child, 'exit');
  return {
    child,
    ended,
    logs: () => log,
    async check(message, n = 1) {
      for (let i = 0; i < 220; i++) {
        if (log.split(message).length > n) return;
        if (child.exitCode !== null) break;
        await wait(100);
      }
      throw Error('Missing ' + message + ' in ' + log.replaceAll(secret, '[hidden]').slice(-500));
    },
  };
}
try {
  for (const extra of [
    { DATABASE_URL: '' },
    { CORS_ALLOWED_ORIGINS: 'https://' + secret + '@invalid.test' },
    {},
  ]) {
    const failure = start(['dist/src/server.js'], extra);
    assert.equal((await failure.ended)[0], 1);
    assert(!failure.logs().includes(secret));
  }
  console.log('PASS invalid configuration and occupied port fail safely');
  probe.close();
  await once(probe, 'close');
  const deadline = start(
    [
      '--input-type=module',
      '-e',
      `
    import {buildApp} from './dist/src/app.js';
    import {loadConfig} from './dist/src/config/env.js';
    import {installShutdown} from './dist/src/shared/shutdown.js';
    const app=buildApp(loadConfig());
    app.addHook('onClose',()=>new Promise(()=>{}));
    await app.ready();
    await installShutdown(app,100)();
  `,
    ],
    { NODE_ENV: 'test' },
  );
  assert.equal((await deadline.ended)[0], 1);
  assert(deadline.logs().includes('Shutdown deadline exceeded'));
  console.log('PASS enforced shutdown deadline');
  await withRedis(async (REDIS_URL) => {
    for (const dev of [true, false]) {
      const args = dev
        ? ['--env-file-if-exists=.env', '--watch', 'src/server.ts']
        : ['dist/src/server.js'];
      const run = start(['--import', pathToFileURL(hook).href, ...args], {
        REDIS_URL,
        NODE_ENV: dev ? 'development' : 'production',
      });
      try {
        await run.check('Listener started');
        assert.equal((await fetch(base + '/health/live')).status, 200);
        assert.equal((await fetch(base + '/docs/json')).status, dev ? 200 : 404);
        if (dev) {
          await appendFile(hook, '\n// watch probe\n');
          await run.check('Listener started', 2);
          assert.equal((await fetch(base + '/api/v1')).status, 200);
        }
        await writeFile(signal, dev ? 'SIGINT' : 'SIGTERM');
        await run.check('Shutdown complete');
        assert(!run.logs().includes(secret));
        if (!dev) assert.equal((await run.ended)[0], 0);
        console.log(
          dev ? 'PASS development watch reload and SIGINT' : 'PASS compiled startup and SIGTERM',
        );
      } finally {
        if (run.child.exitCode === null) run.child.kill();
        await run.ended;
        await unlink(signal).catch(() => {});
      }
    }
  });
} finally {
  if (probe.listening) probe.close();
  await unlink(hook);
  await rmdir(directory);
}
