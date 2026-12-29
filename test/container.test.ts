import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock } from '../src/utils.js';
import { MemoryVault } from '../src/vault.js';

test('container entrypoint initializes only empty volumes and preserves the vault on restart',
  { skip: process.platform === 'win32', timeout: 30000 }, async t => {
  await mkdir('.scratch', { recursive: true });
  const root = await mkdtemp(resolve('.scratch/container-')), cwd = resolve(root,'vault');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(cwd);
  const secret = resolve(root,'key');
  const start = () => spawn('sh', [resolve('scripts/container-start.sh'), 'serve', '--port','0'], {
    cwd, env: { PATH: process.env.PATH, MEMOBRANCH_SECRET_PATH: secret }
  });
  assert.equal((await once(start(),'exit'))[0], 1);
  await writeFile(secret, randomBytes(32).toString('hex'), { mode: 0o600 });
  const file = resolve(cwd,'\n');
  await writeFile(file, 'test');
  assert.equal((await once(start(),'exit'))[0], 1);
  await rm(file);
  let config: string | undefined;
  for (let i = 0; i < 2; i++) {
    const process = start(), closed = once(process,'exit');
    try {
      let output = '';
      const port = await new Promise<number>((accept, reject) => {
        process.stdout.on('data', chunk => {
          output += chunk;
          const match = /"port": *(\d+)/.exec(output);
          if (match) accept(Number(match[1]));
        });
        process.once('exit', () => reject(new Error('Service exited before readiness')));
      });
      assert.equal((await fetch('http://127.0.0.1:' + port + '/healthz')).status, 200);
      const current = await readFile(resolve(cwd,'agent-memory.json'),'utf8');
      if (config) assert.equal(current, config);
      config = current;
    } finally { process.kill('SIGTERM'); assert.deepEqual(await closed, [0, null]); }
  }
});

test('stopping the container during its first maintenance cycle releases only its own lease and waiter',
  { skip: process.platform === 'win32', timeout: 30000 }, async t => {
  await mkdir('.scratch', { recursive: true });
  const root = await mkdtemp(resolve('.scratch/container-starting-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = resolve(root, 'vault'), secret = resolve(root, 'key');
  const vault = new MemoryVault(cwd);
  await vault.initialize('startup');
  await writeFile(secret, randomBytes(32).toString('hex'), { mode: 0o600 });
  const lock = resolve(cwd, '.amem/write.lock'), lease = resolve(cwd, '.amem/service.json');
  // Hold the real writer lock so the daemon has its lease but cannot become ready.
  await withFileLock(lock, async () => {
    const owner = await readFile(lock, 'utf8'), queue = await readdir(lock + '.queue');
    const child = spawn('sh', [resolve('scripts/container-start.sh'), 'serve', '--port', '0'], {
      cwd, env: { PATH: process.env.PATH, MEMOBRANCH_SECRET_PATH: secret }
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    try {
      const deadline = Date.now() + 10000;
      while ((await readdir(lock + '.queue')).length < 2) {
        assert.ok(Date.now() < deadline && child.exitCode === null, 'service did not enter the writer queue');
        await delay(10);
      }
      assert.equal(JSON.parse(await readFile(lease, 'utf8')).pid, child.pid);
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [0, null]);
      assert.equal(output, '');
      await assert.rejects(readFile(lease), { code: 'ENOENT' });
      assert.deepEqual(await readdir(lock + '.queue'), queue);
      assert.equal(await readFile(lock, 'utf8'), owner);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await closed;
    }
  });
  assert.equal((await vault.doctor()).healthy, true);
});
