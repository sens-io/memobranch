import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MemoryVault } from '../src/vault.js';
import { localAdminPrincipal } from '../src/policy.js';

test('debug recall matches real retrieval and replays only currently authorized revisions', async t => {
  await mkdir('.scratch', { recursive: true });
  const root = await mkdtemp(resolve('.scratch/recall-debug-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = new MemoryVault(root);
  await vault.initialize('debug');
  for (const color of ['pink', 'blue', 'green']) {
    const candidate = await vault.propose({ key: color, kind: 'fact', statement: 'Atlas secretmarker ' + color,
      scope: 'project', sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [] });
    await vault.approve(candidate.id);
  }
  const head = await vault.git.run(['rev-parse','HEAD']);
  const first = await vault.debugRecall('Atlas');
  assert.deepEqual(first.result, await vault.recall('Atlas'));
  assert.equal(first.receipt.decisions.length, 3);
  assert.ok(first.receipt.decisions.every(d => d.reason === 'selected'));
  assert.doesNotMatch(JSON.stringify(first.receipt), /Atlas|secretmarker/);
  const second = await vault.debugRecall('Atlas', { adaptive: true, limit: 1, maxCharacters: 1 }, first.receipt);
  assert.deepEqual(second.comparison.map(d => d.current.reason), ['budget', 'limit', 'limit']);
  assert.ok(second.comparison.every(d => d.previous?.reason === 'selected'));
  await assert.rejects(vault.debugRecall('Atlas', {}, { ...first.receipt, decisions: [] }));
  await assert.rejects(vault.debugRecall('Other', {}, first.receipt));
  const other = new MemoryVault(root, { principal: localAdminPrincipal({ id: 'other', name: 'Other' }) });
  await assert.rejects(other.debugRecall('Atlas', {}, first.receipt));
  const restricted = new MemoryVault(root, { principal: { ...vault.principal, scopes: ['team'] } });
  assert.deepEqual((await restricted.debugRecall('Atlas', {}, first.receipt)).comparison, []);
  assert.equal(await vault.git.run(['rev-parse','HEAD']), head);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [resolve('dist/cli.js'), 'debug-recall', 'Atlas', '--root', root, ...args]);
  await assert.rejects(cli('--receipt'), /--receipt is required/);
  await assert.rejects(cli('--receipt', ''), /--receipt is required/);
  await assert.rejects(cli('--resident-share', '2'), /Invalid debug recall options/);
  const file = resolve(root, '.amem/replay.json');
  await writeFile(file, JSON.stringify(JSON.parse((await cli()).stdout).receipt));
  assert.equal(JSON.parse((await cli('--receipt', file)).stdout).comparison.length, 3);
  const different = await mkdtemp(resolve('.scratch/other-debug-'));
  t.after(() => rm(different, { recursive: true, force: true }));
  const foreign = new MemoryVault(different);
  await foreign.initialize('unrelated');
  await assert.rejects(foreign.debugRecall('Atlas', {}, first.receipt));
  const revised = first.receipt.decisions[1]!;
  await vault.recordFeedback(revised.id, revised.revision, 'helpful');
  const updated = await vault.debugRecall('Atlas', {}, first.receipt);
  assert.equal(updated.comparison.find(d => d.current.id === revised.id)?.previous, null);
  const id = first.receipt.decisions[0]!.id;
  await vault.forget(id, 'removed');
  const replay = await vault.debugRecall('Atlas', {}, first.receipt);
  assert.equal(replay.comparison.length, 2);
  assert.ok(!JSON.stringify(replay).includes(id));
});
