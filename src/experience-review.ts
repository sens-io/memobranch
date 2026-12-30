import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import {
  gitCommit,
  openProject,
  projectGit,
  relativeFile,
  type GitProject,
  type ProjectSnapshot,
} from './git-project.js';
import type { ExperienceTraceInput } from './experience.js';

const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((s) => !/[\0-\x1f\x7f\uD800-\uDFFF]/u.test(s));
const note = z
  .string()
  .trim()
  .min(1)
  .max(8000)
  .refine((s) => !/[\0\uD800-\uDFFF]/u.test(s));
const files = z
  .array(relativeFile.refine((s) => !/[\uD800-\uDFFF]/u.test(s)))
  .min(1)
  .max(24);
export const experienceReviewSchema = z
  .object({
    reviewId: label,
    rationale: note,
    commit: gitCommit,
    implementation: files,
    tests: files,
  })
  .strict()
  .refine((r) => new Set([...r.implementation, ...r.tests]).size === r.implementation.length + r.tests.length);
export type ExperienceReview = z.infer<typeof experienceReviewSchema>;
const fingerprint = z.string().regex(/^(100644|100755):([a-f0-9]{40}|[a-f0-9]{64})$/);
export const reviewSnapshotSchema = z
  .object({
    review: experienceReviewSchema,
    projectId: z.string().regex(/^[a-f0-9]{64}$/),
    files: z
      .array(z.object({ role: z.enum(['implementation', 'test']), path: relativeFile, version: fingerprint }).strict())
      .min(2)
      .max(48),
    results: z
      .array(
        z
          .object({
            evidenceId: z.string().regex(/^ev-[a-f0-9]{12}$/),
            taskId: label,
            runId: label,
            outcome: z.enum(['failure', 'success']),
            observed: note,
          })
          .strict()
      )
      .min(3)
      .max(20),
  })
  .strict();
type Snapshot = z.infer<typeof reviewSnapshotSchema>;
function fail(message: string): never {
  throw new AgentMemoryError('VALIDATION_FAILED', message);
}

// One literal, committed tree read. A mode change or replacement by a directory
// or symlink also requires review. No checkout, filters, test commands or fetch.
async function versions(project: ProjectSnapshot, commit: string, names: string[]) {
  const entries = await projectGit(project.worktree, 'ls-tree', '-z', commit, '--', ...names);
  const found = new Map<string, string>();
  for (const entry of entries.split('\0')) {
    if (!entry) continue;
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)$/.exec(entry);
    if (match) found.set(match[3]!, match[1] + ':' + match[2]);
  }
  return found;
}
async function merged(project: ProjectSnapshot, commit: string) {
  if (commit === project.commit) return true;
  // rev-list A..B is empty precisely when B is reachable from A. This works for
  // normal merges, fast-forwards and a supplied squash-result commit.
  return (
    // An object can disappear after a rewrite. Still compare the recorded file
    // versions to HEAD so inspection can explain exactly what changed.
    (await projectGit(project.worktree, 'rev-parse', '--revs-only', '--no-flags', commit + '^{commit}')).trim() ===
      commit &&
    !(await projectGit(project.worktree, 'rev-list', '--max-count=1', project.commit + '..' + commit)).trim()
  );
}
export async function bindExperienceReview(
  input: GitProject | undefined,
  review: ExperienceReview,
  ids: string[],
  traces: ExperienceTraceInput[]
): Promise<Snapshot> {
  if (!input) fail('Bind the reviewed Git project before preparing this procedure');
  const [failure, retry, ...others] = traces;
  if (
    !failure ||
    !retry ||
    failure.outcome !== 'failure' ||
    retry.outcome !== 'success' ||
    retry.taskId !== failure.taskId ||
    retry.runId === failure.runId ||
    !others.length ||
    others.some((t) => t.outcome !== 'success') ||
    new Set([retry, ...others].map((t) => t.taskId)).size !== others.length + 1
  )
    fail('Select a failed test, its passing retry and at least one different successful task, in that order');
  const project = await openProject(input);
  if (!(await merged(project, review.commit))) fail('Review commit is not in the selected checkout history');
  const names = [...review.implementation, ...review.tests];
  const atReview = await versions(project, review.commit, names);
  const current = review.commit === project.commit ? atReview : await versions(project, project.commit, names);
  const files = names.map((path, i) => {
    const version = atReview.get(path);
    if (!version || version !== current.get(path))
      fail('A selected file is absent or changed since review. Review the current commit and prepare again.');
    return { role: i < review.implementation.length ? ('implementation' as const) : ('test' as const), path, version };
  });
  await project.validate();
  return {
    review,
    projectId: project.projectId,
    files,
    results: traces.map((t, i) => ({
      evidenceId: ids[i]!,
      taskId: t.taskId,
      runId: t.runId,
      outcome: t.outcome === 'failure' ? 'failure' : 'success',
      observed: t.observedResult,
    })),
  };
}
export async function checkExperienceReview(input: GitProject | undefined, snapshot: Snapshot) {
  const project = input && (await openProject(input));
  if (!project || project.projectId !== snapshot.projectId)
    return { status: project ? ('other-project' as const) : ('unbound' as const), changes: [] };
  const reachable = await merged(project, snapshot.review.commit);
  const actual = await versions(
    project,
    project.commit,
    snapshot.files.map((f) => f.path)
  );
  const changes = snapshot.files.flatMap(({ role, path, version }) =>
    actual.get(path) === version
      ? []
      : [{ role, path, reason: actual.has(path) ? ('changed' as const) : ('missing' as const) }]
  );
  await project.validate();
  return {
    status: !reachable ? ('not-merged' as const) : changes.length ? ('changed' as const) : ('current' as const),
    changes,
    commit: project.commit,
  };
}
export function reviewNotes(snapshot: Snapshot, previous: string) {
  return (
    '\n## Code review and test evidence\n\nThe operator supplied the rationale and observed test results. Git verified ancestry and file versions on the selected committed tree. Recheck before use if the named files change. Uncommitted changes were not compared.\n\nPrevious passing validation: ' +
    previous +
    '\n\n```json\n' +
    JSON.stringify({ review: snapshot.review, files: snapshot.files, results: snapshot.results }, null, 2) +
    '\n```\n'
  );
}
