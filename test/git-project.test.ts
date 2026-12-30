import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { localAdminPrincipal, MemoryVault, openProject, projectFromEnv, syncSources } from '../src/index.js';
import { projectFixture } from './project-fixture.js';

test('Git project switches versions without changing authority or applying new text', async t => {
  const { vault, initial, git, vaultHead, commit, propose, fact, cli, project, tenant } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  assert.match((await cli('recall', 'Atlas')).text, /4100/);
  await git('switch', '-qc', 'feature');
  const other = await commit('guide.md', fact(4200));
  const before = await vaultHead();
  const recall = await vault.recall('Atlas');
  assert.equal(recall.text, '');
  assert.deepEqual(recall.memories, []);
  assert.equal(recall.project?.checks[0]?.status, 'changed');
  assert.equal((await vault.debugRecall('Atlas')).receipt.decisions[0]?.reason, 'project');
  assert.equal(await vault.context('Atlas'), '');
  assert.match((await new MemoryVault(vault.root, { project: { ...project, mode: 'preview' } }).recall('Atlas')).text, /4100/);
  assert.equal(await vaultHead(), before);
  const candidate = (await propose(4200)).id;
  assert.equal((await vault.recall('Atlas')).text, '');
  await assert.rejects(vault.reviewProject({ action: 'approve', candidate, confirm: true, commit: initial }));
  await vault.reviewProject({ action: 'approve', candidate, commit: other, confirm: true });
  assert.match((await vault.recall('Atlas', { limit: 1 })).text, /4200/);
  assert.doesNotMatch(await vault.context('Atlas'), /4100/);
  const snapshot = await vaultHead();
  await git('switch', '-q', 'main');
  const restored = await vault.recall('Atlas');
  assert.match(restored.text, /4100/);
  assert.doesNotMatch(restored.text, /4200/);
  assert.equal((await new MemoryVault(vault.root).recall('Atlas')).text, '');
  assert.equal(await vaultHead(), snapshot);
  const restricted = new MemoryVault(vault.root, { project, principal: { ...localAdminPrincipal(), tenantId: tenant,
    permissions: ['read'], scopes: ['public'], maxSensitivity: 'public' } });
  assert.deepEqual((await restricted.recall('Atlas')).project?.checks, []);
  await assert.rejects(restricted.reviewProject({ action: 'approve', candidate, commit: initial, confirm: true }), { code: 'AUTHORIZATION_DENIED' });
  assert.equal((await vault.doctor()).healthy, true);
});

test('Wiki user queries, approval and recall revalidate project evidence', async t => {
  const { vault, capture, git, commit, fact, calls, vaultHead } = await projectFixture(t);
  const source = await capture();
  const { plan } = await vault.wikiIngest({ evidenceIds: [String(source.meta.id)] });
  const before = await vaultHead();
  await git('switch', '-qc', 'other');
  await commit('guide.md', fact(4200));
  await assert.rejects(vault.wikiApply(plan));
  await assert.rejects(vault.wikiPreview(plan));
  assert.equal(await vaultHead(), before);
  await git('switch', '-q', 'main');
  await vault.wikiApply(plan);
  assert.match((await vault.wikiQuery('Atlas')).answer, /4100/);
  assert.match((await vault.recall('Atlas')).text, /4100/);
  await git('switch', '-q', 'other');
  await capture();
  const count = calls.length;
  assert.equal((await vault.recall('Atlas')).text, '');
  assert.deepEqual((await vault.wikiQuery('Atlas')).citations, []);
  assert.equal(calls.length, count);
  await git('mv', 'guide.md', 'policy.md');
  await git('commit', '-qm', 'move');
  assert.equal((await vault.recall('Atlas')).project?.checks[0]?.status, 'missing');
});

test('reviewed paragraph tolerates an unrelated edit, preserves headings and suppresses history', async t => {
  const { vault, initial, capture, commit, propose, fact } = await projectFixture(t);
  const source = await capture();
  const { memoryId } = await vault.approve((await propose(4100)).id);
  const action = { action: 'review', id: memoryId, revision: 1, commit: initial,
    sources: [{ id: source.meta.id, paragraph: 1 }], confirm: true };
  await assert.rejects(vault.reviewProject({ ...action, sources: [{ id: source.meta.id, paragraph: 2 }] }));
  await vault.reviewProject(action);
  await assert.rejects(vault.reviewProject(action));
  await commit('guide.md', fact(4100) + '\n\nSupport contact.');
  assert.equal((await vault.recall('Atlas')).project?.checks[0]?.sources[0]?.match, 'paragraph');
  const modified = await commit('guide.md', '# Deprecated\n\n' + fact(4100));
  assert.equal((await vault.recall('Atlas')).text, '');
  await vault.reviewProject({ ...action, revision: 2, commit: modified, historical: true });
  assert.equal((await vault.recall('Atlas')).project?.checks[0]?.status, 'historical');
});

test('only linked worktrees can share source URIs and dirty files are excluded', async t => {
  const { vault, project, source, git, sync, root, initial, fact, commit } = await projectFixture(t);
  await sync();
  const second = join(root, 'linked');
  await git('worktree', 'add', '--detach', second, initial);
  try {
    const other = new MemoryVault(vault.root, { project: { ...project, worktree: second } });
    assert.equal((await syncSources(other, second, { git: true })).entries[0]?.action, 'retained');
    await assert.rejects(syncSources(other, source, { git: true }));
    const foreign = join(root, 'different', 'source');
    await mkdir(foreign, { recursive: true });
    await git('init', '-q', foreign);
    await assert.rejects(openProject({ ...project, worktree: foreign }));
    assert.throws(() => projectFromEnv({ AMEM_PROJECT_WORKTREE: foreign }));
    await commit('change.ts', 'const x = 1');
    await writeFile(join(source, 'guide.md'), fact(4500));
    assert.equal((await sync()).entries[0]?.action, 'retained');
  } finally { await git('worktree', 'remove', second); }
});

test('opt-in Codex and Claude hooks allow project children but exclude nested repositories and changed facts', async t => {
  const { vault, source, tenant, env, propose, commit, fact, git } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  const cwd = join(source, 'src');
  await mkdir(cwd);
  const ask = (client: string) => {
    const r = spawnSync(process.execPath, [resolve('dist/turn-hook.js'), client, 'recall', vault.root, source, tenant],
      { env, cwd, input: JSON.stringify({ cwd, hook_event_name: 'UserPromptSubmit', prompt: 'Atlas' }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  for (const client of ['codex','claude-code']) assert.match(ask(client), /4100/);
  await commit('guide.md', fact(4200));
  for (const client of ['codex','claude-code']) assert.doesNotMatch(ask(client), /4100|4200/);
  await git('init', '-q', cwd);
  assert.deepEqual(JSON.parse(ask('codex')), {});
});

test('Web checks a bound HEAD and serializes concurrent version decisions', async t => {
  const { vault, project, propose, git, commit, fact, initial } = await projectFixture(t);
  const { startWebServer } = await import('../src/web.js');
  const candidate = (await propose(4100)).id;
  const web = await startWebServer(vault.root, { project });
  t.after(() => web.stop());
  const call = (name: string, input: object = {}) => fetch(web.url + '/api/' + name, {
    method: 'POST', headers: { Origin: web.url, Authorization: 'Bearer ' + web.token, 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  });
  const status = await (await call('project-status')).json() as any;
  assert.equal(status.result.commit, initial);
  const payload = { action: 'approve', candidate, commit: initial, confirm: true };
  assert.equal((await call('project-review', { ...payload, confirm: false })).status, 400);
  assert.equal((await call('project-review', { ...payload, root: process.cwd() })).status, 400);
  const attempts = await Promise.all([call('project-review', payload), call('project-review', payload)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200,400]);
  assert.match(await (await call('recall', { query: 'Atlas' })).text(), /4100/);
  await git('switch','-qc','next');
  await commit('guide.md', fact(4200));
  const response = await (await call('recall', { query: 'Atlas' })).json() as any;
  assert.equal(response.result.text, '');
  assert.equal(response.result.project.checks[0].status, 'changed');
});

test('source switches while answering invalidate a prepared Wiki result', async t => {
  const { vault, capture, commit, fact, llm, git } = await projectFixture(t);
  await vault.wikiIngest({ evidenceIds: [String((await capture()).meta.id)], apply: true });
  await git('switch','-qc','work');
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof llm.wiki>[0], data: object) => {
    if (op === 'query') await commit('guide.md', fact(4200));
    return original<T>(op, data);
  };
  await assert.rejects(vault.wikiQuery('Atlas'), { code: 'VALIDATION_FAILED' });
});
