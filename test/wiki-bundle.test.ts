import { join } from 'node:path';
import { mkdir, readdir, readFile, lstat, rename, rmdir, symlink, writeFile } from 'node:fs/promises';
import { startWebServer } from '../src/web.js';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { MemoryVault, localAdminPrincipal } from '../src/index.js';
import { withOperation } from '../src/operation.js';
import { WikiEngine } from '../src/wiki.js';
import { wikiPageId } from '../src/wiki-schema.js';
import { wikiLocalLinks } from '../src/wiki-links.js';
import { exec, masterKey, projectFixture } from './project-fixture.js';

const invalid = { code: 'VALIDATION_FAILED' };
const main = 'entity:atlas',
  guide = 'concept:guide',
  keys = [main, guide],
  first = wikiPageId(main) + '.md',
  second = wikiPageId(guide) + '.md';
async function linked(t: TestContext, inline = true, extraTitle = '', linkPrefix = '', example = '') {
  const f = await projectFixture(t),
    v = f.vault;
  const id = String((await f.capture()).meta.id),
    source = 'source:' + id;
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  let calls = 0;
  f.llm.wiki = async <T>(op: string) => {
    calls++;
    if (op !== 'compile') throw Error('No provider calls during exchange');
    const base = {
      evidenceIds: [id],
      uncertainty: ['Unconfirmed & local'],
      conditions: ['For the test site [only]'],
      expiresAt,
      status: 'active',
    };
    return {
      pages: [
        {
          ...base,
          key: source,
          title: 'Guide source',
          pageType: 'source',
          summary: 'Not selected',
          links: [],
          body: 'Do not copy this raw excerpt',
        },
        {
          ...base,
          key: main,
          title: 'Atlas [A] (2026)' + extraTitle,
          pageType: 'entity',
          summary: 'Local port',
          links: [guide, source],
          body: 'The Atlas port is 4100.' + (inline ? ' [Guide](' + linkPrefix + second + '#server)' : '') + example,
        },
        {
          ...base,
          key: guide,
          title: '指南 🚀',
          pageType: 'concept',
          summary: 'Local only',
          links: [main],
          body: '# Server\n\nFor the local server only.',
        },
      ],
    } as T;
  };
  await v.wikiIngest({ evidenceIds: [id], apply: true });
  const head = await f.vaultHead();
  const preview = await v.wikiBundle({ action: 'export', keys });
  if (preview.status !== 'preview') throw Error();
  const result = await v.wikiBundle({ action: 'export', keys: [...keys].reverse(), approval: preview.approval });
  if (result.status !== 'exported') throw Error();
  const changes = {
    ...result.files,
    [first]: result.files[first]!.replace('port is 4100.', 'port is 4100 for development.'),
    [second]: result.files[second]!.replace('For the local server only.', 'Local server only. 测试环境。'),
  };
  return { ...f, v, id, source, head, preview, result, changes, expiresAt, modelCalls: () => calls };
}

test('portable pages preserve YAML 1.2 metadata, relative internal links and original evidence while excluding all unselected bodies', async (t) => {
  const { head, vaultHead, result, preview, id, modelCalls, expiresAt } = await linked(t);
  assert.equal(await vaultHead(), head);
  assert.equal(modelCalls(), 1);
  assert.equal(preview.pages.length, 2);
  assert.equal(preview.pages.find((p) => p.key === main)?.omittedLinks, 1);
  assert.ok(!('files' in preview));
  assert.deepEqual(preview.previewFiles, result.files);
  assert.match(preview.notice, /plaintext/);
  assert.deepEqual(Object.keys(result.files).sort(), ['index.md', first, second].sort());
  const front = (name: string) => parse(result.files[name]!.split('---\n')[1]!, { schema: 'core' });
  assert.equal(front('index.md').okf_version, '0.3');
  assert.deepEqual(wikiLocalLinks(result.files['index.md']!.split('---\n')[2]!).sort(), [first, second].sort());
  assert.equal(front(first).type, 'entity');
  assert.equal(front(second).title, '指南 🚀');
  assert.equal(front(first).sources[0].id, id);
  assert.ok(front(first).sources[0].resource);
  assert.equal(front(first).stale_after, expiresAt);
  assert.equal(front(first).generated.at, result.pages.find((p) => p.key === main)!.updatedAt);
  assert.ok(wikiLocalLinks(result.files[first]!.split('---\n')[2]!).includes(second));
  assert.ok(wikiLocalLinks(result.files[second]!.split('---\n')[2]!).includes(first));
  assert.doesNotMatch(JSON.stringify(result), /Do not copy|Project Atlas listens|git\\+file|Guide source/);
});

test('review two edits with no model calls, store immutable evidence once, then explicitly approve a single dependent-aware plan', async (t) => {
  const { v, head, vaultHead, changes, modelCalls } = await linked(t);
  const request = { action: 'return', files: changes };
  const inspected = await v.wikiBundle(request);
  if (inspected.status !== 'preview') throw Error();
  assert.equal(inspected.edits.length, 2);
  assert.ok(inspected.edits.every((edit) => edit.diff.added > 0));
  assert.equal(await vaultHead(), head);
  const received = await v.wikiBundle({ ...request, approval: inspected.approval });
  if (received.status !== 'proposed') throw Error();
  assert.equal(received.plan.kind, 'exchange');
  assert.equal(received.plan.pages.length, 2);
  assert.ok(received.plan.sourceIds.includes(received.evidenceId));
  assert.equal((await v.get(received.evidenceId)).meta.type, 'evidence');
  const afterCapture = await vaultHead();
  assert.notEqual(afterCapture, head);
  assert.doesNotMatch((await v.get(wikiPageId(main))).body, /for development/);
  const duplicate = await v.wikiBundle({ ...request, approval: inspected.approval });
  assert.equal(duplicate.status, 'proposed');
  assert.equal(await vaultHead(), afterCapture);
  const preview = await v.wikiPreview(received.plan);
  assert.equal(preview.pages.filter((p) => p.operation === 'update').length, 2);
  assert.match(preview.pages.find((p) => p.key === main)!.after.body, /for development/);
  await assert.rejects(v.wikiApply({ ...received.plan, kind: 'repair' }), invalid);
  const applied = await v.wikiApply(received.plan);
  assert.equal(applied.pageIds.length, 2);
  const current = await v.get(wikiPageId(guide));
  assert.match(current.body, /测试环境/);
  assert.match(current.body, /Local server only/);
  assert.doesNotMatch(current.body, /For the local server only/);
  assert.equal(current.meta.revision, 2);
  assert.deepEqual(current.meta.conditions, ['For the test site [only]']);
  assert.ok((current.meta.evidence as string[]).some((p) => p.includes(received.evidenceId)));
  assert.doesNotMatch(current.body, /Back to index|retained context/);
  await assert.rejects(v.wikiBundle(request), invalid);
  await assert.rejects(v.wikiApply(received.plan), invalid);
  assert.equal(modelCalls(), 1);
});

test('selective export reports omitted relations and never includes an unselected body, even after round trip', async (t) => {
  const { v } = await linked(t, false);
  const selection = { action: 'export', keys: [main] };
  const preview = await v.wikiBundle(selection);
  if (preview.status !== 'preview') throw Error();
  assert.equal(preview.pages[0]!.omittedLinks, 2);
  const done = await v.wikiBundle({ ...selection, approval: preview.approval });
  if (done.status !== 'exported') throw Error();
  assert.equal(Object.keys(done.files).length, 2);
  assert.doesNotMatch(JSON.stringify(done), /指南|For the local server only/);
  const files = Object.fromEntries(
    Object.entries(done.files).map(([path, s]) => [path, s.replace('4100.', '4100 here.').replaceAll('\n', '\r\n')])
  );
  const proposed = await v.wikiBundle({ action: 'return', files });
  if (proposed.status !== 'preview') throw Error();
  const reviewed = await v.wikiBundle({ action: 'return', files, approval: proposed.approval });
  if (reviewed.status !== 'proposed') throw Error();
  assert.ok((await v.wikiPreview(reviewed.plan)).affectedPageKeys.includes(guide));
});

test('selection, links, metadata, proof, current scope, version and changed files are checked again before capture', async (t) => {
  const { v, result, changes, preview, head, vaultHead, tenant, project, commit, fact } = await linked(t);
  const request = { action: 'return', files: changes };
  const proposal = await v.wikiBundle(request);
  if (proposal.status !== 'preview') throw Error();
  for (const input of [
    { action: 'export', keys: [main] },
    { action: 'export', keys: [main, main] },
    { action: 'export', keys, approval: proposal.approval },
    { action: 'export', keys, approval: preview.approval, directory: 'not allowed' },
    { action: 'return', files: result.files },
    { action: 'return', files: { ...changes, 'extra.md': 'not selected' } },
    {
      action: 'return',
      files: { ...changes, [first]: changes[first]!.replace('scope: "project"', 'scope: "public"') },
    },
    { action: 'return', files: { ...changes, [second]: changes[second]!.replace('index.md', 'other.md') } },
    {
      action: 'return',
      files: { ...changes, [first]: changes[first]!.replace('for development', '[outside](../private.md)') },
    },
    {
      action: 'return',
      files: { ...changes, [second]: changes[second]!.replace('测试', '错误') },
      approval: proposal.approval,
    },
    { action: 'return', files: { ...changes, 'index.md': changes['index.md']! + 'changed' } },
    {
      action: 'return',
      files: { ...changes, [first]: changes[first]!.replace('for development', '<!-- MEMOBRANCH_WIKI_LINKS -->') },
    },
    {
      action: 'return',
      files: { ...changes, [first]: changes[first]!.replace('for development', '<b>modified</b>') },
    },
  ])
    await assert.rejects(v.wikiBundle(input), invalid);
  const readOnly = new MemoryVault(v.root, {
    project,
    masterKey,
    principal: { ...localAdminPrincipal(), id: 'someone', tenantId: tenant, permissions: ['read'] },
  });
  await assert.rejects(readOnly.wikiBundle({ action: 'export', keys, approval: preview.approval }), invalid);
  await assert.rejects(readOnly.wikiBundle(request), { code: 'AUTHORIZATION_DENIED' });
  const before = await v.wikiBundle(request);
  assert.equal(before.status, 'preview');
  await commit('guide.md', fact(4200));
  await assert.rejects(v.wikiBundle({ ...request, approval: proposal.approval }), invalid);
  await assert.rejects(v.wikiBundle({ action: 'export', keys, approval: preview.approval }), invalid);
  assert.equal(await vaultHead(), head);
});

test('revoked sources, private notes, stale approvals and expired support never become plaintext exports', async (t) => {
  const { v, expiresAt, preview, source, changes } = await linked(t);
  const now = Date.now;
  try {
    Date.now = () => Date.parse(expiresAt) + 1;
    await assert.rejects(v.wikiBundle({ action: 'export', keys, approval: preview.approval }), invalid);
  } finally {
    Date.now = now;
  }
  await v.wikiRevoke(source, 'withdraw');
  await assert.rejects(v.wikiBundle({ action: 'return', files: changes }), invalid);
  await assert.rejects(v.wikiBundle({ action: 'export', keys }), invalid);
  const f = await projectFixture(t);
  const secret = await f.vault.capture({
    content: 'Private note',
    sensitivity: 'secret',
    scope: 'user',
    extract: false,
  });
  await f.vault.wikiIngest({ evidenceIds: [secret.evidenceId], apply: true });
  await assert.rejects(f.vault.wikiBundle({ action: 'export', keys: ['source:' + secret.evidenceId] }), invalid);
});

test('CLI publishes a new folder once, checks the preview destination and captures edited pages without overwriting originals', async (t) => {
  const { root, v, cli, vaultHead, head } = await linked(t);
  const folder = join(root, 'Shared notes');
  const args = ['bundle', 'export', ...keys, '--directory', folder];
  const preview = await cli(...args);
  await assert.rejects(lstat(folder), { code: 'ENOENT' });
  await assert.rejects(
    cli('bundle', 'export', ...keys, '--directory', folder + '-second', '--approval', preview.approval)
  );
  await assert.rejects(cli('bundle', 'export', ...keys, '--directory', join(v.root, 'wiki', 'extra')));
  assert.equal(await vaultHead(), head);
  const done = await cli(...args, '--approval', preview.approval);
  assert.equal(done.status, 'exported');
  assert.deepEqual((await readdir(folder)).sort(), ['index.md', first, second].sort());
  assert.equal((await lstat(folder)).mode & 0o077, 0);
  assert.equal((await lstat(join(folder, first))).mode & 0o077, 0);
  await assert.rejects(cli(...args, '--approval', preview.approval));
  const path = join(folder, first);
  const change = (await readFile(path, 'utf8')).replace('port is 4100.', 'port is 4100 here.');
  await writeFile(path, change);
  const returned = ['bundle', 'return', '--directory', folder];
  const inspect = await cli(...returned);
  assert.equal(inspect.edits.length, 1);
  assert.equal(await vaultHead(), head);
  await writeFile(path, change.replace('here', 'instead'));
  await assert.rejects(cli(...returned, '--approval', inspect.approval));
  assert.equal(await vaultHead(), head);
  await writeFile(path, change);
  const result = await cli(...returned, '--approval', inspect.approval);
  assert.equal(result.status, 'proposed');
  assert.doesNotMatch((await v.get(wikiPageId(main))).body, /4100 here/);
  const plan = join(root, 'proposal.json');
  await writeFile(plan, JSON.stringify(result));
  assert.ok((await cli('wiki', 'preview', '--file', plan)).pages.length);
  await cli('wiki', 'apply', '--file', plan);
  assert.match((await v.get(wikiPageId(main))).body, /4100 here/);
  assert.equal(await readFile(path, 'utf8'), change);
});

test('directory adapter rejects symbolic links and protects unrelated files and occupied destinations', async (t) => {
  const { root, v } = await linked(t);
  const directory = join(root, 'existing');
  await mkdir(directory);
  const prior = join(directory, 'index.md');
  await writeFile(prior, 'existing note');
  const request = { action: 'export' as const, keys, directory };
  await assert.rejects(v.wikiBundleDirectory(request), invalid);
  await symlink(prior, join(directory, first));
  await assert.rejects(v.wikiBundleDirectory({ action: 'return', directory }), invalid);
  assert.equal(await readFile(prior, 'utf8'), 'existing note');
  const spare = join(root, 'another');
  const p = await v.wikiBundleDirectory({ ...request, directory: spare });
  assert.equal(p.status, 'preview');
  if (p.status !== 'preview') throw Error();
  const results = await Promise.allSettled(
    [1, 2].map(() => v.wikiBundleDirectory({ ...request, directory: spare, approval: p.approval }))
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await readdir(spare)).length, 3);
});

test('Web round-trip takes Markdown strings only and never grants an arbitrary path or automatic approval', async (t) => {
  const { project, v, changes, root, head, vaultHead } = await linked(t);
  const server = await startWebServer(v.root, { project, masterKey });
  t.after(() => server.stop());
  const request = async (data: object, status = 200) => {
    const res = await fetch(server.url + '/api/bundle', {
      method: 'POST',
      headers: { Origin: server.url, Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const value = (await res.json()) as any;
    assert.equal(res.status, status, JSON.stringify(value));
    return status === 200 ? value.result : value.error;
  };
  await request({ action: 'export', keys, directory: root }, 400);
  const preview = await request({ action: 'export', keys });
  assert.equal(preview.status, 'preview');
  const sent = await request({ action: 'export', keys, approval: preview.approval });
  assert.equal(sent.status, 'exported');
  assert.equal(Object.keys(sent.files).length, 3);
  const returned = await request({ action: 'return', files: changes });
  assert.equal(returned.edits.length, 2);
  assert.equal(await vaultHead(), head);
  const badFormat = await request(
    { action: 'return', files: { ...changes, [first]: changes[first]!.replace('The Atlas', '    The Atlas') } },
    400
  );
  assert.equal(badFormat.bundleFormatting, 'indent');
  const original = WikiEngine.prototype.proposeBundle;
  let calls = 0;
  const broken = t.mock.method(
    WikiEngine.prototype,
    'proposeBundle',
    async function (this: WikiEngine, ...args: Parameters<typeof original>) {
      if (++calls === 2) throw new Error('synthetic failure after capture, private diagnostic');
      return original.apply(this, args);
    }
  );
  const failed = await request({ action: 'return', files: changes, approval: returned.approval }, 400);
  broken.mock.restore();
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic/);
  assert.equal((await v.get(failed.completedBundle.evidenceId)).meta.type, 'evidence');
  assert.equal(failed.completedBundle.commit, await vaultHead());
  const saved = await request({ action: 'return', files: changes, approval: returned.approval });
  assert.equal(saved.evidenceId, failed.completedBundle.evidenceId);
  assert.equal(await vaultHead(), failed.completedBundle.commit);
  assert.equal(saved.plan.kind, 'exchange');
  assert.equal(saved.status, 'proposed');
  assert.doesNotMatch((await v.get(wikiPageId(main))).body, /for development/);
});

test('expiry after preparing the reviewed Wiki pages rolls the whole change back and keeps the captured edits', async (t) => {
  const { v, changes, expiresAt, vaultHead } = await linked(t);
  const request = { action: 'return', files: changes };
  const draft = await v.wikiBundle(request);
  if (draft.status !== 'preview') throw Error();
  const result = await v.wikiBundle({ ...request, approval: draft.approval });
  if (result.status !== 'proposed') throw Error();
  const before = await vaultHead(),
    now = Date.now;
  const internal = v as unknown as { rebuildGenerated(...args: unknown[]): Promise<void> };
  const original = internal.rebuildGenerated.bind(v);
  t.mock.method(internal, 'rebuildGenerated', async (...args: unknown[]) => {
    await original(...args);
    Date.now = () => Date.parse(expiresAt) + 1;
  });
  try {
    await assert.rejects(v.wikiApply(result.plan), /expired before approval/);
  } finally {
    Date.now = now;
  }
  assert.equal(await vaultHead(), before);
  assert.equal((await v.get(wikiPageId(main))).meta.revision, 1);
  assert.equal((await v.get(wikiPageId(guide))).meta.revision, 1);
  assert.match((await v.get(result.evidenceId)).body, /测试环境/);
});

async function returnPlan(v: MemoryVault, files: Record<string, string>) {
  const args = { action: 'return', files };
  const preview = await v.wikiBundle(args);
  if (preview.status !== 'preview') throw Error('Expected a preview');
  const saved = await v.wikiBundle({ ...args, approval: preview.approval });
  if (saved.status !== 'proposed') throw Error('Expected a proposal');
  return saved;
}

test('different authorized reviewers can approve the same exact edit despite unrelated visible records', async (t) => {
  const { v, project, tenant, changes } = await linked(t);
  const isolated = new MemoryVault(v.root, {
    project,
    masterKey,
    principal: {
      ...localAdminPrincipal(),
      id: 'author',
      tenantId: tenant,
      permissions: ['read', 'write'],
      scopes: ['project'],
    },
  });
  const review = new MemoryVault(v.root, {
    project,
    masterKey,
    principal: {
      ...localAdminPrincipal(),
      id: 'reviewer',
      tenantId: tenant,
      permissions: ['read', 'review'],
      scopes: ['project', 'public'],
    },
  });
  const item = await v.capture({
    content: 'Unrelated public fact',
    scope: 'public',
    sensitivity: 'public',
    extract: false,
  });
  const candidate = await v.propose(
    {
      key: 'Unrelated',
      statement: 'Unrelated public fact',
      kind: 'fact',
      scope: 'public',
      sensitivity: 'public',
      confidence: 1,
      explicit: true,
      conditions: [],
      tags: [],
    },
    [item.evidencePath]
  );
  const unrelated = await v.approve(candidate.id);
  // Populate a large approved catalog without 100 independent Git transactions.
  const original = await readFile(join(v.root, unrelated.memoryPath), 'utf8');
  const extra: string[] = [];
  for (let i = 0; i < 100; i++) {
    const id = 'mem-' + i.toString(16).padStart(12, '0');
    const path = 'wiki/public/fact/' + id + '.md';
    await writeFile(
      join(v.root, path),
      original.replaceAll(unrelated.memoryId, id).replaceAll('Unrelated', 'Other ' + i)
    );
    extra.push(path);
  }
  await v.git.commit('Fixture: approved unrelated records', v.principal, extra);
  assert.ok((await v.wikiCatalog()).length > 100);
  const own = await returnPlan(v, changes);
  const authored = await returnPlan(isolated, changes);
  const preview = await review.wikiPreview(authored.plan);
  assert.equal(preview.pages.length, 2);
  assert.deepEqual([...own.plan.contextKeys].sort(), [...authored.plan.contextKeys].sort());
  assert.ok(!Object.hasOwn(own.plan.snapshot, unrelated.memoryPath));
  assert.ok(!Object.hasOwn(own.plan.snapshot, item.evidencePath));
  const applied = await review.wikiApply(authored.plan);
  assert.equal(applied.pageIds.length, 2);
  await assert.rejects(review.wikiPreview(authored.plan), invalid);
});

for (const cycle of [false, true])
  test('private dependents stay out of recall until explicit review, cycle=' + cycle, async (t) => {
    const { v, llm, changes, source, expiresAt, vaultHead } = await linked(t);
    const privateEvidence = await v.capture({
      content: 'Restricted runbook',
      scope: 'project',
      sensitivity: 'sensitive',
      extract: false,
    });
    const target = 'source:' + privateEvidence.evidenceId;
    const title = 'PrivateAtlas';
    const draft = (id: string, body: string) => ({
      key: 'source:' + id,
      title,
      pageType: 'source',
      summary: 'Internal notes',
      body,
      evidenceIds: [id],
      links: [main],
      status: 'active',
      conditions: [],
      uncertainty: [],
    });
    llm.wiki = async <T>(op: string, input: object) => {
      if (op === 'navigate') return { keys: [main] } as T;
      const id = (input as { sources: { id: string }[] }).sources[0]!.id;
      const first = draft(id, 'PrivateAtlas port is 4100 for all uses');
      const second = {
        ...draft(id, 'PrivateAtlas team notes'),
        key: 'concept:restricted',
        pageType: 'concept',
        links: [target, main],
      };
      if (cycle) first.links.push(second.key);
      return { pages: cycle ? [first, second] : [first] } as T;
    };
    await v.wikiIngest({ evidenceIds: [privateEvidence.evidenceId], apply: true });
    const hasPrivate = async () =>
      (await v.search('PrivateAtlas', { includeSensitive: true })).some((h) => h.id === wikiPageId(target));
    assert.equal(await hasPrivate(), true);
    const received = await returnPlan(v, changes);
    assert.doesNotMatch(JSON.stringify(received.plan), /PrivateAtlas/);
    assert.ok(received.plan.contextKeys.includes(source));
    await v.wikiApply(received.plan);
    assert.equal(await hasPrivate(), false);
    assert.ok(!(await v.wikiCatalog()).some((p) => p.key === target));
    assert.ok((await v.wikiLint()).issues.some((i) => i.kind === 'stale' && i.pageKeys.includes(target)));
    assert.equal((await v.doctor()).healthy, true);
    const json = (await v.get(received.evidenceId)).body.split('\n\n').slice(1).join('\n\n');
    const captured = JSON.parse(json) as { changes: { key: string; body: string }[] };
    assert.ok(captured.changes.find((c) => c.key === main)!.body.includes('[Guide](' + second + '#server)'));
    llm.wiki = async <T>(op: string, input: object) => {
      assert.equal(op, 'compile');
      const id = (input as { sources: { id: string }[] }).sources[0]!.id;
      return {
        pages: [
          draft(id, 'Correction source'),
          {
            ...draft(privateEvidence.evidenceId, 'PrivateAtlas port 4100 applies only to development.'),
            evidenceIds: [privateEvidence.evidenceId, id],
          },
        ],
      } as T;
    };
    const fixed = await v.wikiCorrect(target, 'Use the reviewed development conditions.', { expectedRevision: 1 });
    assert.equal(await hasPrivate(), false);
    const affected = (await v.wikiPreview(fixed.plan)).affectedPageKeys;
    assert.ok(affected.includes(target));
    assert.equal(affected.includes('concept:restricted'), cycle);
    if (!cycle) {
      const start = await vaultHead();
      const now = Date.now;
      const internal = v as unknown as { rebuildGenerated(...args: unknown[]): Promise<void> };
      const original = internal.rebuildGenerated.bind(v);
      const rebuild = t.mock.method(internal, 'rebuildGenerated', async (...args: unknown[]) => {
        await original(...args);
        Date.now = () => Date.parse(expiresAt) + 1;
      });
      try {
        await assert.rejects(v.wikiApply(fixed.plan), /expired before approval/);
      } finally {
        Date.now = now;
        rebuild.mock.restore();
      }
      assert.equal(await vaultHead(), start);
      assert.equal(await hasPrivate(), false);
    }
    await v.wikiApply(fixed.plan);
    assert.equal(await hasPrivate(), true);
    assert.match((await v.get(wikiPageId(target))).body, /only to development/);
    if (cycle) assert.equal((await v.get(wikiPageId('concept:restricted'))).meta.revision, 2);
  });

test('returning a mixed selection uses the edited scope and restores a restricted dependent at the new scope', async (t) => {
  const { v, project, tenant, llm } = await linked(t);
  const creator = new MemoryVault(v.root, {
    project,
    masterKey,
    principal: { ...localAdminPrincipal(), id: 'other', tenantId: tenant, scopes: ['user'] },
    llm,
  });
  const extra = await creator.capture({
    content: 'Personal note',
    scope: 'user',
    sensitivity: 'internal',
    extract: false,
  });
  const extraKey = 'source:' + extra.evidenceId;
  const note = (id: string, body: string, links: string[]) => ({
    key: 'source:' + id,
    title: 'Note',
    pageType: 'source',
    summary: 'Note',
    body,
    evidenceIds: [id],
    links,
    status: 'active',
    conditions: [],
    uncertainty: [],
  });
  llm.wiki = async <T>() => ({ pages: [note(extra.evidenceId, 'Personal use', [])] }) as T;
  await creator.wikiIngest({ evidenceIds: [extra.evidenceId], apply: true });
  const restricted = await v.capture({
    content: 'Private checklist',
    scope: 'project',
    sensitivity: 'sensitive',
    extract: false,
  });
  const scoped = new MemoryVault(v.root, {
    project,
    masterKey,
    principal: { ...localAdminPrincipal(), id: 'scoped', tenantId: tenant, scopes: ['project'] },
    llm,
  });
  const target = 'source:' + restricted.evidenceId;
  llm.wiki = async <T>(op: string) =>
    (op === 'navigate' ? { keys: [main] } : { pages: [note(restricted.evidenceId, 'Checklist', [main])] }) as T;
  await scoped.wikiIngest({ evidenceIds: [restricted.evidenceId], apply: true });
  const exported = await v.wikiBundle({ action: 'export', keys: [...keys, extraKey] });
  if (exported.status !== 'preview') throw Error();
  const files = { ...exported.previewFiles! };
  files[first] = files[first]!.replace('port is 4100', 'default port is 4100');
  const single = await returnPlan(v, files);
  assert.equal((await v.get(single.evidenceId)).meta.scope, 'project');
  files[wikiPageId(extraKey) + '.md'] = files[wikiPageId(extraKey) + '.md']!.replace(
    'Personal use',
    'Personal use only'
  );
  const saved = await returnPlan(v, files);
  assert.equal((await v.get(saved.evidenceId)).meta.scope, 'user');
  await v.wikiApply(saved.plan);
  assert.equal((await v.get(wikiPageId(main))).meta.scope, 'user');
  await assert.rejects(scoped.wikiCorrect(target, 'No longer accessible'), invalid);
  llm.wiki = async <T>(op: string, input: object) => {
    const id = (input as { sources: { id: string }[] }).sources[0]!.id;
    return {
      pages: [
        note(id, 'Revised note', []),
        {
          ...note(restricted.evidenceId, 'Reviewed private checklist', [main]),
          evidenceIds: [restricted.evidenceId, id],
        },
      ],
    } as T;
  };
  const fixed = await v.wikiCorrect(target, 'Reconfirm use');
  assert.equal((await v.get(fixed.evidenceId)).meta.scope, 'user');
  const page = (await v.wikiPreview(fixed.plan)).pages.find((p) => p.key === target)!;
  assert.equal(page.before?.scope, 'project');
  assert.equal(page.after.scope, 'user');
  await v.wikiApply(fixed.plan);
  assert.equal((await v.get(wikiPageId(target))).meta.scope, 'user');
});

test('Unicode line separators in titles and same-directory links survive a round trip without changing code examples', async (t) => {
  const path = '[Guide](../pages/' + second + '#server)';
  const example = '\n\nInline `' + path + '`\n\n~~~md\n' + path + '\n~~~';
  const { v, changes, result } = await linked(t, true, '\u2028test\u2029end', '../pages/', example);
  assert.ok(result.files[first]!.includes(example));
  assert.ok(result.files[first]!.includes('[Guide](' + second + '#server)'));
  const edited = await returnPlan(v, changes);
  await v.wikiApply(edited.plan);
  const page = await v.get(wikiPageId(main));
  assert.ok(page.body.includes(example));
  assert.match(String(page.meta.title), /\u2028test\u2029end/);
  assert.ok(page.body.includes('[Guide](' + second + '#server)'));
});

test('meaningful indentation, hidden footers and over-budget canonical bodies fail before capture', async (t) => {
  const { v, head, changes, result, vaultHead } = await linked(t, false);
  const base = result.files[first]!;
  const supplied = (body: string) => ({
    action: 'return',
    files: { ...result.files, [first]: base.replace('The Atlas port is 4100.', body) },
  });
  await assert.rejects(v.wikiBundle(supplied('    The Atlas port is 4100.')), /indent/i);
  await assert.rejects(v.wikiBundle(supplied('    Updated first line')), /indent/i);
  assert.equal((await v.wikiBundle(supplied('\n\nUpdated first line'))).status, 'preview');
  await assert.rejects(v.wikiBundle(supplied('\n    Updated first line')), /indent/i);
  await assert.rejects(v.wikiBundle(supplied('~~~js\nconst n=5')), /close|code|navigation/i);
  await assert.rejects(v.wikiBundle(supplied('x'.repeat(100000))), { code: 'CONTENT_TOO_LARGE' });
  assert.equal((await v.wikiBundle(supplied('~~~js\nconst n=5\n~~~'))).status, 'preview');
  const good = await v.wikiBundle({ action: 'return', files: changes });
  if (good.status !== 'preview') throw Error();
  await assert.rejects(
    v.wikiBundle({
      action: 'return',
      files: { ...changes, [first]: changes[first]!.replace('The Atlas', '    The Atlas') },
      approval: good.approval,
    }),
    invalid
  );
  assert.equal(await vaultHead(), head);
});

test(
  'CLI cancellation removes owned partial files even when another interrupt arrives during cleanup',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { cli, root, env, v, head, vaultHead } = await linked(t);
    const output = join(root, 'interrupted export');
    const args = ['bundle', 'export', ...keys, '--directory', output];
    const { approval } = await cli(...args);
    const runner = `
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    import {dirname} from 'node:path';
    const open=fs.open,unlink=fs.unlink;
    const target=${JSON.stringify(output)};
    fs.open=async (file,...rest)=>{
      const handle=await open(file,...rest);
      if(dirname(file)===target){
        process.kill(process.pid,'SIGINT');
        await new Promise(r=>setTimeout(r,40));
      }
      return handle;
    };
    fs.unlink=async path=>{
      if(dirname(path)===target){
        process.kill(process.pid,'SIGINT');
        await new Promise(r=>setTimeout(r,40));
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    process.argv=[process.execPath,'cli.js',...${JSON.stringify([...args, '--approval', approval, '--root', v.root, '--json'])}];
    await import('./dist/cli.js');
  `;
    await assert.rejects(
      exec(process.execPath, ['--input-type=module', '-e', runner], { env }),
      (error: { code?: number; signal?: string; stderr?: string }) =>
        error.code === 130 && !error.signal && Boolean(error.stderr?.includes('OPERATION_CANCELLED'))
    );
    await assert.rejects(lstat(output), { code: 'ENOENT' });
    assert.equal(await vaultHead(), head);
    assert.equal((await cli(...args, '--approval', approval)).status, 'exported');
  }
);

test('a valid cycle keeps indirect long pages out of a correction prompt and in the review', async (t) => {
  const { vault: v, llm, capture } = await projectFixture(t);
  const id = String((await capture()).meta.id),
    a = 'source:' + id,
    b = 'concept:small',
    c = 'entity:long';
  const draft = (key: string, body: string, links: string[], ids = [id]) => ({
    title: 'Short title',
    summary: 'Short summary',
    key,
    body,
    links,
    status: 'active',
    conditions: [],
    uncertainty: [],
    evidenceIds: ids,
    pageType: key.startsWith('source:') ? 'source' : key.split(':')[0],
  });
  llm.wiki = async <T>() =>
    ({ pages: [draft(a, 'Original', [b]), draft(b, 'Small', [c]), draft(c, 'x'.repeat(51000), [a])] }) as T;
  await v.wikiIngest({ evidenceIds: [id], apply: true });
  llm.wiki = async <T>(op: string, input: object) => {
    assert.equal(op, 'compile');
    const { sources, pages } = input as { sources: { id: string }[]; pages: { key: string }[] };
    const h = sources[0]!.id;
    assert.deepEqual(
      pages.map((p) => p.key),
      [a, b]
    );
    return { pages: [draft(a, 'Reviewed', [b], [id, h]), draft('source:' + h, 'Correction source', [], [h])] } as T;
  };
  const { plan } = await v.wikiCorrect(a, 'Only revise the source summary.');
  assert.ok((await v.wikiPreview(plan)).affectedPageKeys.includes(c));
  await v.wikiApply(plan);
  assert.match((await v.get(wikiPageId(a))).body, /Reviewed/);
});

test('a cancellation arriving at durable capture includes the exact retained evidence and permits a clean retry', async (t) => {
  const { v, changes, vaultHead } = await linked(t);
  const preview = await v.wikiBundle({ action: 'return', files: changes });
  if (preview.status !== 'preview') throw Error();
  const args = { action: 'return', files: changes, approval: preview.approval };
  const controller = new AbortController();
  const commit = v.git.commit.bind(v.git);
  const hook = t.mock.method(v.git, 'commit', async (...args: Parameters<typeof commit>) => {
    const result = await commit(...args);
    controller.abort();
    return result;
  });
  let receipt: { evidenceId: string; commit: string } | undefined;
  await assert.rejects(
    withOperation(controller.signal, () => v.wikiBundle(args)),
    (error: any) => {
      assert.equal(error.code, 'OPERATION_CANCELLED');
      receipt = error.safeDetails?.completedBundle;
      assert.ok(receipt?.evidenceId);
      return true;
    }
  );
  hook.mock.restore();
  assert.equal(receipt!.commit, await vaultHead());
  assert.match((await v.get(receipt!.evidenceId)).body, /for development/);
  const retry = await v.wikiBundle(args);
  if (retry.status !== 'proposed') throw Error();
  assert.equal(retry.evidenceId, receipt!.evidenceId);
  assert.equal(await vaultHead(), receipt!.commit);
});

test(
  'Web rejects a small return whose full dependent review would not fit before saving any edits',
  { timeout: 90000 },
  async (t) => {
    const { vault: v, llm, capture, project, vaultHead } = await projectFixture(t);
    const id = String((await capture()).meta.id);
    const key = 'source:' + id;
    const common = {
      body: 'Brief source',
      title: 'Page',
      summary: 'Note',
      status: 'active',
      evidenceIds: [id],
      uncertainty: [],
      conditions: [],
      links: [],
    };
    const pages = [
      { ...common, pageType: 'source', key },
      ...Array.from({ length: 30 }, (_, i) => ({
        ...common,
        pageType: 'concept',
        key: 'concept:large-' + i,
        body: '文'.repeat(95000),
        links: [key],
      })),
    ];
    llm.wiki = async <T>() => ({ pages }) as T;
    await v.wikiIngest({ evidenceIds: [id], apply: true });
    const head = await vaultHead();
    const out = await v.wikiBundle({ action: 'export', keys: [key] });
    if (out.status !== 'preview') throw Error();
    const name = wikiPageId(key) + '.md',
      files = { ...out.previewFiles! };
    files[name] = files[name]!.replace('Brief source', 'Reviewed source');
    const server = await startWebServer(v.root, { project, masterKey });
    t.after(() => server.stop());
    const res = await fetch(server.url + '/api/bundle', {
      method: 'POST',
      headers: { Origin: server.url, Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'return', files }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'CONTENT_TOO_LARGE');
    assert.ok(!body.error.completedBundle);
    assert.equal(await vaultHead(), head);
    assert.equal((await v.wikiBundle({ action: 'return', files })).status, 'preview');
  }
);

test('portable reference links retain a path used as their label, in code and as a real destination', async (t) => {
  const path = '../pages/' + second;
  const ref = '[Guide][' + path + ']\n\n[' + path + ']: ';
  const sample = '\n\n`[' + path + ']: ' + path + '`\n\n';
  const { v, changes, result } = await linked(t, false, '', '', sample + ref + path + '#server');
  const expected = sample + ref + second + '#server';
  assert.ok(result.files[first]!.includes(expected));
  const edited = await returnPlan(v, changes);
  await v.wikiApply(edited.plan);
  assert.ok((await v.get(wikiPageId(main))).body.includes(expected));
});

for (const failure of ['head', 'hook', 'unknown'] as const) {
  test('bundle receipt follows the confirmed Git outcome on ' + failure + ' failure', async (t) => {
    const { v, changes, vaultHead } = await linked(t);
    const preview = await v.wikiBundle({ action: 'return', files: changes });
    if (preview.status !== 'preview') throw Error();
    const args = { action: 'return', files: changes, approval: preview.approval };
    const run = v.git.run.bind(v.git);
    let committed = false;
    v.git.run = async (command, options) => {
      if (committed && command[0] === 'rev-parse' && failure !== 'hook') throw new Error('Cannot read HEAD');
      const result = await run(command, options);
      if (command[0] === 'commit') {
        committed = true;
        if (failure !== 'head') throw new Error('Post-commit hook timed out');
      }
      return result;
    };
    let receipt: { evidenceId: string; commit: string | null } | undefined;
    await assert.rejects(v.wikiBundle(args), (error: any) => {
      receipt = error.safeDetails?.completedBundle;
      if (failure === 'unknown') {
        assert.equal(error.safeDetails?.commitOutcomeUnknown, true);
        assert.equal(receipt, undefined);
      } else {
        assert.equal(error.safeDetails?.commitCreated, true);
        assert.ok(receipt?.evidenceId);
      }
      return true;
    });
    v.git.run = run;
    const actual = await vaultHead();
    await v.recover();
    const retry = await v.wikiBundle(args);
    if (retry.status !== 'proposed') throw Error();
    if (failure !== 'unknown') {
      assert.equal(receipt!.commit, failure === 'head' ? null : actual);
      assert.equal(receipt!.evidenceId, retry.evidenceId);
    }
    assert.equal(await vaultHead(), actual);
  });
}

test('failed journal removal still reports the saved bundle before recovery', async (t) => {
  const { v, changes, vaultHead } = await linked(t);
  const preview = await v.wikiBundle({ action: 'return', files: changes });
  if (preview.status !== 'preview') throw Error();
  const args = { action: 'return', files: changes, approval: preview.approval };
  const commit = v.git.commit.bind(v.git);
  let file = '';
  const hook = t.mock.method(v.git, 'commit', async (...parts: Parameters<typeof commit>) => {
    const result = await commit(...parts);
    const dir = join(v.root, '.amem', 'transactions');
    file = join(dir, (await readdir(dir))[0]!);
    await rename(file, file + '.saved');
    await mkdir(file);
    return result;
  });
  let receipt: { evidenceId: string; commit: string } | undefined;
  await assert.rejects(v.wikiBundle(args), (error: any) => {
    receipt = error.safeDetails?.completedBundle;
    assert.ok(receipt?.evidenceId);
    return true;
  });
  hook.mock.restore();
  await rmdir(file);
  await rename(file + '.saved', file);
  assert.equal(receipt!.commit, await vaultHead());
  await v.recover();
  const retry = await v.wikiBundle(args);
  if (retry.status !== 'proposed') throw Error();
  assert.equal(receipt!.evidenceId, retry.evidenceId);
  assert.equal(receipt!.commit, await vaultHead());
});

test('escaped URL fragments work alongside labels and example text in an export', async (t) => {
  const example = '\n\n[Fragment](../pages/' + second + '&#35;server)';
  const { result } = await linked(t, false, '', '', example);
  assert.ok(result.files[first]!.includes(example.replace('../pages/', '')));
});

test('an unavailable starting HEAD and a failed commit cannot attach the previous commit to a return', async (t) => {
  const { v, changes, vaultHead, head } = await linked(t);
  const preview = await v.wikiBundle({ action: 'return', files: changes });
  if (preview.status !== 'preview') throw Error();
  const args = { action: 'return', files: changes, approval: preview.approval };
  const run = v.git.run.bind(v.git);
  let blocked = false;
  v.git.run = async (command, options) => {
    if (!blocked && command.join(' ') === 'rev-parse --verify HEAD' && options?.allowFailure) {
      blocked = true;
      return '';
    }
    if (command[0] === 'commit') throw Error('Commit refused before advancing the branch');
    return run(command, options);
  };
  await assert.rejects(v.wikiBundle(args), (error: any) => {
    assert.ok(blocked);
    assert.equal(error.safeDetails?.completedBundle, undefined);
    assert.equal(error.safeDetails?.commitCreated, undefined);
    assert.equal(error.safeDetails?.commitOutcomeUnknown, true);
    return true;
  });
  v.git.run = run;
  assert.equal(await vaultHead(), head);
  await v.recover();
  const recovered = await vaultHead();
  assert.notEqual(recovered, head);
  const retry = await v.wikiBundle(args);
  assert.equal(retry.status, 'proposed');
  assert.equal(await vaultHead(), recovered);
});
