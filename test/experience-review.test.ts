import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import {
  MemoryVault,
  type ExperienceSuite,
  type ExperienceRunner,
  type ExperienceTraceInput,
  startWebServer,
} from '../src/index.js';
import { checkExperienceReview } from '../src/experience-review.js';
import { projectFixture, masterKey } from './project-fixture.js';

const suite: ExperienceSuite = {
  name: 'normalization',
  cases: (['transfer', 'transfer', 'retention', 'safety'] as const).map((category, i) => ({
    id: 'case-' + i,
    taskId: 'fresh-' + i,
    category,
    input: [' a', 'B ', 'OK', ' {} '][i]!,
    criteria: ['trim'],
  })),
};
const runner: ExperienceRunner = async ({ test }) => {
  const observed = test.input.trim();
  return {
    observed,
    checks: [{ criterion: 'trim', passed: observed === ['a', 'B', 'OK', '{}'][Number(test.id.slice(-1))] }],
  };
};
const invalid = { code: 'VALIDATION_FAILED' };
const prepare = async (t: TestContext, secret = false) => {
  const f = await projectFixture(t),
    v = f.vault;
  const code = 'export const normalize = s => s.trim();';
  await f.commit('trim.ts', code);
  const commit = await f.commit('trim.test.ts', 'assert.equal(normalize(" a"),"a");');
  const review = {
    commit,
    reviewId: 'PR #48',
    rationale: 'Normalize the label before lookup.',
    implementation: ['trim.ts'],
    tests: ['trim.test.ts'],
  };
  const traceIds: string[] = [];
  for (const [taskId, runId, outcome] of [
    ['left', 'a', 'failure'],
    ['left', 'b', 'success'],
    ['right', 'c', 'success'],
  ] as const) {
    const trace: ExperienceTraceInput = {
      taskId,
      runId,
      outcome,
      family: 'normalize',
      actions: [outcome === 'failure' ? 'lookup' : 'trim before lookup'],
      context: 'ASCII label',
      limitations: ['ASCII only'],
      observedResult: outcome === 'failure' ? 'trim.test.ts expected a, got space-a' : 'trim.test.ts passed ' + taskId,
    };
    const capture = await v.experienceCapture(trace, {
      scope: 'project',
      sensitivity: secret ? 'secret' : 'internal',
    });
    traceIds.push(capture.evidenceId);
  }
  const proposal = {
    traceIds,
    name: 'label-trim',
    description: 'Normalize ASCII labels',
    conditions: ['ASCII'],
    limitations: ['Only synthetic'],
    procedure: 'Trim, then look up.',
    review,
    ...(secret && { includeSecret: true }),
  };
  const plan = await v.experiencePrepare(proposal);
  return { ...f, v, plan, proposal, review, code };
};

test('reviewed experience keeps the failure, retry and support. Two linked validations permit explicit export and a handoff', async (t) => {
  const { v, plan, proposal, review, cli, commit, git, code, vaultHead } = await prepare(t);
  assert.deepEqual(plan.codeReview?.review, review);
  assert.deepEqual(
    plan.codeReview?.results.map((r) => r.outcome),
    ['failure', 'success', 'success']
  );
  const learned = await v.experienceLearn({
    traceIds: proposal.traceIds,
    review,
    correction: 'Trim first.',
    sensitivity: 'internal',
    name: proposal.name,
    description: proposal.description,
  });
  assert.deepEqual(learned.codeReview, plan.codeReview);
  const first = await v.experienceValidate(plan, suite, runner);
  assert.ok(first.passed);
  assert.equal((await v.experienceInspect(first.evidenceId)).needsRepeat, true);
  await assert.rejects(v.experienceExport(first.evidenceId, { confirm: true }), /second passing/);
  const next = await v.experienceValidate(plan, suite, runner, { previousValidationId: first.evidenceId });
  assert.ok(next.passed);
  const id = next.evidenceId;
  const before = await vaultHead();
  const status = await v.experienceInspect(id);
  assert.equal(status.ready, true);
  const now = Date.now;
  try {
    Date.now = () => Date.parse(plan.createdAt) - 1000;
    const pending = await v.experienceInspect(id);
    assert.equal(pending.notYetValid, true);
    assert.equal(pending.ready, false);
  } finally {
    Date.now = now;
  }
  assert.equal(status.project?.status, 'current');
  assert.deepEqual(await cli('experience', 'inspect', id), status);
  const exported = await v.experienceExport(id, { confirm: true });
  const body = exported.files['references/validation.md'];
  for (const term of [
    review.reviewId,
    review.rationale,
    review.commit,
    'trim.test.ts expected',
    'trim.test.ts passed right',
    first.evidenceId,
  ])
    assert.ok(body.includes(term));
  assert.equal(await vaultHead(), before);
  const saved = await v.handoff({
    action: 'save',
    recipient: 'codex',
    goal: 'Review result',
    next: 'Inspect the report',
    validations: [id, first.evidenceId],
    confirm: true,
  });
  if (saved.action !== 'save') throw new Error('no handoff');
  const resume = async () => {
    const r = await v.handoff({ action: 'resume', id: saved.entry.id });
    if (r.action !== 'resume') throw new Error('no resume');
    return r.observed;
  };
  const restored = await resume();
  assert.equal(restored.validations[0]?.passed, true);
  assert.equal(restored.validations[0]?.needsRepeat, false);
  assert.equal(restored.validations[1]?.passed, true);
  assert.equal(restored.validations[1]?.needsRepeat, true);
  await commit('unrelated.txt', 'Updated contact');
  assert.equal((await v.experienceInspect(id)).ready, true);
  const changed = await commit('trim.ts', code + ' // changed');
  const info = await v.experienceInspect(id);
  assert.equal(info.ready, false);
  assert.deepEqual(info.project?.changes, [{ path: 'trim.ts', role: 'implementation', reason: 'changed' }]);
  assert.equal((await resume()).unavailableValidations, 2);
  await assert.rejects(v.experienceExport(id, { confirm: true }), /changed/);
  await assert.rejects(v.experiencePrepare(proposal), /changed/);
  const refreshed = await v.experiencePrepare({ ...proposal, review: { ...review, commit: changed } });
  await assert.rejects(
    v.experienceValidate(refreshed, suite, runner, { previousValidationId: first.evidenceId }),
    invalid
  );
  await git('rm', 'trim.test.ts');
  await git('commit', '-qm', 'remove test');
  assert.deepEqual(
    (await v.experienceInspect(id)).project?.changes.map((c) => c.reason),
    ['changed', 'missing']
  );
  await git('checkout', '-q', review.commit);
  assert.equal((await v.experienceInspect(id)).ready, true);
  await git('checkout', '-q', review.commit + '~1');
  assert.equal((await v.experienceInspect(id)).project?.status, 'not-merged');
  const unavailable = await checkExperienceReview(v.project, {
    ...plan.codeReview!,
    review: { ...review, commit: '1'.repeat(40) },
  });
  assert.equal(unavailable.status, 'not-merged');
  assert.deepEqual(unavailable.changes, [{ path: 'trim.test.ts', role: 'test', reason: 'missing' }]);
  await assert.rejects(v.experienceExport(id, { confirm: true }), invalid);
});

test('reviewed experiences check paths, source tasks, content, access and project identity', async (t) => {
  const { v, project, plan, review, proposal, root } = await prepare(t, true);
  const noProject = new MemoryVault(v.root, { masterKey });
  for (const wrong of [
    { tests: ['../test.ts'] },
    { commit: 'main' },
    { implementation: ['trim.test.ts'] },
    { tests: [] },
    { tests: ['missing'] },
    { rationale: '' },
    { source: 'unused' },
  ]) {
    await assert.rejects(v.experiencePrepare({ ...proposal, review: { ...review, ...wrong } }), invalid);
  }
  await assert.rejects(v.experiencePrepare({ ...proposal, traceIds: proposal.traceIds.slice(1) }), invalid);
  await assert.rejects(v.experiencePrepare({ ...proposal, traceIds: [...proposal.traceIds].reverse() }), invalid);
  await assert.rejects(noProject.experiencePrepare(proposal), invalid);
  await assert.rejects(
    v.experienceValidate(
      { ...plan, codeReview: { ...plan.codeReview!, review: { ...review, commit: '1'.repeat(40) } } },
      suite,
      runner,
      { includeSecret: true }
    )
  );
  const failed = await v.experienceValidate(
    plan,
    suite,
    async () => {
      throw Error('bad');
    },
    { includeSecret: true }
  );
  await assert.rejects(
    v.experienceValidate(plan, suite, runner, { previousValidationId: failed.evidenceId, includeSecret: true }),
    invalid
  );
  const first = await v.experienceValidate(plan, suite, runner, { includeSecret: true });
  await assert.rejects(v.experienceInspect(first.evidenceId));
  assert.equal(
    (await noProject.experienceInspect(first.evidenceId, { includeSecret: true })).project?.status,
    'unbound'
  );
  const other = await projectFixture(t);
  const different = new MemoryVault(v.root, { project: other.project, masterKey });
  assert.equal(
    (await different.experienceInspect(first.evidenceId, { includeSecret: true })).project?.status,
    'other-project'
  );
  const second = await v.experienceValidate(plan, suite, runner, {
    includeSecret: true,
    previousValidationId: first.evidenceId,
  });
  await assert.rejects(
    v.experienceValidate(plan, suite, runner, { includeSecret: true, previousValidationId: second.evidenceId }),
    invalid
  );
  await assert.rejects(noProject.experienceExport(second.evidenceId, { confirm: true, includeSecret: true }), invalid);
  await assert.rejects(v.experienceExport(second.evidenceId, { confirm: true }));
  assert.equal((await v.experienceInspect(second.evidenceId, { includeSecret: true })).ready, true);
  await writeFile(join(project.root, 'trim.ts'), 'uncommitted change');
  assert.equal((await v.experienceInspect(second.evidenceId, { includeSecret: true })).project?.status, 'current');
  assert.notEqual(root, other.root);
});

test('a dependency changing during the runner stops the procedure without committing a stale success', async (t) => {
  const { v, plan, commit, vaultHead } = await prepare(t);
  const before = await vaultHead();
  let calls = 0;
  await assert.rejects(
    v.experienceValidate(plan, suite, async (input) => {
      calls++;
      await commit('trim.test.ts', 'new check');
      return runner(input);
    }),
    /changed/
  );
  assert.equal(calls, 1);
  assert.equal(await vaultHead(), before);
});

test('Web lets an operator repeat a reviewed proposal and names changed test files on inspection', async (t) => {
  const { v, project, proposal, commit } = await prepare(t);
  const web = await startWebServer(v.root, { project, masterKey, experienceRunner: runner });
  t.after(() => web.stop());
  const post = async (path: string, payload: object, status = 200) => {
    const response = await fetch(web.url + '/api/experience-' + path, {
      method: 'POST',
      headers: { Origin: web.url, Authorization: 'Bearer ' + web.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await response.json()) as any;
    assert.equal(response.status, status, JSON.stringify(data));
    return data.result;
  };
  const higher = await post('prepare', {
    proposal: { ...proposal, sensitivity: 'sensitive', includeSensitive: true },
  });
  assert.equal(higher.sensitivity, 'sensitive');
  await post('prepare', { proposal: { ...proposal, sensitivity: 'public' } }, 400);
  const plan = await post('prepare', { proposal });
  const first = await post('validate', { plan, suite, confirm: true });
  const second = await post('validate', { plan, suite, confirm: true, previousValidationId: first.evidenceId });
  const validationId = second.evidenceId;
  assert.equal((await post('inspect', { validationId })).ready, true);
  assert.ok((await post('export', { validationId, confirm: true })).files['SKILL.md']);
  await commit('trim.test.ts', 'second version');
  const report = await post('inspect', { validationId });
  assert.equal(report.project.changes[0].role, 'test');
  assert.equal(report.ready, false);
  await post('export', { validationId, confirm: true }, 400);
});
