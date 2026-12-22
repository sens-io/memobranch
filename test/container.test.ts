import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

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
  const file = resolve(cwd,'unrelated');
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
    } finally { process.kill('SIGTERM'); await closed; }
  }
});
