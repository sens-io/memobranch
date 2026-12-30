import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MemoryVault, localAdminPrincipal } from '../src/index.js';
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
        assert.match(result.text, /4100/);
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
        if (wiki) assert.match((await v.wikiQuery('Atlas')).answer, /4100/);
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
        assert.match((await v.recall('Atlas')).text, /4200/);
        await git('switch', '-q', 'second');
        assert.doesNotMatch((await v.recall('Atlas')).text, /4200/);
        assert.match((await v.recall('Atlas')).text, /4100/);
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
  assert.doesNotMatch((await v.recall('Atlas')).text, /4100/);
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
