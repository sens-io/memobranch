import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MemoryVault } from '../src/vault.js';

test('opt-in turn hook isolates projects, modes and approved knowledge', async () => {
  await mkdir('.scratch', { recursive: true });
  const dir = await mkdtemp(resolve('.scratch/hook-'));
  try {
    const root = join(dir, 'vault');
    const vault = new MemoryVault(root);
    await vault.initialize('hooks');
    const tenant = (await vault.config()).tenantId;
    const proposal = await vault.propose({ key: 'atlas', kind: 'fact', statement: 'Atlas uses violet',
      scope: 'project', sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [] });
    await vault.approve(proposal.id);
    function run(mode: string, event: object, client = 'claude-code', identity = tenant) {
      const result = spawnSync(process.execPath, [resolve('dist/turn-hook.js'), client, mode, root, dir, identity],
        { cwd: dir, input: JSON.stringify({ cwd: dir, ...event }), encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'Atlas' };
    const stop = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Atlas unapproved reply',
      transcript_path: '/never/read', prompt: 'private prompt' };
    for (const client of ['claude-code', 'codex']) {
      assert.match(run('recall', prompt, client).hookSpecificOutput.additionalContext, /violet/);
      assert.deepEqual(run('capture', prompt, client), {});
      assert.deepEqual(run('off', prompt, client), {});
    }
    for (const event of [prompt, stop]) {
      assert.deepEqual(run('recall-and-capture', { ...event, error: 'failed' }), {});
      assert.deepEqual(run('recall-and-capture', event, 'codex', 'foreign'), {});
      assert.deepEqual(run('recall-and-capture', { ...event, cwd: root }), {});
    }
    for (const change of [{ error: 'failed' }, { agent_id: 'sub' }, { stop_hook_active: true },
      { hook_event_name: 'StopFailure' }, { last_assistant_message: 'x'.repeat(20001) }]) {
      assert.deepEqual(run('capture', { ...stop, ...change }), {});
    }
    run('recall', stop);
    const files = async () => (await readdir(join(root, 'evidence'), { recursive: true })).filter(f => f.endsWith('.md'));
    assert.deepEqual(await files(), []);
    run('capture', stop);
    run('recall-and-capture', stop);
    const evidence = await files();
    assert.equal(evidence.length, 1);
    const body = await readFile(join(root, 'evidence', evidence[0]!), 'utf8');
    assert.match(body, /unapproved reply/);
    assert.doesNotMatch(body, /private prompt|never\/read/);
    assert.doesNotMatch(run('recall', prompt).hookSpecificOutput.additionalContext, /unapproved reply/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
