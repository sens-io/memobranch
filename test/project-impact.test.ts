import { once } from 'node:events';
import { operationSignal } from '../src/operation.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WikiJobStore } from '../src/wiki-job-store.js';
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
  assert.match(draft.answer.answer, /\b4200\b/);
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
  assert.match((await vault.get(q.pageId)).body, /\b4100\b/);
  await vault.wikiRevoke(draft.plan.query!.key, 'retire');
  const retired = await list(vault);
  assert.equal(retired.watches.length, 0);
  assert.equal(retired.unavailable.length, 1);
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
  assert.doesNotMatch(await readFile(file, 'utf8'), /guide|Atlas|\b4200\b|decisions/);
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

test('dependency updates keep a subscription and require citation of the revised page', async (t) => {
  const { vault, ev, llm, question } = await watched(t);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], data: object) => {
    const result = await original<any>(op, data);
    if (op === 'compile')
      result.pages.push({
        ...result.pages[0],
        key: 'source:' + ev,
        body: 'Port clarification',
        evidenceIds: [ev, ...result.pages[0].evidenceIds],
      });
    if (op === 'query') return { answer: 'Port clarification', citations: ['source:' + ev], uncertainty: [] } as T;
    return result as T;
  };
  const { plan } = await vault.wikiCorrect('source:' + ev, 'Clarify the port', { expectedRevision: 1 });
  await vault.wikiApply(plan);
  const after = await list(vault);
  assert.equal(after.watches[0]?.question, question);
  const q = after.watches[0]!;
  assert.equal(q.changed, true);
  assert.equal(q.ready, true);
  assert.equal(q.citations[0]!.revision, 1);
  assert.equal(q.citations[0]!.current, 2);
  const draft = await vault.projectImpact({ action: 'refresh', ...handle(q), confirm: true });
  assert.equal(draft.action, 'refresh');
  assert.equal(draft.answer.citations[0]!.revision, 2);
});

test('historical support without a replacement never allows a refresh from unrelated pages', async (t) => {
  const { vault, ev, initial, calls } = await watched(t);
  await vault.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + ev),
    revision: 1,
    sources: [{ id: ev }],
    commit: initial,
    historical: true,
    confirm: true,
  });
  const unrelated = await vault.capture({
    content: 'Unrelated task',
    scope: 'project',
    sensitivity: 'internal',
    extract: false,
  });
  await vault.wikiIngest({ evidenceIds: [unrelated.evidenceId], apply: true });
  const after = (await list(vault)).watches[0]!;
  assert.equal(after.changed, true);
  assert.equal(after.ready, false);
  const previous = calls.length;
  await assert.rejects(vault.projectImpact({ action: 'refresh', ...handle(after), confirm: true }), invalid);
  assert.equal(calls.length, previous);
});

test('stale background drafts are not reused and permission order cannot create a duplicate', async (t) => {
  const { vault, project, propose, fact, commit, capture } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4400));
  await capture();
  const opts = { action: 'enqueue', ...handle((await list(vault)).groups[0]!), confirm: true };
  const a = await vault.projectImpact(opts);
  assert.equal(a.action, 'enqueue');
  const principal = localAdminPrincipal();
  principal.scopes.reverse();
  const peer = new MemoryVault(vault.root, { project, principal, masterKey });
  const b = await peer.projectImpact(opts);
  assert.equal(b.action, 'enqueue');
  assert.equal(b.job.id, a.job.id);
  await vault.wikiRunJob({ id: a.job.id });
  const good = await vault.projectImpact(opts);
  assert.equal(good.action, 'enqueue');
  assert.equal(good.job.id, a.job.id);
  const changes = await vault.settings();
  await vault.updateSettings({ ...changes.values, name: 'Updated name' }, changes.revision);
  await assert.rejects(vault.wikiReviewJob(a.job.id), invalid);
  const replacement = await vault.projectImpact(opts);
  assert.equal(replacement.action, 'enqueue');
  assert.notEqual(replacement.job.id, a.job.id);
});

test('a new reader can list during compilation and a concurrent dismissal cancels the draft', async (t) => {
  const { vault, project, propose, fact, commit, capture, llm } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4200));
  await capture();
  const peer = new MemoryVault(vault.root, { project, masterKey });
  const group = (await list(vault)).groups[0]!,
    original = llm.wiki;
  let dismissed = false;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], data: object) => {
    if (op === 'compile') {
      await peer.projectImpact({ action: 'dismiss', ...handle(group), confirm: true });
      dismissed = true;
    }
    return original<T>(op, data);
  };
  await assert.rejects(vault.projectImpact({ action: 'prepare', ...handle(group), confirm: true }), invalid);
  assert.equal(dismissed, true);
});

test('can resubscribe after interrupted deletion of the local inbox key', async (t) => {
  const { vault, watch } = await watched(t);
  const file = (await readdir(join(vault.root, '.amem', 'project-inbox')))[0]!;
  await vault.encryption.erase(file.slice(0, -5));
  assert.deepEqual((await list(vault)).watches, []);
  await vault.projectImpact(watch);
  assert.equal((await list(vault)).watches.length, 1);
});

test('competing re-asks share one successor and later approval of the first draft is recognized', async (t) => {
  const { vault, commit, fact, capture } = await watched(t);
  await commit('guide.md', fact(4201));
  await capture();
  const edit = await vault.projectImpact({
    action: 'prepare',
    ...handle((await list(vault)).groups[0]!),
    confirm: true,
  });
  assert.equal(edit.action, 'prepare');
  await vault.wikiApply(edit.plan);
  const latest = (await list(vault)).watches[0]!;
  const action = { action: 'refresh', ...handle(latest), confirm: true };
  const drafts = [];
  for (let i = 0; i < 13; i++) {
    const result = await vault.projectImpact(action);
    assert.equal(result.action, 'refresh');
    drafts.push(result.plan);
  }
  const first = drafts[0]!;
  assert.ok(drafts.every((p) => p.query!.key === first.query!.key));
  await vault.projectImpact({ action: 'pause', ...handle(latest), paused: true, confirm: true });
  await vault.wikiApply(first);
  const final = (await list(vault)).watches[0]!;
  assert.equal(final.pageId, wikiPageId(first.query!.key));
  assert.equal(final.changed, false);
  assert.equal(final.paused, true);
  await assert.rejects(vault.wikiApply(drafts.at(-1)!), invalid);
});
test('expired deferrals release saved capacity on the next decision', async (t) => {
  const { vault, commit, fact, propose } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4200));
  const group = (await list(vault)).groups[0]!;
  await vault.projectImpact({ action: 'defer', ...handle(group), hours: 1, confirm: true });
  const store = new WikiJobStore(vault.root, vault.encryption, 'project-inbox');
  const key = (await store.ids())[0]!;
  const state = (await store.read(key)) as { id: string; createdAt: string; decisions: { until: string | null }[] };
  state.decisions[0]!.until = '2000-01-01T00:00:00.000Z';
  await store.write(state);
  assert.equal((await list(vault)).groups[0]!.status, 'open');
  const doc = await vault.wikiIngest({
    evidenceIds: [
      String(
        (await vault.capture({ content: 'New detail', scope: 'project', sensitivity: 'internal', extract: false }))
          .evidenceId
      ),
    ],
    apply: true,
  });
  assert.ok(doc.plan);
  const result = await vault.wikiFile(await vault.wikiQuery('Other question?'), { title: 'Other', apply: true });
  await vault.projectImpact({
    action: 'watch',
    pageId: wikiPageId(result.plan.query!.key),
    revision: 1,
    confirm: true,
  });
  const kept = (await store.read(key)) as typeof state;
  assert.equal(kept.decisions.length, 0);
});

test('withdrawing an intermediate answer retains an independently supported current answer, including legacy subscriptions', async (t) => {
  const { vault, commit, fact, capture } = await watched(t);
  const update = async (port: number) => {
    await commit('guide.md', fact(port));
    await capture();
    const group = (await list(vault)).groups[0]!;
    const plan = await vault.projectImpact({ action: 'prepare', ...handle(group), confirm: true });
    assert.equal(plan.action, 'prepare');
    await vault.wikiApply(plan.plan);
    const sub = (await list(vault)).watches[0]!;
    const pending = await vault.projectImpact({ action: 'refresh', ...handle(sub), confirm: true });
    assert.equal(pending.action, 'refresh');
    await vault.wikiApply(pending.plan);
    return pending.plan.query!;
  };
  const middle = await update(4200);
  const store = new WikiJobStore(vault.root, vault.encryption, 'project-inbox');
  const key = (await store.ids())[0]!;
  const prior = (await store.read(key)) as { id: string; createdAt: string; watches: { pending: unknown }[] };
  prior.watches[0]!.pending = [{ pageId: wikiPageId(middle.key), origin: middle.hash }];
  await store.write(prior);
  assert.equal((await list(vault)).watches[0]?.pageId, wikiPageId(middle.key));
  const current = await update(4300);
  await vault.wikiRevoke(middle.key, 'Superseded');
  assert.match((await vault.get(wikiPageId(current.key))).body, /\b4300\b/);
  const r = await list(vault);
  assert.equal(r.watches[0]?.pageId, wikiPageId(current.key));
  await vault.wikiRevoke(current.key, 'Retired');
  assert.equal((await list(vault)).unavailable.length, 1);
});
test('an approved replacement from the same source can repair an answer formerly supported by a historical page', async (t) => {
  const { vault, initial, ev, commit, fact, capture } = await watched(t);
  await vault.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + ev),
    revision: 1,
    sources: [{ id: ev }],
    commit: initial,
    historical: true,
    confirm: true,
  });
  await commit('guide.md', fact(4300));
  const next = await capture();
  const group = (await list(vault)).groups[0]!;
  const edit = await vault.projectImpact({ action: 'prepare', ...handle(group), confirm: true });
  assert.equal(edit.action, 'prepare');
  await vault.wikiApply(edit.plan);
  const w = (await list(vault)).watches[0]!;
  assert.equal(w.ready, true);
  const answer = await vault.projectImpact({ action: 'refresh', ...handle(w), confirm: true });
  assert.equal(answer.action, 'refresh');
  assert.ok(answer.answer.citations.some((c) => c.evidence.includes(next.path)));
});

test('historical source A cannot be replaced by new material on source B inherited from the catalog', async (t) => {
  const { vault, initial, llm, capture } = await projectFixture(t);
  const add = (content: string) =>
    vault.capture({
      content,
      sourceUri: 'file:///team.md',
      scope: 'project',
      sensitivity: 'internal',
      extract: false,
    });
  const other = await add('Team one');
  await vault.wikiIngest({ evidenceIds: [other.evidenceId], apply: true });
  const ev = String((await capture()).meta.id);
  await vault.wikiIngest({ evidenceIds: [ev], apply: true });
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], data: object) =>
    op === 'query'
      ? ({ answer: 'Atlas port.', citations: ['source:' + ev], uncertainty: [] } as T)
      : original<T>(op, data);
  const { plan } = await vault.wikiFile(await vault.wikiQuery('Which port?'), { title: 'Test', apply: true });
  await vault.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await vault.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + ev),
    revision: 1,
    sources: [{ id: ev }],
    commit: initial,
    historical: true,
    confirm: true,
  });
  await add('Team two');
  const g = (await list(vault)).groups[0]!;
  const draft = await vault.projectImpact({ action: 'prepare', ...handle(g), confirm: true });
  assert.equal(draft.action, 'prepare');
  await vault.wikiApply(draft.plan);
  assert.equal((await list(vault)).watches[0]?.ready, false);
});

test('combined current sources let maintenance prepare and enqueue two changed paragraph references', async (t) => {
  const { vault: v, sync, commit, fact, vaultHead, llm } = await projectFixture(t);
  const first = await commit('extra.md', 'Atlas on localhost.');
  const ids = (await sync()).entries.map((e) => e.evidenceId!);
  assert.equal(ids.length, 2);
  await v.wikiIngest({ evidenceIds: ids, apply: true });
  for (const s of ids)
    await v.reviewProject({
      action: 'review',
      id: wikiPageId('source:' + s),
      revision: 1,
      commit: first,
      sources: ids.map((id) => ({ id, paragraph: 1 })),
      confirm: true,
    });
  const { plan } = await v.wikiFile(await v.wikiQuery('Atlas port?'), { title: 'Atlas answer', apply: true });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await commit('guide.md', fact(4100) + '\n\nUpdated guide.');
  await commit('extra.md', 'Atlas on localhost.\n\nUpdated host.');
  const current = (await sync()).entries.map((e) => e.evidenceId!);
  const list = await v.projectImpact({ action: 'list' });
  assert.ok(list.action === 'list' && list.groups.length === 2);
  const before = await vaultHead();
  const [a, b] = list.groups;
  assert.deepEqual(a!.additional, [{ path: b!.path, evidenceId: b!.latest }]);
  const prepared = await v.projectImpact({ action: 'prepare', id: a!.id, version: a!.version, confirm: true });
  assert.ok(prepared.action === 'prepare' && prepared.plan);
  assert.deepEqual(prepared.plan.sourceIds.slice().sort(), current.slice().sort());
  const firstQueue = await v.projectImpact({ action: 'enqueue', ...handle(a!), confirm: true });
  assert.ok(firstQueue.action === 'enqueue');
  await v.wikiCancelJob(firstQueue.job.id);
  const queue = await v.projectImpact({ action: 'enqueue', id: b!.id, version: b!.version, confirm: true });
  assert.ok(queue.action === 'enqueue');
  const same = await v.projectImpact({ action: 'enqueue', id: a!.id, version: a!.version, confirm: true });
  assert.ok(same.action === 'enqueue' && same.job.id === queue.job.id);
  assert.notEqual(queue.job.id, firstQueue.job.id);
  assert.equal((await v.wikiRetryJob(firstQueue.job.id)).id, queue.job.id);
  assert.equal((await v.wikiJobs()).filter((j) => j.status === 'queued').length, 1);
  assert.equal((await v.wikiRunJob({ id: queue.job.id }))?.status, 'ready');
  const review = await v.wikiReviewJob(queue.job.id);
  assert.deepEqual(review.plan.sourceIds.slice().sort(), current.slice().sort());
  assert.equal(await vaultHead(), before);
  await v.wikiApply(prepared.plan);
  const ready = await v.projectImpact({ action: 'list' });
  assert.ok(ready.action === 'list' && ready.watches[0]!.ready);
  const w = ready.watches[0]!;
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    const r = await original<any>(op, args);
    if (op === 'query') r.citations = current.map((id) => 'source:' + id);
    return r as T;
  };
  const refresh = await v.projectImpact({ action: 'refresh', id: w.id, version: w.version, confirm: true });
  assert.ok(refresh.action === 'refresh');
  await v.wikiApply(refresh.plan);
  const after = await v.projectImpact({ action: 'list' });
  assert.ok(after.action === 'list' && !after.watches[0]!.changed);
});

test('an unrelated paragraph approval cannot block a single maintenance source or silently broaden the request', async (t) => {
  const { vault: v, commit, fact, initial, capture } = await projectFixture(t);
  const id = String((await capture()).meta.id);
  await v.wikiIngest({ evidenceIds: [id], apply: true });
  const old = await v.capture({
    content: 'Unrelated old information',
    scope: 'project',
    sensitivity: 'internal',
    sourceUri: 'https://example.invalid/doc',
    extract: false,
  });
  await v.wikiIngest({ evidenceIds: [old.evidenceId], apply: true });
  // Retain the full Git reference on the updated external summary only.
  await v.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + id),
    revision: 1,
    commit: initial,
    sources: [{ id, paragraph: 1 }],
    confirm: true,
  });
  const commitB = await commit('guide.md', fact(4100) + '\n\nDifferent release.');
  const to = String((await capture()).meta.id);
  await v.reviewProject({
    action: 'both',
    id: wikiPageId('source:' + old.evidenceId),
    revision: 1,
    commit: commitB,
    from: id,
    to,
    confirm: true,
  });
  const newer = await v.capture({
    content: 'Unrelated new information',
    scope: 'project',
    sensitivity: 'internal',
    sourceUri: 'https://example.invalid/doc',
    extract: false,
  });
  const groups = (await list(v)).groups;
  const selected = groups.find((g) => g.latest === newer.evidenceId)!;
  assert.deepEqual(selected.additional, []);
  const request = { action: 'prepare', ...handle(selected), confirm: true };
  const proposal = await v.projectImpact(request);
  assert.ok(proposal.action === 'prepare' && proposal.plan);
  assert.deepEqual(proposal.plan.sourceIds, [newer.evidenceId]);
  await v.wikiPreview(proposal.plan);
  await v.wikiApply(proposal.plan);
  assert.match((await v.recall('Unrelated')).text, /Unrelated new/);
});

test('a subscription for a separate document can refresh without borrowing a partial Git approval', async (t) => {
  const { vault: v, commit, fact, initial, capture, propose, llm } = await projectFixture(t);
  const old = await v.capture({
    content: 'Atlas outdated schedule',
    scope: 'project',
    sensitivity: 'internal',
    sourceUri: 'https://example.invalid/unrelated',
    extract: false,
  });
  await v.wikiIngest({ evidenceIds: [old.evidenceId], apply: true });
  const answer = await v.wikiFile(await v.wikiQuery('Which Atlas schedule?'), { title: 'Atlas week', apply: true });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(answer.plan.query!.key), revision: 1, confirm: true });
  const id = (await v.approve((await propose(4100)).id)).memoryId;
  const from = String((await capture()).meta.id);
  await v.reviewProject({
    action: 'review',
    id,
    revision: 1,
    commit: initial,
    sources: [{ id: from, paragraph: 1 }],
    confirm: true,
  });
  await commit('guide.md', fact(4100) + '\n\nRevised guide.');
  const newer = await v.capture({
    content: 'Atlas latest schedule',
    scope: 'project',
    sensitivity: 'internal',
    sourceUri: 'https://example.invalid/unrelated',
    extract: false,
  });
  const item = (await list(v)).groups.find((g) => g.latest === newer.evidenceId)!;
  const p = await v.projectImpact({ action: 'prepare', ...handle(item), confirm: true });
  assert.ok(p.action === 'prepare' && p.plan);
  await v.wikiApply(p.plan);
  const question = (await list(v)).watches[0]!;
  assert.ok(question.ready);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    if (op === 'query')
      return { answer: 'Atlas latest schedule', citations: ['source:' + newer.evidenceId], uncertainty: [] } as T;
    return original<T>(op, args);
  };
  const refreshed = await v.projectImpact({ action: 'refresh', ...handle(question), confirm: true });
  assert.ok(refreshed.action === 'refresh');
  await v.wikiApply(refreshed.plan);
  assert.ok(!(await list(v)).watches[0]!.changed);
});

test('a changed subscription supported only by earlier paragraphs can prepare the current version and refresh', async (t) => {
  const { vault: v, initial, ev, commit, capture, watch, fact, calls } = await watched(t);
  for (const id of [wikiPageId('source:' + ev), watch.pageId])
    await v.reviewProject({
      action: 'review',
      id,
      revision: 1,
      commit: initial,
      sources: [{ id: ev, paragraph: 1 }],
      confirm: true,
    });
  await commit('guide.md', fact(4100) + '\n\nMore details.');
  const next = String((await capture()).meta.id);
  const pending = await list(v),
    w = pending.watches[0]!;
  assert.equal(w.changed, true);
  assert.equal(w.ready, false);
  assert.equal(pending.groups.length, 1);
  assert.equal(pending.groups[0]!.latest, next);
  const count = calls.length;
  await assert.rejects(v.projectImpact({ action: 'refresh', ...handle(w), confirm: true }), invalid);
  assert.equal(calls.length, count);
  const prepared = await v.projectImpact({ action: 'prepare', ...handle(pending.groups[0]!), confirm: true });
  assert.ok(prepared.action === 'prepare' && prepared.plan);
  await v.wikiApply(prepared.plan);
  const updated = (await list(v)).watches[0]!;
  assert.ok(updated.ready);
  const refreshed = await v.projectImpact({ action: 'refresh', ...handle(updated), confirm: true });
  assert.ok(refreshed.action === 'refresh');
  assert.deepEqual(refreshed.answer.citations[0]!.evidence, [(await v.get(next)).path]);
  await v.wikiApply(refreshed.plan);
  assert.equal((await list(v)).watches[0]?.changed, false);
  assert.ok((await v.recall('Atlas')).wikiPages.some((p) => p.id === wikiPageId('source:' + ev)));
});

test('maintenance retry never joins a stopping worker or an interrupted process', async (t) => {
  const { vault, project, propose, fact, commit, capture, llm } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await commit('guide.md', fact(4200));
  await capture();
  const peer = new MemoryVault(vault.root, { project, masterKey });
  const enqueue = { action: 'enqueue', ...handle((await list(vault)).groups[0]!), confirm: true };
  const original = await vault.projectImpact(enqueue);
  assert.equal(original.action, 'enqueue');
  await vault.wikiCancelJob(original.job.id);
  const active = await vault.projectImpact(enqueue);
  assert.equal(active.action, 'enqueue');
  const compile = llm.wiki;
  let signalReady!: (signal: AbortSignal) => void, release!: () => void;
  const started = new Promise<AbortSignal>((resolve) => {
    signalReady = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  llm.wiki = async <T>(op: Parameters<typeof compile>[0], data: object) => {
    if (op === 'compile') {
      signalReady(operationSignal()!);
      await resume;
    }
    return compile<T>(op, data);
  };
  const running = vault.wikiRunJob({ id: active.job.id });
  try {
    const signal = await Promise.race([started, running.then(() => assert.fail('Worker exited before compile'))]);
    assert.equal((await peer.wikiRetryJob(original.job.id)).id, active.job.id);
    await peer.wikiCancelJob(active.job.id);
    // Let the worker observe cancellation while an independent caller retries.
    if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(10000) });
    assert.equal((await peer.wikiRetryJob(original.job.id)).id, original.job.id);
  } finally {
    release();
    llm.wiki = compile;
    await running;
  }
  assert.equal((await running)?.status, 'cancelled');
  assert.equal((await peer.wikiJob(original.job.id)).status, 'queued');

  // A worker may exit between recording its claim and handing back a plan.
  // Use the pid of a child we just reaped. No live process receives a signal.
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  const store = new WikiJobStore(vault.root, vault.encryption);
  const interrupted = (await store.read(original.job.id)) as { id: string; createdAt: string };
  const saved = {
    ...interrupted,
    status: 'running',
    stage: 'compiling',
    attempts: 1,
    claim: { token: randomUUID(), pid: child.pid },
  };
  await store.write(saved);
  const fresh = await peer.projectImpact(enqueue);
  assert.equal(fresh.action, 'enqueue');
  assert.notEqual(fresh.job.id, original.job.id);
  assert.equal(fresh.job.status, 'queued');
  assert.equal((await peer.wikiJob(original.job.id)).error?.reason, 'worker-interrupted');
  assert.equal((await peer.wikiRetryJob(original.job.id)).id, fresh.job.id);
  assert.equal((await vault.wikiRunJob({ id: fresh.job.id }))?.status, 'ready');
});

test('maintenance replacement cannot supply full text through a second changed paragraph', async (t) => {
  const { vault: v, initial, ev, commit, sync, watch, fact, calls, llm } = await watched(t);
  for (const id of [wikiPageId('source:' + ev), watch.pageId])
    await v.reviewProject({
      action: 'review',
      id,
      revision: 1,
      commit: initial,
      sources: [{ id: ev, paragraph: 1 }],
      confirm: true,
    });
  await commit('guide.md', fact(4100) + '\n\nNew guide.');
  const before = await commit('extra.md', 'Atlas host.');
  const texts = (await sync()).entries;
  const guide = texts.find((e) => e.path === 'guide.md')!.evidenceId!;
  const host = texts.find((e) => e.path === 'extra.md')!.evidenceId!;
  await v.wikiIngest({ evidenceIds: [guide, host], apply: true });
  for (const item of [guide, host])
    await v.reviewProject({
      action: 'review',
      id: wikiPageId('source:' + item),
      revision: 1,
      commit: before,
      sources: [{ id: guide }, { id: host, paragraph: 1 }],
      confirm: true,
    });
  assert.ok((await list(v)).watches[0]!.ready);
  await commit('extra.md', 'Atlas host.\n\nOnly on the local network.');
  const waiting = (await list(v)).groups.find((g) => g.latest === guide)!;
  assert.deepEqual(waiting.awaiting, ['extra.md']);
  const beforeSync = calls.length;
  for (const action of ['prepare', 'enqueue'])
    await assert.rejects(v.projectImpact({ action, ...handle(waiting), confirm: true }), invalid);
  assert.equal(calls.length, beforeSync);
  assert.deepEqual(await v.wikiJobs(), []);
  const next = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  await assert.rejects(v.projectImpact({ action: 'enqueue', ...handle(waiting), confirm: true }), invalid);
  const pending = await list(v),
    stale = pending.watches[0]!;
  assert.equal(stale.ready, false);
  const count = calls.length;
  await assert.rejects(v.projectImpact({ action: 'refresh', ...handle(stale), confirm: true }), invalid);
  assert.equal(calls.length, count);
  const item = pending.groups.find((g) => g.latest === guide)!;
  assert.deepEqual(item.awaiting, []);
  assert.deepEqual(item.additional, [{ path: 'extra.md', evidenceId: next }]);
  const draft = await v.projectImpact({ action: 'prepare', ...handle(item), confirm: true });
  assert.ok(draft.action === 'prepare' && draft.plan);
  assert.deepEqual(draft.plan.sourceIds.slice().sort(), [guide, next].sort());
  await v.wikiApply(draft.plan);
  const updated = (await list(v)).watches[0]!;
  assert.equal(updated.ready, true);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    if (op === 'query')
      return {
        answer: 'Atlas runs locally',
        citations: [guide, next].map((id) => 'source:' + id),
        uncertainty: [],
      } as T;
    return original<T>(op, args);
  };
  const refreshed = await v.projectImpact({ action: 'refresh', ...handle(updated), confirm: true });
  assert.ok(refreshed.action === 'refresh');
  await v.wikiApply(refreshed.plan);
  assert.equal((await list(v)).watches[0]!.changed, false);
});

test('maintenance ignores circular redirects between outdated paragraph approvals', async (t) => {
  const { vault: v, ev, commit, capture, watch, fact } = await watched(t);
  const external = (content: string) =>
    v.capture({
      content,
      scope: 'project',
      sensitivity: 'internal',
      sourceUri: 'https://example.invalid/circular',
      extract: false,
    });
  const old = await external('Unrelated old page');
  await v.wikiIngest({ evidenceIds: [old.evidenceId], apply: true });
  const b = await commit('guide.md', fact(4100) + '\n\nSecond version.');
  const next = String((await capture()).meta.id);
  const pair = [
    [wikiPageId('source:' + ev), ev],
    [watch.pageId, next],
  ] as const;
  for (const [id] of pair)
    await v.reviewProject({ action: 'both', id, revision: 1, commit: b, from: ev, to: next, confirm: true });
  const c = await commit('guide.md', fact(4100) + '\n\nThird version.');
  for (const [id, source] of pair)
    await v.reviewProject({
      action: 'review',
      id,
      revision: 2,
      commit: c,
      sources: [{ id: source, paragraph: 1 }],
      confirm: true,
    });
  const fresh = await external('Unrelated fresh page');
  const group = (await list(v)).groups.find((g) => g.latest === fresh.evidenceId)!;
  assert.deepEqual(group.additional, []);
  const result = await v.projectImpact({ action: 'prepare', ...handle(group), confirm: true });
  assert.ok(result.action === 'prepare' && result.plan);
  assert.deepEqual(result.plan.sourceIds, [fresh.evidenceId]);
  await v.wikiApply(result.plan);
  assert.match((await v.recall('Unrelated')).text, /Unrelated fresh/);
});

test('maintenance follows an indirect paragraph through a previously compiled source summary', async (t) => {
  const { vault: v, ev, commit, sync, fact, calls, llm } = await watched(t);
  await commit('guide.md', fact(4200));
  await commit('extra.md', 'Atlas host.');
  const texts = (await sync()).entries;
  const guide = texts.find((e) => e.path === 'guide.md')!.evidenceId!;
  const host = texts.find((e) => e.path === 'extra.md')!.evidenceId!;
  await v.wikiIngest({ evidenceIds: [host], apply: true });
  await v.wikiIngest({ evidenceIds: [guide], apply: true });
  const before = await commit('extra.md', 'Atlas host.\n\nMore detail.');
  const other = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  const id = wikiPageId('source:' + host);
  await v.reviewProject({ action: 'both', id, revision: 1, commit: before, from: host, to: other, confirm: true });
  await v.reviewProject({
    action: 'review',
    id,
    revision: 2,
    commit: before,
    sources: [{ id: other, paragraph: 1 }],
    confirm: true,
  });
  await commit('extra.md', 'Atlas host.');
  const start = calls.length;
  const pending = await list(v);
  const item = pending.groups.find((g) => g.latest === guide)!;
  assert.deepEqual(item.sources, [ev]);
  assert.equal(pending.watches[0]!.ready, false);
  assert.equal(calls.length, start);
  assert.deepEqual(item.additional, [{ path: 'extra.md', evidenceId: host }]);
  const draft = await v.projectImpact({ action: 'prepare', ...handle(item), confirm: true });
  assert.ok(draft.action === 'prepare' && draft.plan);
  assert.deepEqual(draft.plan.sourceIds.slice().sort(), [guide, host].sort());
  const request = await v.projectImpact({ action: 'enqueue', ...handle(item), confirm: true });
  assert.equal(request.action, 'enqueue');
  assert.equal((await v.wikiRunJob({ id: request.job.id }))?.status, 'ready');
  const generated = await v.wikiReviewJob(request.job.id);
  assert.deepEqual(generated.plan.sourceIds.slice().sort(), [guide, host].sort());
  await v.wikiApply(draft.plan);
  const updated = (await list(v)).watches[0]!;
  assert.equal(updated.ready, true);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    if (op === 'query')
      return { answer: fact(4200), citations: [guide, host].map((id) => 'source:' + id), uncertainty: [] } as T;
    return original<T>(op, args);
  };
  const refreshed = await v.projectImpact({ action: 'refresh', ...handle(updated), confirm: true });
  assert.ok(refreshed.action === 'refresh');
  await v.wikiApply(refreshed.plan);
  assert.equal((await list(v)).watches[0]!.changed, false);
});

test('a revised citation waits for a full indirect source before a subscribed answer can refresh', async (t) => {
  const { vault: v, commit, sync, calls, llm } = await projectFixture(t);
  const rev = await commit('extra.md', 'Atlas host.');
  const texts = (await sync()).entries;
  const guide = texts.find((e) => e.path === 'guide.md')!.evidenceId!;
  const host = texts.find((e) => e.path === 'extra.md')!.evidenceId!;
  for (const s of [host, guide]) await v.wikiIngest({ evidenceIds: [s], apply: true });
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    if (op === 'query')
      return { answer: 'Atlas listens on 4100.', citations: ['source:' + guide], uncertainty: [] } as T;
    return original<T>(op, args);
  };
  const { plan } = await v.wikiFile(await v.wikiQuery('Port?'), { title: 'Weekly port', apply: true });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await v.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + guide),
    revision: 1,
    commit: rev,
    sources: [{ id: guide }, { id: host }],
    confirm: true,
  });
  const b = await commit('extra.md', 'Atlas host.\n\nAddendum.');
  const second = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  const id = wikiPageId('source:' + host);
  await v.reviewProject({ action: 'both', id, revision: 1, commit: b, from: host, to: second, confirm: true });
  await v.reviewProject({
    action: 'review',
    id,
    revision: 2,
    commit: b,
    sources: [{ id: second, paragraph: 1 }],
    confirm: true,
  });
  await commit('extra.md', 'Atlas host.');
  const before = calls.length;
  const pending = await list(v);
  const w = pending.watches[0]!;
  assert.equal(w.changed, true);
  assert.equal(w.ready, false);
  await assert.rejects(v.projectImpact({ action: 'refresh', ...handle(w), confirm: true }), invalid);
  assert.equal(calls.length, before);
  const item = pending.groups.find((g) => g.latest === host)!;
  assert.deepEqual(item.questions, [w.id]);
  const proposal = await v.projectImpact({ action: 'prepare', ...handle(item), confirm: true });
  assert.ok(proposal.action === 'prepare' && proposal.plan);
  await v.wikiApply(proposal.plan);
  const updated = (await list(v)).watches[0]!;
  assert.ok(updated.ready);
  const refreshed = await v.projectImpact({ action: 'refresh', ...handle(updated), confirm: true });
  assert.ok(refreshed.action === 'refresh');
  await v.wikiApply(refreshed.plan);
  assert.equal((await list(v)).watches[0]!.changed, false);
});
