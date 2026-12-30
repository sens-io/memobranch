import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { localAdminPrincipal, MemoryVault, openProject, projectFromEnv, syncSources } from '../src/index.js';
import { wikiPageId } from '../src/wiki-schema.js';
import { projectFixture } from './project-fixture.js';

test('Git project switches versions without changing authority or applying new text', async t => {
  const { vault, initial, git, vaultHead, commit, propose, fact, cli, project, tenant } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  assert.match((await cli('recall', 'Atlas')).text, /\b4100\b/);
  await git('switch', '-qc', 'feature');
  const other = await commit('guide.md', fact(4200));
  const before = await vaultHead();
  const recall = await vault.recall('Atlas');
  assert.equal(recall.text, '');
  assert.deepEqual(recall.memories, []);
  assert.equal(recall.project?.checks[0]?.status, 'changed');
  assert.equal((await vault.debugRecall('Atlas')).receipt.decisions[0]?.reason, 'project');
  assert.equal((await vault.contextDetailed('Atlas')).text, '');
  assert.match(await vault.context('Atlas'), /Project references changed/);
  assert.equal(await vault.context('Atlas', { maxTokens: 5 }), '');
  assert.match((await new MemoryVault(vault.root, { project: { ...project, mode: 'preview' } }).recall('Atlas')).text, /\b4100\b/);
  assert.equal(await vaultHead(), before);
  const candidate = (await propose(4200)).id;
  assert.equal((await vault.recall('Atlas')).text, '');
  await assert.rejects(vault.reviewProject({ action: 'approve', candidate, confirm: true, commit: initial }));
  await vault.reviewProject({ action: 'approve', candidate, commit: other, confirm: true });
  assert.doesNotMatch(await readFile(join(vault.root,'MEMORY.md'),'utf8'), /\b4100\b|\b4200\b/);
  assert.match((await vault.recall('Atlas', { limit: 1 })).text, /\b4200\b/);
  assert.doesNotMatch(await vault.context('Atlas'), /\b4100\b/);
  const snapshot = await vaultHead();
  await git('switch', '-q', 'main');
  const restored = await vault.recall('Atlas');
  assert.match(restored.text, /\b4100\b/);
  assert.doesNotMatch(restored.text, /\b4200\b/);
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
  assert.match((await vault.wikiQuery('Atlas')).answer, /\b4100\b/);
  assert.match((await vault.recall('Atlas')).text, /\b4100\b/);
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
  for (const client of ['codex','claude-code']) assert.match(ask(client), /\b4100\b/);
  await commit('guide.md', fact(4200));
  for (const client of ['codex','claude-code']) assert.doesNotMatch(ask(client), /\b4100\b|\b4200\b/);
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
  assert.deepEqual(status.result.candidates, [candidate]);
  const payload = { action: 'approve', candidate, commit: initial, confirm: true };
  assert.equal((await call('project-review', { ...payload, confirm: false })).status, 400);
  assert.equal((await call('project-review', { ...payload, root: process.cwd() })).status, 400);
  const attempts = await Promise.all([call('project-review', payload), call('project-review', payload)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200,400]);
  assert.match(await (await call('recall', { query: 'Atlas' })).text(), /\b4100\b/);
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

test('switching branches cannot file a previous answer or contaminate a new compilation', async t => {
  const { vault, capture, git, commit, fact, vaultHead } = await projectFixture(t);
  // The evidence path on each branch contains the other branch's port as part of its timestamp.
  const captureAt = async (timestamp: string) => {
    const clock = t.mock.method(Date.prototype, 'toISOString', () => timestamp);
    try { return await capture(); } finally { clock.mock.restore(); }
  };
  const original = await captureAt('2026-12-30T11:34:20.057Z');
  assert.ok(original.path.includes('4200'));
  const first = String(original.meta.id);
  await vault.wikiIngest({ evidenceIds: [first], apply: true });
  const answer = await vault.wikiQuery('Atlas');
  const before = await vaultHead();
  await git('switch','-qc','release');
  await commit('guide.md', fact(4200));
  await assert.rejects(vault.wikiFile(answer, { title: 'Atlas', apply: true }));
  await assert.rejects(vault.wikiIngest({ evidenceIds: [first], apply: true }));
  assert.match((await vault.wikiQuery('Atlas')).uncertainty.join(' '), /changed/);
  assert.equal(await vaultHead(), before);
  const updated = await captureAt('2026-12-30T12:34:10.057Z');
  assert.ok(updated.path.includes('4100'));
  const current = String(updated.meta.id);
  const { plan } = await vault.wikiIngest({ evidenceIds: [current] });
  assert.ok(plan);
  const preview = await vault.wikiPreview(plan);
  assert.equal(preview.pages[0]?.after.evidence.length, 1);
  await vault.wikiApply(plan);
  const checkBranch = async (port: number, evidence: string, priorPort: RegExp) => {
    assert.equal((await vault.wikiQuery('Atlas')).answer, fact(port));
    const result = await vault.recall('Atlas');
    assert.deepEqual(result.wikiPages.map(page => page.evidence), [[evidence]]);
    const record = JSON.parse(result.text);
    assert.equal(record.body.split('<!-- MEMOBRANCH_WIKI_LINKS -->')[0].trim(), fact(port));
    assert.deepEqual(record.evidence, [evidence]);
    assert.doesNotMatch(result.text, priorPort);
  };
  await checkBranch(4200, updated.path, /\b4100\b/);
  await git('switch','-q','main');
  await checkBranch(4100, original.path, /\b4200\b/);
});

test('historical support withdraws linked answers and cannot be reset by compilation', async t => {
  const { vault, capture, initial } = await projectFixture(t);
  const id = String((await capture()).meta.id);
  await vault.wikiIngest({ evidenceIds: [id], apply: true });
  const answer = await vault.wikiQuery('Atlas');
  await vault.wikiFile(answer, { title: 'Atlas question', apply: true });
  assert.equal((await vault.recall('Atlas')).wikiPages.length, 2);
  const item = (await vault.recall('Atlas')).wikiPages.find(p => p.key === 'source:' + id)!;
  const review = { action: 'review', id: item.id, revision: item.revision, commit: initial,
    sources: [{ id }], historical: true, confirm: true };
  await vault.reviewProject(review);
  assert.equal((await vault.recall('Atlas')).text, '');
  assert.equal((await vault.wikiQuery('Atlas')).citations.length, 0);
  assert.equal((await new MemoryVault(vault.root).recall('Atlas')).text, '');
  await assert.rejects(vault.wikiIngest({ evidenceIds: [id], apply: true }));
  await vault.reviewProject({ ...review, revision: item.revision + 1, historical: false });
  const { plan } = await vault.wikiIngest({ evidenceIds: [id] });
  assert.ok(plan);
  assert.equal((await vault.wikiPreview(plan)).pages.find(p => p.key === item.key)?.after.projectReview?.commit, initial);
  await vault.wikiApply(plan);
  assert.match((await vault.recall('Atlas')).text, /\b4100\b/);
});

test('semantic repairs remain bound to the project where they were generated', async t => {
  const { vault, capture, initial, llm, git, commit, fact } = await projectFixture(t);
  const id = String((await capture()).meta.id);
  const { plan } = await vault.wikiIngest({ evidenceIds: [id], apply: true });
  assert.ok(plan);
  Object.defineProperty(llm, 'configured', { value: true });
  llm.wiki = async <T>() => ({ suggestions: [{ kind: 'gap', message: 'Clarify port', pageKeys: [plan.pages[0]!.key],
    evidenceIds: [id], repairs: [{ ...plan.pages[0], body: 'Atlas local port 4100.' }] }] }) as T;
  const { plans } = await vault.wikiLint({ semantic: true });
  assert.equal(plans[0]?.project?.commit, initial);
  assert.equal((await vault.wikiPreview(plans[0])).pages.length, 1);
  await assert.rejects(new MemoryVault(vault.root).wikiPreview(plans[0]));
  await git('switch','-qc','other');
  await commit('guide.md',fact(4200));
  await assert.rejects(vault.wikiApply(plans[0]));
  await git('switch','-q','main');
  await vault.wikiApply(plans[0]);
  assert.match((await vault.recall('Atlas')).text, /Atlas local port/);
});

test('historical versions allow fresh approval but a replacement repository cannot reuse it', async t => {
  const { vault, initial, capture, propose, source, commit, git, fact } = await projectFixture(t);
  const { memoryId } = await vault.approve((await propose(4100)).id);
  const id = (await capture()).meta.id;
  await vault.reviewProject({ action: 'review', id: memoryId, revision: 1, sources: [{id}], commit: initial,
    historical: true, confirm: true });
  const current = await commit('guide.md',fact(4200));
  await vault.reviewProject({ action: 'approve', candidate: (await propose(4200)).id, commit: current, confirm: true });
  assert.match((await vault.recall('Atlas')).text, /\b4200\b/);
  await rename(source, source + '-prior');
  await mkdir(source);
  await git('init','-q','-b','main');
  await commit('guide.md',fact(4200));
  assert.equal((await vault.recall('Atlas')).text, '');
});

test('configuration result cap is applied to current versions and changing roles invalidate reads', async t => {
  const { vault, git, commit, propose, fact } = await projectFixture(t);
  await vault.approve((await propose(4100)).id);
  await git('switch','-qc','new');
  const current = await commit('guide.md',fact(4200));
  await vault.reviewProject({ action: 'approve', candidate: (await propose(4200)).id, commit: current, confirm: true });
  const config = await vault.config();
  config.limits.maxResults = 1;
  await writeFile(join(vault.root,'agent-memory.json'), JSON.stringify(config));
  for (const name of ['new','main']) {
    await git('switch','-q',name);
    const result = await vault.recall('Atlas');
    assert.equal(result.memories.length, 1);
    assert.match(result.text, name === 'main' ? /\b4100\b/ : /\b4200\b/);
  }
  let changed = false;
  await assert.rejects(vault.context('Atlas', { tokenCounter: { name: 'local', estimated: true, count(text) {
    if (!changed) { changed = true; vault.principal.scopes = ['public']; }
    return text.length;
  } } }), { code: 'AUTHORIZATION_DENIED' });
});

test('a repeated entity key keeps both versions with their own links', async t => {
  const { llm, vault, git, commit, fact, capture } = await projectFixture(t);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof llm.wiki>[0], data: object) => {
    const result = await original<any>(op, data);
    if (op === 'compile') {
      const source = result.pages[0];
      source.links = ['entity:atlas'];
      result.pages.push({ ...source, key: 'entity:atlas', pageType: 'entity', links: [source.key] });
      const link = '[Atlas](' + wikiPageId('entity:atlas') + '.md#server)';
      source.body += ' [dev]: ' + link + ' and `' + link + '`';
    }
    return result as T;
  };
  const compile = async () => vault.wikiIngest({ evidenceIds: [String((await capture()).meta.id)], apply: true });
  await compile();
  await git('switch','-qc','new');
  await commit('guide.md',fact(4200));
  await compile();
  const current = await vault.recall('Atlas');
  assert.equal(current.wikiPages.length, 2);
  const version = current.wikiPages.find(p => p.key.startsWith('entity:atlas:version:'))!;
  const body = current.wikiPages.find(p => p.key.startsWith('source:'))!.body;
  assert.ok(body.includes('[Atlas](' + version.id + '.md#server)'));
  assert.ok(body.includes('`[Atlas](' + wikiPageId('entity:atlas') + '.md#server)`'));
  assert.match(current.text,/\b4200\b/);
  assert.doesNotMatch(current.text,/\b4100\b/);
  await git('switch','-q','main');
  const prior = await vault.recall('Atlas');
  assert.equal(prior.wikiPages.length, 2);
  assert.match(prior.text,/\b4100\b/);
  assert.doesNotMatch(prior.text,/\b4200\b/);
});

test('new evidence and a broadened claim supersede paragraph-only Wiki approval', async t => {
  const { vault, capture, commit, sync, fact, llm } = await projectFixture(t);
  const head = await commit('guide.md', fact(4100) + '\n\nAtlas release is red.');
  const a = String((await capture()).meta.id);
  const { plan } = await vault.wikiIngest({ evidenceIds: [a], apply: true });
  const first = (await vault.recall('Atlas')).wikiPages[0]!;
  await vault.reviewProject({ action: 'review', id: first.id, revision: first.revision, sources: [{ id: a, paragraph: 1 }], commit: head, confirm: true });
  await commit('extra.md','Atlas release schedule.');
  const b = (await sync()).entries.find(e => e.path === 'extra.md')!.evidenceId!;
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof llm.wiki>[0], data: object) => {
    const r = await original<any>(op, data);
    if (op === 'compile') r.pages.push({ ...plan!.pages[0], body: 'Atlas listens on 4100. The release is red.' });
    return r as T;
  };
  const next = await vault.wikiIngest({ evidenceIds: [b] });
  const changes = (await vault.wikiPreview(next.plan)).pages.find(p => p.key === first.key)!;
  assert.equal(changes.after.projectReview?.sources.length, 2);
  assert.ok(changes.after.projectReview?.sources.every(s => !s.paragraph));
  await vault.wikiApply(next.plan);
  assert.equal((await vault.recall('Atlas')).wikiPages.length, 2);
  await commit('guide.md',fact(4100) + '\n\nAtlas release is green.');
  assert.doesNotMatch((await vault.recall('Atlas')).text,/red/);
});

test('answer cannot cross a withdrawal of an indirect supporting page', async t => {
  const { vault, capture, llm, initial } = await projectFixture(t);
  const id = String((await capture()).meta.id);
  await vault.wikiIngest({ evidenceIds: [id], apply: true });
  await vault.wikiFile(await vault.wikiQuery('Atlas'), { title: 'TaskOctagon', apply: true });
  const source = (await vault.recall('Atlas')).wikiPages.find(p => p.key === 'source:' + id)!;
  assert.equal((await vault.recall('TaskOctagon')).wikiPages.length, 1);
  llm.answer = async () => {
    await vault.reviewProject({ action: 'review', id: source.id, revision: source.revision, sources: [{id}], commit: initial,
      historical: true, confirm: true });
    return 'Invalid after support withdrawal';
  };
  await assert.rejects(vault.answer('TaskOctagon'), { code: 'VALIDATION_FAILED' });
  assert.equal((await vault.recall('TaskOctagon')).text, '');
});

test('a replacement repository requires a new import for ordinary approval too', async t => {
  const { vault, propose, source, git, commit, fact, sync } = await projectFixture(t);
  const first = await propose(4100);
  const prior = await vault.approve(first.id);
  const ev = (await sync()).entries[0]!.evidenceId!;
  const pending = (await vault.propose({ key: 'Atlas port', kind: 'fact', statement: 'Atlas listens at 4100.',
    confidence: 1, explicit: true, conditions: [], tags: [], scope: 'project', sensitivity: 'internal' }, [(await vault.get(ev)).path])).id;
  assert.notEqual(first.id, pending);
  assert.equal((await vault.get(pending)).meta.status, 'pending');
  await vault.setMemoryValidity(prior.memoryId, { validFrom: new Date(Date.now() + 86400000).toISOString(), validUntil: null, expectedRevision: 1 });
  const status = await vault.projectStatus();
  assert.ok(status.configured && !status.candidates.includes(pending));
  await vault.setMemoryValidity(prior.memoryId, { validFrom: null, validUntil: null, expectedRevision: 2 });
  await rename(source, source + '-prior');
  await mkdir(source);
  await git('init','-q','-b','main');
  await commit('guide.md',fact(4100));
  assert.equal((await vault.recall('Atlas')).text,'');
  assert.equal((await sync()).entries[0]?.action,'added');
  const next = await vault.approve((await propose(4100)).id);
  assert.notEqual(next.memoryId, prior.memoryId);
  assert.match((await vault.recall('Atlas')).text, /\b4100\b/);
});

test('automatic reference text fits complete records and recall receipts can be reused at the cap', async t => {
  const { fitReferenceText } = await import('../src/git-project.js');
  const { inspectRecall } = await import('../src/recall-debug.js');
  const { vault } = await projectFixture(t);
  const large = JSON.stringify({ body: 'x'.repeat(5870) });
  assert.equal(fitReferenceText(large,large.length+6,'intro\n',''), 'intro\n' + large);
  assert.equal(fitReferenceText(large+'\n\nsmall',6000,'a'.repeat(110),'b'.repeat(110)), 'a'.repeat(110)+'b'.repeat(110)+'small');
  const config = await vault.config();
  const run = (previous?: unknown) => inspectRecall(vault.root,config,vault.principal,'Atlas',previous,async list => {
    for (let i=1;i<=1001;i++) list.push({ id: 'a'+i, rank: i, revision: 1, score: 1, baseline: 1, semantic: false, reason: 'limit' });
  });
  const receipt = await run();
  assert.equal(receipt.receipt.decisions.length,1000);
  assert.equal(receipt.omittedDecisions,1);
  assert.equal((await run(receipt.receipt)).comparison.length,1000);
});

test('upgrading a legacy import to a bound project preserves source-specific approval', async t => {
  const { vault, source, git, propose, commit, fact } = await projectFixture(t);
  const old = new MemoryVault(vault.root);
  const id = (await syncSources(old,source,{git:true,confirm:true})).entries[0]!.evidenceId!;
  const first = await old.propose({key:'Atlas port', kind:'fact', statement:fact(4100), conditions:[], tags:[],
    confidence:1, explicit:true, scope:'project', sensitivity:'internal'},[(await old.get(id)).path]);
  await old.approve(first.id);
  await git('switch','-qc','upgraded');
  const current = await commit('guide.md',fact(4200));
  const next = await propose(4200);
  const status = await vault.projectStatus();
  assert.ok(status.configured && status.candidates.includes(next.id));
  await vault.reviewProject({ action:'approve', candidate:next.id, commit:current, confirm:true });
  assert.match((await vault.recall('Atlas')).text,/\b4200\b/);
  await git('switch','-q','main');
  assert.match((await vault.recall('Atlas')).text,/\b4100\b/);
  await rename(source,source + '-legacy');
  await mkdir(source);
  await git('init','-q','-b','main');
  const head = await commit('guide.md',fact(4100));
  await vault.reviewProject({action:'approve',candidate:(await propose(4100)).id,commit:head,confirm:true});
  assert.match((await vault.recall('Atlas')).text,/\b4100\b/);
});

test('rejecting a conflict restores only that project despite identically named pending work', async t => {
  const { vault, git, source, commit, fact, propose } = await projectFixture(t);
  const memory = await vault.approve((await propose(4100)).id);
  const other = await propose(4300);
  await vault.consolidate();
  assert.equal((await vault.get(memory.memoryId)).meta.status, 'conflicted');
  await rename(source,source + '-a');
  await mkdir(source);
  await git('init','-q','-b','main');
  await commit('guide.md',fact(4400));
  const another = await propose(4400);
  await vault.reject(other.id, 'Original is correct');
  assert.equal((await vault.get(memory.memoryId)).meta.status,'active');
  assert.equal((await vault.get(another.id)).meta.status,'pending');
});
