import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MemoryVault, localAdminPrincipal } from '../src/index.js';
import { rewriteWikiLinks } from '../src/wiki-links.js';
import { wikiPageId } from '../src/wiki-schema.js';
import { startWebServer } from '../src/web.js';
import { projectFixture } from './project-fixture.js';

const invalid = { code: 'VALIDATION_FAILED' };
async function versions(t: TestContext, wiki = false) {
  const f = await projectFixture(t);
  const { vault: v, capture, git, commit, propose, fact } = f;
  const first = await capture(),
    from = String(first.meta.id);
  if (wiki) await v.wikiIngest({ evidenceIds: [from], apply: true });
  const id = wiki ? wikiPageId('source:' + from) : (await v.approve((await propose(4100)).id)).memoryId;
  const original = await v.get(id);
  await git('switch', '-qc', 'second');
  const head = await commit('guide.md', 'Atlas local development\n\n' + fact(4100));
  const unsynced = await v.projectStatus();
  assert.ok(unsynced.configured && !('alternate' in unsynced.checks[0]!));
  const second = await capture(),
    to = String(second.meta.id);
  const both = { action: 'both', id, from, to, revision: 1, commit: head, confirm: true };
  return { ...f, v, from, to, id, both, first, second, original };
}

for (const wiki of [false, true])
  test(
    'one ' + (wiki ? 'Wiki page' : 'ordinary fact') + ' can be approved for exactly two source versions',
    async (t) => {
      const { v, first, second, from, to, both, id, vaultHead, git, commit, fact, cli, root, original, propose } =
        await versions(t, wiki);
      const before = await vaultHead();
      const status = await v.projectStatus();
      assert.ok(status.configured);
      assert.equal(status.checks[0]!.status, 'changed');
      assert.deepEqual(status.checks[0]!.alternate, { from, to });
      assert.equal((await v.recall('Atlas')).text, '');
      assert.equal(await vaultHead(), before);
      const actionPath = join(root, 'review.json');
      await writeFile(actionPath, JSON.stringify(both));
      const accepted = await cli('project', 'review', '--file', actionPath);
      assert.equal(accepted.revision, 2);
      const page = await v.get(id);
      assert.ok(page.body.includes(first.path.split('/').pop()!.replace('.md', '')));
      assert.ok(page.body.includes(second.path.split('/').pop()!.replace('.md', '')));
      assert.equal(
        page.body.split(wiki ? '<!-- MEMOBRANCH_WIKI_LINKS -->' : '## Evidence')[0],
        original.body.split(wiki ? '<!-- MEMOBRANCH_WIKI_LINKS -->' : '## Evidence')[0]
      );
      assert.deepEqual(new Set(page.meta.evidence as string[]), new Set([first.path, second.path]));
      assert.deepEqual((await v.get(from)).body, first.body);
      assert.deepEqual((await v.get(to)).body, second.body);
      const atBoth = await vaultHead();
      for (const [branch, current, old] of [
        ['second', to, from],
        ['main', from, to],
      ] as const) {
        await git('switch', '-q', branch);
        const result = await v.recall('Atlas');
        assert.match(result.text, /\b4100\b/);
        const expected = current === from ? first.path : second.path;
        const prior = old === from ? first.path : second.path;
        const currentOnly = (text: string) => {
          const record = JSON.parse(text);
          assert.deepEqual(record.evidence, [expected]);
          assert.ok(!record.body.includes(prior.split('/').pop()!));
        };
        currentOnly(result.text);
        const short = JSON.parse((await v.recall('Atlas', { detail: 'overview' })).text);
        assert.deepEqual(short.sources, [expected.split('/').pop()]);
        currentOnly((await v.expand({ reference: short.reference })).text);
        assert.ok(!(await v.context('Atlas')).includes(prior.split('/').pop()!));
        if (wiki) {
          assert.deepEqual(result.wikiPages[0]!.evidence, [expected]);
          assert.deepEqual((await v.wikiQuery('Atlas')).citations[0]!.evidence, [expected]);
        }
        const report = result.project!.checks.find((c) => c.id === id)!;
        assert.equal(report.status, 'current');
        assert.equal(report.sources.find((s) => s.id === current)!.status, 'current');
        assert.equal(report.sources.find((s) => s.id === old)!.status, 'historical');
        const impact = await v.projectImpact({ action: 'list' });
        assert.ok(impact.action === 'list' && !impact.groups.length);
        const rows = (
          await v.projectCheck({
            suite: {
              name: 'Shared',
              actor: 'human',
              cases: [current, old].map((ev) => ({
                id: ev,
                query: 'Atlas',
                required: [{ text: '4100', citations: [ev] }],
              })),
            },
          })
        ).rows;
        assert.deepEqual(
          rows.map((r) => r.current),
          ['pass', 'citation']
        );
        if (wiki) assert.match((await v.wikiQuery('Atlas')).answer, /\b4100\b/);
        assert.equal(await vaultHead(), atBoth);
      }
      assert.equal((await new MemoryVault(v.root).recall('Atlas')).text, '');
      await git('switch', '-qc', 'third');
      const third = await commit('guide.md', fact(4200));
      assert.equal((await v.recall('Atlas')).text, '');
      const impact = await v.projectImpact({ action: 'list' });
      assert.ok(impact.action === 'list' && impact.groups.length === 1);
      assert.deepEqual(new Set(impact.groups[0]!.sources), new Set([from, to]));
      if (!wiki) {
        const next = await propose(4200);
        await v.reviewProject({ action: 'approve', candidate: next.id, commit: third, confirm: true });
        assert.match((await v.recall('Atlas')).text, /\b4200\b/);
        await git('switch', '-q', 'second');
        assert.doesNotMatch((await v.recall('Atlas')).text, /\b4200\b/);
        assert.match((await v.recall('Atlas')).text, /\b4100\b/);
      }
      assert.equal((await v.doctor()).healthy, true);
    }
  );

test('shared-version review checks stale commits, claims, paths, permissions, and an already approved conflicting fact', async (t) => {
  const { v, id, from, to, both, commit, vaultHead, tenant, project, sync, fact, initial, propose } =
    await versions(t);
  const reader = new MemoryVault(v.root, {
    project,
    principal: { ...localAdminPrincipal(), tenantId: tenant, permissions: ['read'] },
  });
  const read = await reader.projectStatus();
  assert.ok(read.configured && !('alternate' in read.checks[0]!));
  await assert.rejects(reader.reviewProject(both), { code: 'AUTHORIZATION_DENIED' });
  const other = await commit('another.md', 'Atlas local development\n\n' + fact(4100));
  const another = (await sync()).entries.find((e) => e.path === 'another.md')!.evidenceId;
  const payload = { ...both, commit: other };
  const before = await vaultHead();
  for (const action of [
    both,
    { ...payload, revision: 2 },
    { ...payload, from: to, to: from },
    { ...payload, commit: initial },
    { ...payload, from: another },
    { ...payload, to: another },
    { ...payload, confirm: false },
    { ...payload, to: from },
  ]) {
    await assert.rejects(v.reviewProject(action), invalid);
  }
  assert.equal(await vaultHead(), before);
  const candidate = await propose(4200);
  await v.reviewProject({ action: 'approve', candidate: candidate.id, commit: other, confirm: true });
  await assert.rejects(v.reviewProject({ ...payload, id, revision: 2 }), invalid);
  const status = await v.projectStatus();
  assert.ok(status.configured && !status.checks.find((c) => c.id === id)?.alternate);
  assert.doesNotMatch((await v.recall('Atlas')).text, /\b4100\b/);
});

test('Web rechecks both approvals concurrently and supports narrowing back to a single document', async (t) => {
  const { v, both, project, git, to, from, id, initial } = await versions(t);
  const web = await startWebServer(v.root, { project });
  t.after(() => web.stop());
  const call = async (name: string, payload: object = {}) =>
    fetch(web.url + '/api/' + name, {
      method: 'POST',
      headers: { Origin: web.url, Authorization: 'Bearer ' + web.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const response = (await (await call('project-status')).json()) as any;
  assert.deepEqual(response.result.checks[0].alternate, { from, to });
  assert.equal((await call('project-review', { ...both, confirm: false })).status, 400);
  assert.equal((await call('project-review', { ...both, paragraph: 1 })).status, 400);
  const attempts = await Promise.all([call('project-review', both), call('project-review', both)]);
  assert.deepEqual(attempts.map((a) => a.status).sort(), [200, 400]);
  const status = await v.projectStatus();
  assert.ok(status.configured && status.checks[0]?.either);
  const review = { action: 'review', id, revision: 2, commit: both.commit, sources: [{ id: to }], confirm: true };
  assert.equal((await call('project-review', review)).status, 200);
  await git('switch', '-q', 'main');
  assert.equal((await v.recall('Atlas')).text, '');
  await v.reviewProject({ ...both, commit: initial, revision: 3, from: to, to: from });
  const page = await v.get(id);
  assert.equal((page.meta.evidence as string[]).length, 2);
  assert.equal(page.body.match(new RegExp(from + '\\.md', 'g'))?.length, 2);
  await v.reviewProject({
    ...review,
    revision: 4,
    commit: initial,
    sources: [{ id: from }, { id: to }],
    historical: true,
  });
  assert.equal((await v.recall('Atlas')).text, '');
  await git('switch', '-q', 'second');
  assert.equal((await v.recall('Atlas')).text, '');
});

test('a filed answer derived from reviewed evidence starts on the active version alone', async (t) => {
  const { v, both, git, to, id, from } = await versions(t, true);
  await v.reviewProject(both);
  const input = await v.wikiQuery('Atlas port?');
  const { plan } = await v.wikiFile(input, { title: 'Local Atlas answer' });
  assert.deepEqual(plan.pages.find((p) => p.key === plan.query!.key)!.evidenceIds, [to]);
  const prepared = (await v.wikiPreview(plan)).pages.find((p) => p.key === plan.query!.key)!;
  assert.deepEqual(prepared.after.projectReview!.sources, [{ id: to }]);
  assert.ok(!prepared.after.projectReview!.either);
  await v.wikiApply(plan);
  const answerId = wikiPageId(plan.query!.key);
  assert.ok((await v.recall('Atlas')).wikiPages.some((p) => p.id === answerId));
  await git('switch', '-q', 'main');
  const result = await v.recall('Atlas');
  assert.deepEqual(
    result.wikiPages.map((p) => p.id),
    [id]
  );
  assert.equal(result.project?.checks.find((c) => c.id === id)?.sources.find((s) => s.id === from)?.match, 'file');
});

test('edited Wiki content does not keep the previous dual-version approval', async (t) => {
  const { v, both, git, to, id, from, llm, commit, sync } = await versions(t, true);
  await v.reviewProject(both);
  const original = llm.wiki;
  await commit('extra.md', 'Atlas note');
  const other = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  llm.wiki = async <T>(op: Parameters<typeof llm.wiki>[0], input: object) => {
    const answer = await original<any>(op, input);
    if (op === 'compile')
      answer.pages.push({
        ...answer.pages[0],
        key: 'source:' + from,
        body: 'Atlas for this checkout only.',
        evidenceIds: [from, to],
      });
    return answer as T;
  };
  const { plan } = await v.wikiIngest({ evidenceIds: [other] });
  assert.deepEqual(plan!.pages.find((p) => p.key === 'source:' + from)!.evidenceIds, [to]);
  const change = (await v.wikiPreview(plan)).pages.find((p) => p.key === 'source:' + from)!;
  assert.ok(!change.after.projectReview?.either);
  assert.deepEqual(new Set(change.after.projectReview?.sources.map((s) => s.id)), new Set([to, other]));
  await v.wikiApply(plan);
  assert.match((await v.get(id)).body, /for this checkout/);
  assert.match((await v.recall('Atlas')).text, /for this checkout/);
  await commit('guide.md', 'Project Atlas listens on port 4100.');
  assert.doesNotMatch((await v.recall('Atlas')).text, /for this checkout/);
  await git('switch', '-q', 'main');
  assert.equal((await v.recall('Atlas')).text, '');
});

test('narrowing a shared source keeps new answers usable and restricted to the selected version', async (t) => {
  const { v, both, git, to, id } = await versions(t, true);
  await v.reviewProject(both);
  await v.reviewProject({
    action: 'review',
    id,
    revision: 2,
    sources: [{ id: to }],
    commit: both.commit,
    confirm: true,
  });
  const result = await v.wikiQuery('Atlas port?');
  const { plan } = await v.wikiFile(result, { title: 'Local Atlas only', apply: true });
  const answerId = wikiPageId(plan.query!.key);
  assert.ok((await v.recall('Atlas')).wikiPages.some((p) => p.id === answerId));
  await git('switch', '-q', 'main');
  assert.equal((await v.recall('Atlas')).text, '');
});

test('an older version of another source remains required after a second file is approved', async (t) => {
  const { v, both, commit, sync } = await versions(t, true);
  await v.reviewProject(both);
  await commit('extra.md', 'Atlas requires a separate server');
  const other = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  const { plan } = await v.wikiIngest({ evidenceIds: [other] });
  await v.wikiApply(plan);
  const page = wikiPageId('source:' + other);
  assert.ok((await v.recall('Atlas')).wikiPages.some((p) => p.id === page));
  const current = await commit('extra.md', 'Atlas no longer requires another server');
  const next = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  const status = await v.projectStatus();
  assert.ok(status.configured && !status.checks.find((c) => c.id === page)?.alternate);
  await assert.rejects(
    v.reviewProject({ action: 'both', id: page, revision: 1, commit: current, from: other, to: next, confirm: true }),
    invalid
  );
  assert.ok(!(await v.recall('Atlas')).wikiPages.some((p) => p.id === page));
});

test('ordinary memory links, Wiki navigation and the model summary use current filenames only', async (t) => {
  const { v, both, llm, first, second } = await versions(t);
  await v.reviewProject(both);
  const original = llm.wiki;
  const observed: string[] = [];
  llm.wiki = async <T>(op: Parameters<typeof original>[0], data: object) => {
    const input = data as { catalog?: { summary: string }[]; pages?: { summary: string; body: string }[] };
    observed.push(
      ...(input.catalog ?? []).map((p) => p.summary),
      ...(input.pages ?? []).flatMap((p) => [p.body, p.summary])
    );
    const reply = await original<any>(op, data);
    if (op === 'query') reply.answer = 'Atlas on port 4100';
    return reply as T;
  };
  const recall = await v.recall('Atlas');
  const answer = await v.wikiQuery('Atlas');
  assert.deepEqual(answer.citations[0]!.evidence, [second.path]);
  assert.ok(observed.length >= 4);
  assert.ok(observed.every((text) => !text.includes(first.path.split('/').pop()!)));
  assert.deepEqual(recall.memories[0]!.links, [second.path]);
});

test('a current, explicitly reviewed version of a source summary can refresh a saved question', async (t) => {
  const { vault: v, git, commit, fact, capture } = await projectFixture(t);
  const from = String((await capture()).meta.id);
  await v.wikiIngest({ evidenceIds: [from], apply: true });
  const { plan } = await v.wikiFile(await v.wikiQuery('Which port?'), { title: 'Local Atlas port', apply: true });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await git('switch', '-qc', 'alternate');
  const sha = await commit('guide.md', 'Conditions\n\n' + fact(4100));
  const to = String((await capture()).meta.id);
  await v.reviewProject({
    action: 'both',
    id: wikiPageId('source:' + from),
    revision: 1,
    commit: sha,
    from,
    to,
    confirm: true,
  });
  const changes = await v.projectImpact({ action: 'list' });
  assert.ok(changes.action === 'list');
  const review = changes.watches[0]!;
  assert.ok(review.ready);
  const next = await v.projectImpact({ action: 'refresh', id: review.id, version: review.version, confirm: true });
  assert.ok(next.action === 'refresh');
  assert.deepEqual(next.answer.citations[0]!.evidence, [String((await v.get(to)).path)]);
  await v.wikiApply(next.plan);
  const done = await v.projectImpact({ action: 'list' });
  assert.ok(done.action === 'list' && !done.watches[0]!.changed);
});

test('a paragraph approval cannot create two answers for a previously reviewed version', async (t) => {
  const { v, git, commit, fact, both, propose, to, id } = await versions(t);
  await v.reviewProject(both);
  await git('switch', '-qc', 'third');
  const c = await commit('guide.md', 'Atlas local development\n\n' + fact(4200));
  await v.reviewProject({ action: 'approve', candidate: (await propose(4200)).id, commit: c, confirm: true });
  await git('switch', '-q', 'second');
  await assert.rejects(
    v.reviewProject({
      action: 'review',
      id,
      revision: 2,
      commit: both.commit,
      sources: [{ id: to, paragraph: 1 }],
      confirm: true,
    }),
    invalid
  );
  await git('switch', '-q', 'third');
  const result = await v.recall('Atlas');
  assert.match(result.text, /\b4200\b/);
  assert.doesNotMatch(result.text, /\b4100\b/);
});

test('validity changes end an either-version exception, while unchanged dates do not', async (t) => {
  const { v, git, both, id, from, initial } = await versions(t);
  const end = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  await v.setMemoryValidity(id, { validFrom: null, validUntil: end, expectedRevision: 1 });
  await v.reviewProject({ ...both, revision: 2 });
  await v.setMemoryValidity(id, { validFrom: null, validUntil: end, expectedRevision: 3 });
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
  await v.setMemoryValidity(id, { validFrom: null, validUntil: null, expectedRevision: 3 });
  assert.equal((await v.recall('Atlas')).text, '');
  await git('switch', '-q', 'main');
  assert.equal((await v.recall('Atlas')).text, '');
  await v.reviewProject({
    action: 'review',
    id,
    revision: 4,
    commit: initial,
    sources: [{ id: from }],
    confirm: true,
  });
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
});

test('a no longer effective conflicting fact cannot block a fresh approval or return unreviewed on reactivation', async (t) => {
  const { v, id, both, propose, git } = await versions(t);
  const saved = await v.reviewProject({
    action: 'approve',
    candidate: (await propose(4200)).id,
    commit: both.commit,
    confirm: true,
  });
  const bounds = {
    validFrom: null,
    validUntil: new Date(Date.now() - 1000).toISOString(),
    expectedRevision: saved.revision,
  };
  await v.setMemoryValidity(saved.id, bounds);
  const view = await v.projectStatus();
  assert.ok(view.configured && view.checks.find((p) => p.id === id)?.alternate);
  await v.reviewProject({ ...both, revision: 2 });
  await git('switch', '-q', 'main');
  await v.setMemoryValidity(saved.id, { validFrom: null, validUntil: null, expectedRevision: saved.revision + 1 });
  await git('switch', '-q', 'second');
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
  assert.doesNotMatch((await v.recall('Atlas')).text, /\b4200\b/);
});

test('editing a source using the active evidence does not require declaring the historical one', async (t) => {
  const { v, from, to, both, llm, git } = await versions(t, true);
  await v.reviewProject(both);
  const key = 'source:' + from,
    original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], arg: object) => {
    const response = await original<any>(op, arg);
    if (op === 'compile') {
      const src = response.pages[0];
      response.pages.push({ ...src, key, body: 'Atlas only on checkout two.', evidenceIds: [to, ...src.evidenceIds] });
    }
    return response as T;
  };
  const { plan } = await v.wikiCorrect(key, 'Confirm branch two only.');
  await v.wikiApply(plan);
  assert.match((await v.recall('Atlas')).text, /only on checkout two/);
  await git('switch', '-q', 'main');
  assert.doesNotMatch((await v.recall('Atlas')).text, /only on checkout two/);
});

test('recompiling the original immutable source after a second-version edit keeps both branch answers', async (t) => {
  const { v, both, id, from, to, llm, git, first } = await versions(t, true);
  await v.reviewProject(both);
  const key = 'source:' + from,
    original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], arg: object) => {
    const response = await original<any>(op, arg);
    if (op === 'compile') {
      const src = response.pages[0];
      response.pages.push({
        ...src,
        key,
        body: 'Atlas only on checkout two.',
        evidenceIds: [from, to, ...src.evidenceIds],
      });
    }
    return response as T;
  };
  await v.wikiApply((await v.wikiCorrect(key, 'Confirm branch two only.')).plan);
  llm.wiki = original;
  await git('switch', '-q', 'main');
  const current = await v.wikiIngest({ evidenceIds: [from] });
  assert.ok(current.plan);
  const proposed = await v.wikiPreview(current.plan);
  assert.equal(proposed.pages[0]!.operation, 'create');
  assert.deepEqual(proposed.pages[0]!.after.evidence, [first.path]);
  await v.wikiApply(current.plan);
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
  assert.doesNotMatch((await v.recall('Atlas')).text, /only on checkout two/);
  assert.equal((await v.wikiIngest({ evidenceIds: [from] })).duplicate, true);
  await git('switch', '-q', 'second');
  const b = await v.recall('Atlas');
  assert.ok(b.wikiPages.some((p) => p.id === id));
  assert.match(b.text, /only on checkout two/);
  assert.doesNotMatch(b.text, /\b4100\b/);
});

test('a third text cannot activate conflicting paragraph approvals by dropping a duplicate suffix', async (t) => {
  const { vault: v, fact, capture, commit, initial, propose } = await projectFixture(t);
  const from = String((await capture()).meta.id);
  const { memoryId } = await v.approve((await propose(4100)).id);
  await v.reviewProject({
    action: 'review',
    id: memoryId,
    revision: 1,
    commit: initial,
    sources: [{ id: from, paragraph: 1 }],
    confirm: true,
  });
  const prefix = fact(4100) + '\n\n' + fact(4200);
  const second = await commit('guide.md', prefix + '\n\n' + fact(4100));
  const to = String((await capture()).meta.id);
  const b = await v.reviewProject({
    action: 'approve',
    candidate: (await propose(4200)).id,
    commit: second,
    confirm: true,
  });
  await assert.rejects(
    v.reviewProject({
      action: 'review',
      id: b.id,
      revision: b.revision,
      commit: second,
      sources: [{ id: to, paragraph: 2 }],
      confirm: true,
    }),
    invalid
  );
  await commit('guide.md', prefix);
  const result = await v.recall('Atlas');
  assert.match(result.text, /\b4100\b/);
  assert.doesNotMatch(result.text, /\b4200\b/);
});

test('a version whose interval ended cannot block the next candidate for that file', async (t) => {
  const { v, both, propose } = await versions(t);
  const b = await v.reviewProject({
    action: 'approve',
    candidate: (await propose(4200)).id,
    commit: both.commit,
    confirm: true,
  });
  await v.setMemoryValidity(b.id, {
    validFrom: null,
    validUntil: new Date(Date.now() - 1000).toISOString(),
    expectedRevision: b.revision,
  });
  const candidate = (await propose(4300)).id;
  const status = await v.projectStatus();
  assert.ok(status.configured && status.candidates.includes(candidate));
  await v.reviewProject({ action: 'approve', candidate, commit: both.commit, confirm: true });
  await v.setMemoryValidity(b.id, { validFrom: null, validUntil: null, expectedRevision: b.revision + 1 });
  const result = await v.recall('Atlas');
  assert.match(result.text, /\b4300\b/);
  assert.doesNotMatch(result.text, /\b4100\b|\b4200\b/);
});

test('an expired first fact needs another review before it can be extended over its replacement', async (t) => {
  const { vault: v, propose, initial } = await projectFixture(t);
  const { memoryId } = await v.approve((await propose(4100)).id);
  await v.setMemoryValidity(memoryId, {
    validFrom: null,
    validUntil: new Date(Date.now() - 1000).toISOString(),
    expectedRevision: 1,
  });
  await v.reviewProject({ action: 'approve', candidate: (await propose(4300)).id, commit: initial, confirm: true });
  await v.setMemoryValidity(memoryId, { validFrom: null, validUntil: null, expectedRevision: 3 });
  const result = await v.recall('Atlas');
  assert.match(result.text, /\b4300\b/);
  assert.doesNotMatch(result.text, /\b4100\b/);
});

test('retiring a merged fact from the same file preserves both citations and admits a new version', async (t) => {
  const { v, propose, both, id, first, second } = await versions(t);
  const merged = await v.approve((await propose(4100)).id);
  assert.equal(merged.memoryId, id);
  await v.setMemoryValidity(id, {
    validFrom: null,
    validUntil: new Date(Date.now() - 1000).toISOString(),
    expectedRevision: 2,
  });
  const candidate = (await propose(4300)).id;
  const status = await v.projectStatus();
  assert.ok(status.configured && status.candidates.includes(candidate));
  await v.reviewProject({ action: 'approve', candidate, commit: both.commit, confirm: true });
  const old = await v.get(id);
  assert.deepEqual(new Set(old.meta.evidence as string[]), new Set([first.path, second.path]));
  await v.setMemoryValidity(id, { validFrom: null, validUntil: null, expectedRevision: 4 });
  const result = await v.recall('Atlas');
  assert.match(result.text, /\b4300\b/);
  assert.doesNotMatch(result.text, /\b4100\b/);
});

test('a historical primary summary cannot hide a current independent version', async (t) => {
  const { v, from, to, id, both, git, initial } = await versions(t, true);
  await v.reviewProject(both);
  await v.reviewProject({
    action: 'review',
    id,
    revision: 2,
    commit: both.commit,
    sources: [{ id: to }],
    confirm: true,
  });
  await git('switch', '-q', 'main');
  const { plan } = await v.wikiIngest({ evidenceIds: [from], apply: true });
  const key = plan!.pages[0]!.key;
  assert.ok(key.startsWith('source:' + from + ':version:'));
  await v.reviewProject({
    action: 'review',
    id,
    revision: 3,
    commit: initial,
    sources: [{ id: to }],
    historical: true,
    confirm: true,
  });
  const prepared = await v.wikiIngest({ evidenceIds: [from] });
  assert.equal(prepared.plan?.pages[0]?.key, key);
  await v.wikiApply(prepared.plan);
  assert.deepEqual(
    (await v.recall('Atlas')).wikiPages.map((p) => p.id),
    [wikiPageId(key)]
  );
});

test('same input supports separate versions across three different catalog snapshots', async (t) => {
  const { vault: v, sync, commit, git } = await projectFixture(t);
  const keys: string[] = [];
  for (const number of [1, 2, 3]) {
    await git('switch', '-qc', 'v' + number);
    await commit('extra.md', 'Dependent note ' + number);
    const entries = (await sync()).entries;
    const input = entries.find((e) => e.path === 'guide.md')!.evidenceId!;
    const extra = entries.find((e) => e.path === 'extra.md')!.evidenceId!;
    await v.wikiIngest({ evidenceIds: [extra], apply: true });
    const { plan } = await v.wikiIngest({ evidenceIds: [input], apply: true });
    const key = plan!.pages[0]!.key;
    assert.ok(!keys.includes(key));
    keys.push(key);
    assert.ok((await v.wikiIngest({ evidenceIds: [input] })).duplicate);
  }
  for (const [i, key] of keys.entries()) {
    await git('switch', '-q', 'v' + (i + 1));
    const matches = (await v.recall('Atlas')).wikiPages.filter((p) => keys.includes(p.key));
    assert.deepEqual(
      matches.map((p) => p.key),
      [key]
    );
  }
});

test('a narrowed source with only paragraph support cannot promise the archived whole-file citation', async (t) => {
  const { vault: v, capture, git, commit, fact } = await projectFixture(t);
  const from = String((await capture()).meta.id);
  await v.wikiIngest({ evidenceIds: [from], apply: true });
  await git('switch', '-qc', 'extended');
  const sha = await commit('guide.md', fact(4100) + '\n\nExtra notes.');
  const to = String((await capture()).meta.id);
  const id = wikiPageId('source:' + from);
  await v.reviewProject({ action: 'both', id, from, to, commit: sha, revision: 1, confirm: true });
  const { plan } = await v.wikiFile(await v.wikiQuery('Which Atlas port?'), { title: 'Which port', apply: true });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await v.reviewProject({
    action: 'review',
    id,
    commit: sha,
    revision: 2,
    sources: [{ id: to, paragraph: 1 }],
    confirm: true,
  });
  await git('switch', '-q', 'main');
  const pending = await v.projectImpact({ action: 'list' });
  assert.ok(pending.action === 'list' && pending.watches[0]!.changed);
  assert.equal(pending.watches[0]!.ready, false);
  const { id: group, version } = pending.groups[0]!;
  const prepared = await v.projectImpact({ action: 'prepare', id: group, version, confirm: true });
  assert.ok(prepared.action === 'prepare' && prepared.plan);
  assert.ok(prepared.plan.pages.some((p) => p.key === 'source:' + from && p.evidenceIds.includes(from)));
  const preview = await v.wikiPreview(prepared.plan);
  assert.deepEqual(preview.pages.find((p) => p.key === 'source:' + from)!.after.projectReview?.sources, [
    { id: from },
  ]);
  await v.wikiApply(prepared.plan);
  const ready = await v.projectImpact({ action: 'list' });
  assert.ok(ready.action === 'list' && ready.watches[0]!.ready);
  const w = ready.watches[0]!;
  const refreshed = await v.projectImpact({ action: 'refresh', id: w.id, version: w.version, confirm: true });
  assert.ok(
    refreshed.action === 'refresh' && refreshed.answer.citations[0]?.evidence.includes((await v.get(from)).path)
  );
  await v.wikiApply(refreshed.plan);
});

test('an archived alternative citation has a current replacement in the third version', async (t) => {
  const { v, id, to, both, capture, commit, fact } = await versions(t, true);
  await v.reviewProject(both);
  const { plan } = await v.wikiFile(await v.wikiQuery('Which Atlas port?'), {
    title: 'Answer for version B',
    apply: true,
  });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await v.reviewProject({
    action: 'review',
    id,
    revision: 2,
    commit: both.commit,
    sources: [{ id: to }],
    historical: true,
    confirm: true,
  });
  await commit('guide.md', fact(4300));
  const current = await capture();
  await v.wikiIngest({ evidenceIds: [String(current.meta.id)], apply: true });
  const pending = await v.projectImpact({ action: 'list' });
  assert.ok(pending.action === 'list');
  const w = pending.watches[0]!;
  assert.equal(w.ready, true);
  const answer = await v.projectImpact({ action: 'refresh', id: w.id, version: w.version, confirm: true });
  assert.ok(answer.action === 'refresh' && answer.answer.citations.some((c) => c.evidence.includes(current.path)));
  await v.wikiApply(answer.plan);
  const updated = await v.projectImpact({ action: 'list' });
  assert.ok(updated.action === 'list' && !updated.watches[0]!.changed);
});

test('model input and lint cannot use an inactive alternative to support a suggestion', async (t) => {
  const { v, both, llm, from, to } = await versions(t, true);
  await v.reviewProject(both);
  Object.defineProperty(llm, 'configured', { value: true });
  let suggested = from;
  let sent: unknown;
  llm.wiki = async <T>(_op: string, request: object) => {
    sent = (request as any).pages[0].projectReview;
    return {
      suggestions: [{ kind: 'gap', message: 'Clarify port', pageKeys: ['source:' + from], evidenceIds: [suggested] }],
    } as T;
  };
  assert.equal((await v.wikiLint({ semantic: true })).semantic, 'failed');
  assert.equal(sent, undefined);
  suggested = to;
  assert.equal((await v.wikiLint({ semantic: true })).semantic, 'available');
});

test('a repair cannot claim only a historical source while keeping current lineage', async (t) => {
  const { v, both, llm, from, to } = await versions(t, true);
  await v.reviewProject(both);
  Object.defineProperty(llm, 'configured', { value: true });
  const key = 'source:' + from;
  const old = (await v.get(from)).path;
  const current = (await v.get(to)).path;
  let body = 'Atlas 4100';
  let id = from;
  llm.wiki = async <T>() =>
    ({
      suggestions: [
        {
          kind: 'gap',
          message: 'Clarify port',
          pageKeys: [key],
          evidenceIds: [to],
          repairs: [
            {
              key,
              title: 'Atlas port',
              summary: 'Current version',
              body,
              pageType: 'source',
              evidenceIds: [id],
              links: [],
              status: 'active',
              conditions: [],
              uncertainty: [],
            },
          ],
        },
      ],
    }) as T;
  const failed = await v.wikiLint({ semantic: true });
  assert.equal(failed.semantic, 'failed');
  assert.equal(failed.plans.length, 0);
  id = to;
  body = 'Atlas 4100 [old](../../' + old + ')';
  const misleading = await v.wikiLint({ semantic: true });
  assert.equal(misleading.semantic, 'failed');
  assert.equal(misleading.plans.length, 0);
  body = 'Atlas 4100 [current](../../' + current + ') and `[example](../../' + old + ')`';
  const repaired = await v.wikiLint({ semantic: true });
  assert.equal(repaired.semantic, 'available');
  await v.wikiApply(repaired.plans[0]);
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
});

test('an initial paragraph approval can lead to a current full summary and refreshed answer', async (t) => {
  const { vault: v, initial, capture, commit, fact, llm } = await projectFixture(t);
  const first = await capture();
  const a = String(first.meta.id),
    id = wikiPageId('source:' + a);
  await v.wikiIngest({ evidenceIds: [a], apply: true });
  await v.reviewProject({
    action: 'review',
    id,
    revision: 1,
    commit: initial,
    sources: [{ id: a, paragraph: 1 }],
    confirm: true,
  });
  const { plan } = await v.wikiFile(await v.wikiQuery('Which Atlas port?'), {
    title: 'Answer from first text',
    apply: true,
  });
  await v.projectImpact({ action: 'watch', pageId: wikiPageId(plan.query!.key), revision: 1, confirm: true });
  await commit('guide.md', fact(4100) + '\n\nAtlas notes are current.');
  const second = await capture();
  const b = String(second.meta.id);
  const pending = await v.projectImpact({ action: 'list' });
  assert.ok(pending.action === 'list' && !pending.watches[0]!.ready);
  const group = pending.groups[0]!;
  const next = await v.projectImpact({ action: 'prepare', id: group.id, version: group.version, confirm: true });
  assert.ok(next.action === 'prepare' && next.plan);
  const preview = await v.wikiPreview(next.plan);
  const target = preview.pages.find((p) => p.key === 'source:' + b)!.after;
  assert.deepEqual(target.projectReview?.sources, [{ id: b }]);
  assert.deepEqual(new Set(target.evidence), new Set([first.path, second.path]));
  await v.wikiApply(next.plan);
  const latest = await v.recall('Atlas');
  assert.ok(latest.wikiPages.some((p) => p.id === wikiPageId('source:' + b)));
  assert.match(latest.text, /notes are current/);
  const ready = await v.projectImpact({ action: 'list' });
  assert.ok(ready.action === 'list' && ready.watches[0]!.ready);
  const original = llm.wiki;
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    if (op === 'navigate') return { keys: ['source:' + b] } as T;
    return original<T>(op, args);
  };
  const w = ready.watches[0]!;
  const update = await v.projectImpact({ action: 'refresh', id: w.id, version: w.version, confirm: true });
  assert.ok(update.action === 'refresh');
  assert.deepEqual(update.answer.citations[0]!.evidence, [second.path]);
  await v.wikiApply(update.plan);
  const done = await v.projectImpact({ action: 'list' });
  assert.ok(done.action === 'list' && !done.watches[0]!.changed);
});

test('reading a versioned source only retargets approved same-file Markdown destinations', async (t) => {
  const { vault: v, initial, capture, git, commit, fact, llm } = await projectFixture(t);
  const first = await capture();
  const from = String(first.meta.id),
    id = wikiPageId('source:' + from);
  const url = '../../' + first.path;
  const original = llm.wiki;
  const body =
    'Atlas 4100 [guide](' + url + '#port) and [again][ref].\n\n[ref]: <' + url + '>\n\n`[example](' + url + ')`';
  llm.wiki = async <T>(op: Parameters<typeof original>[0], args: object) => {
    const reply = await original<any>(op, args);
    if (op === 'compile') reply.pages[0].body = body;
    return reply;
  };
  await v.wikiIngest({ evidenceIds: [from], apply: true });
  await git('switch', '-qc', 'second');
  const revision = await commit('guide.md', fact(4100) + '\n\nOther details.');
  const second = await capture(),
    to = String(second.meta.id);
  await v.reviewProject({ action: 'both', id, from, to, revision: 1, commit: revision, confirm: true });
  const result = await v.recall('Atlas');
  const updated = body.replace(url, '../../' + second.path).replace('<' + url + '>', '<../../' + second.path + '>');
  assert.deepEqual(result.wikiPages[0]!.evidence, [second.path]);
  assert.ok(result.wikiPages[0]!.body.startsWith(updated));
  const answer = await v.wikiQuery('Atlas');
  assert.equal(answer.answer, updated);
  const check = await v.projectCheck({
    suite: {
      actor: 'human',
      name: 'Redirected link',
      cases: [
        { id: 'id', query: 'Atlas', required: [{ text: to }] },
        { id: 'guide', query: 'Atlas', required: [{ text: 'guide', citations: [to] }], forbidden: [to] },
      ],
    },
  });
  assert.deepEqual(
    check.rows.map((row) => row.current),
    ['missing', 'pass']
  );
  assert.deepEqual(answer.citations[0]!.evidence, [second.path]);
  assert.ok((await v.get(id)).body.startsWith(body));
  await git('switch', '-q', 'main');
  assert.equal((await v.wikiQuery('Atlas')).answer, body);
  assert.equal(((await v.projectStatus()) as any).commit, initial);
});

test('current evidence links keep Markdown labels, suffixes, quoted examples and unrelated targets', () => {
  const old = '../../evidence/a.md',
    current = '../../evidence/b.md';
  const records = new Map([
    ['evidence/a.md', 'evidence/b.md'],
    ['evidence/c.md', null],
  ]);
  const project = (text: string) => rewriteWikiLinks(text, 'wiki/pages/wp-page.md', (path) => records.get(path));
  const sample = [
    '[Port](' + old + '?ref=(user)#小节 "title")',
    '![Icon](<' + old + '#port(1)>)',
    '[Name][' + old + ']\n\n[' + old + ']:\n  <../../evidence/%61.md#port> "link title"',
    '> [Guide](../..&#47;evidence/a.md?x=2&amp;y=1)',
    'Quote `[see](' + old + ')` and literal ' + old,
    '~~~markdown\n[test](' + old + ')\n~~~',
    '[keep](../../evidence/keep.md) [foreign](https://example.org/evidence/a.md)',
    '[ambiguous](../../evidence/c.md)',
    '[unused]: ' + old,
    '[parentheses](../../(older)/../evidence/a.md#part)',
  ];
  const expected = [...sample];
  expected[0] = sample[0]!.replace(old, current);
  expected[1] = sample[1]!.replace(old, current);
  expected[2] = sample[2]!.replace('%61.md', 'b.md');
  expected[3] = sample[3]!.replace('../..&#47;evidence/a.md', current);
  expected[7] = '[ambiguous](#)';
  expected[9] = '[parentheses](' + current + '#part)';
  assert.equal(project(sample.join('\n\n')), expected.join('\n\n'));
  for (const leading of [
    'Atlas [dev]: ',
    'Atlas [dev]: prefix',
    '![dev]: ',
    '`[dev]:` ',
    'Atlas [dev]: **',
    '[tag]: [not a reference]: ',
  ]) {
    const body = leading + '[指南](' + old + '?i[0]=1#name)';
    assert.equal(project(body), body.replace(old, current));
  }
  for (const make of [
    (p: string) => '[@dev]: [Actual](' + p + ') [other](' + p + '#port)',
    (p: string) => '[Guide][ref]\n\n[ref]: <' + p + '> "中文标题"',
    (p: string) => '> [guide](\n>   <' + p + '#port>)',
    (p: string) => '([again](' + p + ')) or [' + old + '](' + p + ')',
    (p: string) => '`code`: ![diagram](' + p + ' "a [caption]: title")',
    (p: string) => '`[code](' + old + ')`, [a](' + p + ' "title")',
    (p: string) => 'Read [A](' + p + ') with the reference [B][tag]\n\n[tag]: <' + p + '>',
    (p: string) => '1. [样例](' + p + '#示范) and [b](<' + p + '?q=one(2)>)',
  ])
    assert.equal(project(make(old)), make(current));
  for (const suffix of ['&#35;port', '&#63;a=b', '&#x23;sec', '&quest;text', '&num;case', '\\#port', '\\?a=1']) {
    const body = '[example](' + old + suffix + ')';
    assert.equal(project(body), body.replace(old, current), suffix);
  }
});

test('a new summary cannot silently inherit an outdated whole source from a paragraph-only page', async (t) => {
  const { vault: v, initial, capture, commit, fact, sync } = await projectFixture(t);
  const a = String((await capture()).meta.id);
  await v.wikiIngest({ evidenceIds: [a], apply: true });
  await v.reviewProject({
    action: 'review',
    id: wikiPageId('source:' + a),
    revision: 1,
    commit: initial,
    sources: [{ id: a, paragraph: 1 }],
    confirm: true,
  });
  await commit('guide.md', fact(4100) + '\n\nThe new instructions.');
  await commit('extra.md', 'Atlas schedule.');
  const extra = (await sync()).entries.find((e) => e.path === 'extra.md')!.evidenceId!;
  const revision = await v.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(v.wikiIngest({ evidenceIds: [extra], apply: true }), invalid);
  assert.equal(await v.git.run(['rev-parse', 'HEAD']), revision);
  assert.match((await v.recall('Atlas')).text, /\b4100\b/);
});

test('a revised dependent answer only carries real current links into the repair plan', async (t) => {
  const { v, from, to, llm, git, first, second, both } = await versions(t, true);
  await git('switch', '-q', 'main');
  const original = llm.wiki;
  const key = 'source:' + from;
  const link = '[guide](../../' + first.path + ')';
  const sample = '`' + link + '`';
  llm.wiki = async <T>(op: Parameters<typeof original>[0], arg: object) => {
    const r = await original<any>(op, arg);
    if (op === 'query') r.answer = 'Atlas 4100 ' + link + ' and ' + sample;
    if (op === 'compile')
      r.pages.push({ ...r.pages[0], key, body: 'Atlas now on 4100', evidenceIds: [to, ...r.pages[0].evidenceIds] });
    return r as T;
  };
  const saved = await v.wikiFile(await v.wikiQuery('Atlas port?'), { title: 'Answer on Atlas', apply: true });
  const q = saved.plan.query!.key;
  const id = wikiPageId(q);
  await git('switch', '-q', 'second');
  await v.reviewProject(both);
  await v.reviewProject({ ...both, id });
  const before = await v.get(id);
  const { plan } = await v.wikiCorrect(key, 'Confirm Atlas port.');
  const after = plan.pages.find((p) => p.key === q)!;
  assert.ok(after.body.includes('[guide](../../' + second.path + ') and ' + sample));
  assert.deepEqual(after.evidenceIds, [to]);
  assert.deepEqual((await v.get(id)).body, before.body);
  await v.wikiPreview(plan);
  await v.wikiApply(plan);
  assert.ok((await v.get(id)).body.includes(after.body));
  assert.ok((await v.recall('Atlas')).wikiPages.some((p) => p.id === id));
});

test('system link targets cannot supply a required fact or create a forbidden port', async (t) => {
  const { vault: v, capture, llm } = await projectFixture(t);
  const time = t.mock.method(Date.prototype, 'toISOString', () => '2026-01-01T00:00:42.000Z');
  const first = await capture();
  time.mock.restore();
  const from = String(first.meta.id),
    url = '../../' + first.path;
  const original = llm.wiki;
  const body =
    'Atlas [dev]: [visible label](' +
    url +
    ') and ![image][note]\n\n[note]: <' +
    url +
    '>\n\n`[show](../../evidence/8080.md)`';
  llm.wiki = async <T>(op: Parameters<typeof original>[0], arg: object) => {
    const r = await original<any>(op, arg);
    if (op === 'compile') r.pages[0].body = body;
    return r as T;
  };
  const { plan } = await v.wikiIngest({ evidenceIds: [from] });
  const request = {
    suite: {
      actor: 'human',
      name: 'Reference destinations',
      cases: [
        {
          id: 'visible',
          query: 'Atlas',
          required: [{ text: 'visible label', citations: [from] }],
          forbidden: ['4200', from],
        },
        { id: 'timestamp', query: 'Atlas', required: [{ text: '4200' }] },
        { id: 'id', query: 'Atlas', required: [{ text: from }] },
        { id: 'code', query: 'Atlas', required: [{ text: '8080' }] },
        { id: 'image', query: 'Atlas', required: [{ text: 'image' }] },
      ],
    },
  };
  const expected = ['pass', 'missing', 'missing', 'pass', 'pass'];
  assert.deepEqual(
    (await v.projectCheck({ ...request, plan })).rows.map((r) => r.proposed),
    expected
  );
  await v.wikiApply(plan);
  assert.deepEqual(
    (await v.projectCheck(request)).rows.map((r) => r.current),
    expected
  );
});
