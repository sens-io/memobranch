import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { localAdminPrincipal, MemoryVault } from '../src/index.js';
import { startWebServer } from '../src/web.js';
import { wikiPageId } from '../src/wiki-schema.js';
import { masterKey, projectFixture } from './project-fixture.js';

const invalid = { code: 'VALIDATION_FAILED' };
const handle = ({ id, version }: { id: string; version: string }) => ({ id, version });
async function list(v: MemoryVault) {
  const r = await v.projectImpact({ action: 'list' });
  assert.equal(r.action, 'list');
  return r;
}
async function watched(t: TestContext) {
  const f = await projectFixture(t);
  const { vault, capture } = f;
  const ev = String((await capture()).meta.id);
  await vault.wikiIngest({ evidenceIds: [ev], apply: true });
  const question = 'Which port?\n```\n## Cited revisions\n\n- wp-fake revision 1';
  const result = await vault.wikiQuery(question);
  const { plan } = await vault.wikiFile(result, { title: 'Weekly Atlas port', apply: true, pageType: 'comparison' });
  const pageId = wikiPageId(plan.query!.key);
  const watch = { action: 'watch', pageId, revision: 1, confirm: true };
  await vault.projectImpact(watch);
  return { ...f, ev, question, watch };
}
test('one reminder for memory, source and watched answer, no model calls and no canonical writes until approval', async (t) => {
  const { vault, ev, commit, propose, capture, fact, calls, question, vaultHead, watch } = await watched(t);
  await vault.approve((await propose(4100)).id);
  const original = await vaultHead(),
    n = calls.length;
  await vault.projectImpact(watch);
  const saved = await list(vault);
  assert.equal(saved.watches.length, 1);
  const q = saved.watches[0]!;
  assert.equal(q.question, question);
  assert.equal(q.changed, false);
  assert.deepEqual(q.citations, [{ id: wikiPageId('source:' + ev), revision: 1, current: 1 }]);
  await assert.rejects(vault.projectImpact({ action: 'refresh', ...handle(q), confirm: true }), invalid);
  await commit('guide.md', fact(4200));
  const first = await list(vault);
  assert.equal(first.groups.length, 1);
  const g = first.groups[0]!;
  assert.deepEqual(g.pages.map((p) => p.type).sort(), ['comparison', 'memory', 'source']);
  assert.equal(g.kind, 'unimported');
  assert.equal(g.latest, null);
  assert.deepEqual(g.questions, [q.id]);
  assert.equal(first.watches[0]!.ready, false);
  await assert.rejects(vault.projectImpact({ action: 'prepare', ...handle(g), confirm: true }), invalid);
  await assert.rejects(
    vault.projectImpact({ action: 'refresh', ...handle(first.watches[0]!), confirm: true }),
    invalid
  );
  assert.equal(await vaultHead(), original);
  const fresh = await capture();
  const current = await list(vault),
    group = current.groups[0]!;
  assert.equal(group.latest, fresh.meta.id);
  assert.deepEqual(group.sources, [ev]);
  await assert.rejects(vault.projectImpact({ action: 'defer', ...handle(g), hours: 1, confirm: true }), invalid);
  const diff = await vault.projectImpact({ action: 'diff', ...handle(group), source: ev });
  assert.equal(diff.action, 'diff');
  assert.deepEqual(
    diff.diff?.lines.map((l) => l.text),
    [fact(4100), fact(4200)]
  );
  const before = await vaultHead();
  assert.equal(calls.length, n);
  const plan = await vault.projectImpact({ action: 'prepare', ...handle(group), confirm: true });
  assert.equal(plan.action, 'prepare');
  assert.ok(plan.plan?.ordinaryOnly);
  assert.equal(await vaultHead(), before);
  await vault.wikiPreview(plan.plan);
  await vault.wikiApply(plan.plan);
  const update = (await list(vault)).watches[0]!;
  assert.equal(update.ready, true);
  assert.equal(update.changed, true);
  const marker = await vaultHead();
  const draft = await vault.projectImpact({ action: 'refresh', ...handle(update), confirm: true });
  assert.equal(draft.action, 'refresh');
  assert.match(draft.answer.answer, /4200/);
  assert.equal(draft.plan.ordinaryOnly, true);
  assert.equal(await vaultHead(), marker);
  assert.equal((await list(vault)).watches[0]!.pageId, q.pageId);
  await vault.wikiApply(draft.plan);
  assert.equal((await vault.wikiApply(draft.plan)).commit, null);
  const approved = (await list(vault)).watches[0]!;
  assert.notEqual(approved.pageId, q.pageId);
  assert.equal(approved.changed, false);
  assert.equal(approved.pageType, 'comparison');
  assert.equal(approved.question, question);
  assert.equal(approved.citations[0]!.id, wikiPageId('source:' + fresh.meta.id));
  assert.match((await vault.get(q.pageId)).body, /4100/);
});

test('encrypted choices are private to the reader, survive unrelated commits and reopen on a changed source', async (t) => {
  const { vault, tenant, project, commit, fact, propose, git, source } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4200));
  const one = (await list(vault)).groups[0]!;
  await vault.projectImpact({ action: 'defer', ...handle(one), hours: 24, confirm: true });
  const another = new MemoryVault(vault.root, {
    masterKey,
    project,
    principal: { ...localAdminPrincipal(), id: 'peer', tenantId: tenant },
  });
  const reopened = new MemoryVault(vault.root, { masterKey, project });
  assert.equal((await list(another)).groups[0]!.status, 'open');
  const deferred = (await list(reopened)).groups[0]!;
  assert.ok(Date.parse(deferred.until!) > Date.now());
  assert.equal(deferred.status, 'deferred');
  const dir = join(vault.root, '.amem', 'project-inbox');
  const file = join(dir, (await readdir(dir))[0]!);
  assert.doesNotMatch(await readFile(file, 'utf8'), /guide|Atlas|4200|decisions/);
  await vault.projectImpact({ action: 'retry', ...handle(deferred), confirm: true });
  assert.equal((await list(vault)).groups[0]!.status, 'open');
  await vault.projectImpact({ action: 'dismiss', ...handle(one), confirm: true });
  await commit('other.md', 'separate');
  assert.equal((await list(vault)).groups[0]!.status, 'dismissed');
  await commit('guide.md', fact(4300));
  assert.equal((await list(vault)).groups[0]!.status, 'open');
  await assert.rejects(vault.projectImpact({ action: 'dismiss', ...handle(one), confirm: true }), invalid);
  await git('mv', 'guide.md', 'other-path.md');
  await git('commit', '-qm', 'rename');
  assert.equal((await list(vault)).groups[0]!.kind, 'missing');
  await writeFile(join(source, 'guide.md'), fact(4100));
  assert.equal((await list(vault)).groups[0]!.kind, 'missing');
});

test('a paused watch drops out of reminders and a revoked page can be unsubscribed without showing content', async (t) => {
  const { vault, commit, fact, watch } = await watched(t);
  const w = (await list(vault)).watches[0]!;
  await vault.projectImpact({ action: 'pause', ...handle(w), paused: true, confirm: true });
  await commit('guide.md', fact(4400));
  const r = await list(vault);
  assert.deepEqual(r.groups[0]!.questions, []);
  const paused = r.watches[0]!;
  assert.equal(paused.paused, true);
  await assert.rejects(vault.projectImpact({ action: 'pause', ...handle(w), paused: false, confirm: true }), invalid);
  await vault.projectImpact({ action: 'pause', ...handle(paused), paused: false, confirm: true });
  assert.deepEqual((await list(vault)).groups[0]!.questions, [w.id]);
  const doc = await vault.get(watch.pageId);
  await vault.wikiRevoke(String(doc.meta.key), 'Obsolete');
  const revoked = await list(vault);
  assert.equal(revoked.watches.length, 0);
  assert.equal(revoked.unavailable.length, 1);
  assert.doesNotMatch(JSON.stringify(revoked), /Weekly|Which port/);
  await vault.projectImpact({ action: 'remove', ...handle(revoked.unavailable[0]!), confirm: true });
  assert.equal((await list(vault)).unavailable.length, 0);
});
test('inbox uses the same client authority across the SDK, real CLI and loopback web requests', async (t) => {
  const { vault, project, tenant, cli, root, commit, propose, fact } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4200));
  const r = await cli('inbox', 'list');
  const path = join(root, 'action.json');
  await writeFile(path, JSON.stringify({ action: 'dismiss', ...handle(r.groups[0]), confirm: true }));
  await cli('inbox', '--file', path);
  const principal = {
    ...localAdminPrincipal(),
    tenantId: tenant,
    scopes: ['project', 'public'] as ('project' | 'public')[],
    maxSensitivity: 'internal' as const,
  };
  const web = await startWebServer(vault.root, { project, masterKey, principal });
  t.after(() => web.stop());
  const api = await fetch(web.url + '/api/inbox', {
    method: 'POST',
    headers: { Origin: web.url, Authorization: 'Bearer ' + web.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  const data = (await api.json()) as any;
  assert.equal(api.status, 200, JSON.stringify(data));
  assert.equal(data.result.groups[0].status, 'dismissed');
  const noWrite = new MemoryVault(vault.root, {
    masterKey,
    project,
    principal: { ...principal, permissions: ['read'] },
  });
  await assert.rejects(noWrite.projectImpact({ action: 'retry', ...handle(data.result.groups[0]), confirm: true }), {
    code: 'AUTHORIZATION_DENIED',
  });
  const low = new MemoryVault(vault.root, {
    masterKey,
    project,
    principal: { ...principal, maxSensitivity: 'public' },
  });
  assert.deepEqual((await list(low)).groups, []);
  const noKey = new MemoryVault(vault.root, { project, masterKey: '' });
  assert.equal((await list(noKey)).preferences, false);
  await assert.rejects(noKey.projectImpact({ action: 'dismiss', ...handle(r.groups[0]), confirm: true }), {
    code: 'ENCRYPTION_KEY_UNAVAILABLE',
  });
  await assert.rejects(new MemoryVault(vault.root).projectImpact({ action: 'list' }), { code: 'CONFIG_INVALID' });
});

test('separate classification and outside source versions, reject stale edits and missing confirmations', async (t) => {
  const { vault } = await projectFixture(t);
  const sourceUri = 'https://example.org/guide';
  const first = await vault.capture({
    sourceUri,
    content: 'Initial',
    scope: 'project',
    sensitivity: 'internal',
    extract: false,
  });
  const item = await vault.propose(
    {
      kind: 'fact',
      key: 'colour',
      statement: 'old',
      scope: 'project',
      sensitivity: 'internal',
      explicit: true,
      confidence: 1,
      conditions: [],
      tags: [],
    },
    [first.evidencePath]
  );
  await vault.approve(item.id);
  await vault.capture({ sourceUri, content: 'Hidden', scope: 'project', sensitivity: 'secret', extract: false });
  await vault.capture({ sourceUri, content: 'Team only', scope: 'team', sensitivity: 'internal', extract: false });
  assert.deepEqual((await list(vault)).groups, []);
  const latest = await vault.capture({
    sourceUri,
    content: 'second',
    scope: 'project',
    sensitivity: 'internal',
    extract: false,
  });
  const r = await list(vault);
  assert.equal(r.groups.length, 1);
  const group = r.groups[0]!;
  assert.equal(group.latest, latest.evidenceId);
  for (const body of [
    { action: 'defer', hours: 1000, confirm: true },
    { action: 'dismiss' },
    { action: 'retry', confirm: false },
    { action: 'diff', source: latest.evidenceId },
  ]) {
    await assert.rejects(vault.projectImpact({ ...body, ...handle(group) }), invalid);
  }
});

test('ordinary maintenance plans omit confidential material throughout compilation, preview and approval', async (t) => {
  const { vault, commit, propose, capture, fact, llm } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  const secret = await vault.capture({
    content: 'private memo',
    scope: 'project',
    sensitivity: 'secret',
    extract: false,
  });
  const hidden = await vault.propose(
    {
      kind: 'fact',
      key: 'private memo',
      statement: 'do not send',
      scope: 'project',
      sensitivity: 'secret',
      confidence: 1,
      explicit: true,
      conditions: [],
      tags: [],
    },
    [secret.evidencePath]
  );
  await vault.approve(hidden.id);
  await commit('guide.md', fact(4200));
  await capture();
  const work = await list(vault);
  const old = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof old>[0], data: object) => {
    assert.doesNotMatch(JSON.stringify(data), /private memo|do not send/);
    return old<T>(op, data);
  };
  const plan = await vault.projectImpact({ action: 'prepare', ...handle(work.groups[0]!), confirm: true });
  assert.equal(plan.action, 'prepare');
  assert.ok(plan.plan);
  assert.ok(!JSON.stringify(plan.plan).includes(secret.evidenceId));
  await vault.wikiPreview(plan.plan);
  await vault.wikiApply(plan.plan);
});

test('non-Git refresh starts from new evidence and intervening imports invalidate the pending proposal', async (t) => {
  const { vault } = await projectFixture(t);
  const capture = (content: string) =>
    vault.capture({
      content,
      sourceUri: 'file:///guides/team.md',
      scope: 'project',
      sensitivity: 'internal',
      extract: false,
    });
  const first = await capture('First edition');
  await vault.wikiIngest({ evidenceIds: [first.evidenceId], apply: true });
  const q = await vault.wikiFile(await vault.wikiQuery('Current edition?'), { title: 'Edition', apply: true });
  await vault.projectImpact({ action: 'watch', pageId: wikiPageId(q.plan.query!.key), revision: 1, confirm: true });
  await capture('Second edition');
  const interim = await vault.projectImpact({
    action: 'prepare',
    ...handle((await list(vault)).groups[0]!),
    confirm: true,
  });
  assert.equal(interim.action, 'prepare');
  await capture('Third edition');
  await assert.rejects(vault.wikiApply(interim.plan), invalid);
  const fresh = await vault.projectImpact({
    action: 'prepare',
    ...handle((await list(vault)).groups[0]!),
    confirm: true,
  });
  assert.equal(fresh.action, 'prepare');
  await vault.wikiApply(fresh.plan);
  const reload = (await list(vault)).watches[0]!;
  assert.equal(reload.ready, true);
  const response = await vault.projectImpact({ action: 'refresh', ...handle(reload), confirm: true });
  assert.equal(response.action, 'refresh');
  assert.match(response.answer.answer, /Third/);
  assert.doesNotMatch(response.answer.answer, /First|Second/);
  await vault.wikiApply(response.plan);
  assert.equal((await list(vault)).watches[0]!.changed, false);
});
test('background work is explicit, bound to the project revision and deduplicated even across callers', async (t) => {
  const { vault, project, commit, capture, fact, propose, calls, vaultHead } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4300));
  await capture();
  const opts = { action: 'enqueue', ...handle((await list(vault)).groups[0]!), confirm: true };
  const peer = new MemoryVault(vault.root, { masterKey, project });
  const [first, second] = await Promise.all([vault.projectImpact(opts), peer.projectImpact(opts)]);
  assert.equal(first.action, 'enqueue');
  assert.equal(second.action, 'enqueue');
  assert.equal(first.job.id, second.job.id);
  assert.equal(calls.length, 0);
  assert.equal((await vault.wikiJobs()).length, 1);
  const original = await vaultHead();
  await commit('other.md', 'Independent revision');
  assert.equal((await vault.wikiRunJob({ id: first.job.id }))?.status, 'failed');
  assert.equal(calls.length, 0);
  const current = await vault.projectImpact(opts);
  assert.equal(current.action, 'enqueue');
  assert.notEqual(current.job.id, first.job.id);
  assert.equal((await vault.wikiRunJob({ id: current.job.id }))?.status, 'ready');
  const pending = await vault.wikiReviewJob(current.job.id);
  assert.equal(pending.plan.ordinaryOnly, true);
  assert.equal(await vaultHead(), original);
  assert.ok((await vault.wikiApplyJob(current.job.id, pending.plan.proof)).commit);
});
test('a checkout change while the compiler runs cannot save a plan or prematurely update a watch', async (t) => {
  const { vault, commit, fact, llm, capture, vaultHead } = await watched(t);
  await commit('guide.md', fact(4500));
  await capture();
  const group = (await list(vault)).groups[0]!;
  const old = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof old>[0], data: object) => {
    if (op === 'compile') await commit('guide.md', fact(4600));
    return old<T>(op, data);
  };
  const head = await vaultHead();
  await assert.rejects(vault.projectImpact({ action: 'prepare', ...handle(group), confirm: true }), invalid);
  assert.equal(await vaultHead(), head);
  assert.equal((await list(vault)).groups[0]!.kind, 'unimported');
});
