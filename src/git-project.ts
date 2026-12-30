import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { operationSignal, throwIfCancelled } from './operation.js';
import { sha256 } from './utils.js';
import { rewriteWikiLinks } from './wiki-links.js';
import type { EvidenceMeta, MarkdownDocument } from './types.js';

export interface GitProject {
  /** Trusted host paths only. root is the origin for stable evidence URIs. */
  root: string;
  worktree?: string;
  mode?: 'preview' | 'enforce';
}

export function projectFromEnv(env: NodeJS.ProcessEnv = process.env): { project?: GitProject } {
  const root = env.AMEM_PROJECT_ROOT, worktree = env.AMEM_PROJECT_WORKTREE, mode = env.AMEM_PROJECT_MODE;
  if (root === undefined && worktree === undefined && mode === undefined) return {};
  if (!root || !isAbsolute(root) || (worktree !== undefined && !isAbsolute(worktree)) ||
      (mode !== undefined && mode !== 'enforce' && mode !== 'preview')) {
    throw new AgentMemoryError('CONFIG_INVALID', 'Configure an absolute project root, optional linked worktree and preview or enforce mode');
  }
  return { project: { root, worktree: worktree ?? root, mode: mode ?? 'enforce' } };
}

export function projectError(): never {
  throw new AgentMemoryError('VALIDATION_FAILED', 'Project or committed source changed or is unavailable. Check the selected worktree and review again.');
}

export const gitCommit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const relativeFile = z.string().min(1).max(1000).refine(s => !/[\\\u0000-\u001f\u007f]/.test(s) &&
  s.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
export const projectReviewSchema = z.object({
  projectId: z.string().regex(/^[a-f0-9]{64}$/), commit: gitCommit, historical: z.boolean(), either: z.literal(true).optional(),
  sources: z.array(z.object({ id: z.string().regex(/^ev-[a-f0-9]{12,64}$/),
    paragraph: z.number().int().positive().optional() }).strict()).min(1).max(100)
}).strict();
export type ProjectReview = z.infer<typeof projectReviewSchema>;
export type SourceStatus = 'current' | 'changed' | 'missing' | 'unverified' | 'historical';
export interface ProjectDecision {
  id: string; revision: number; status: SourceStatus;
  sources: Array<{ id: string; status: SourceStatus; match?: 'file' | 'paragraph' }>;
}
export interface ProjectReport {
  commit: string | null; mode: 'enforce' | 'preview'; basis: 'committed-only'; checks: ProjectDecision[];
}
type Evidence = MarkdownDocument<EvidenceMeta>;
type Reference = { id: string; revision: number; evidence: string[]; projectReview?: ProjectReview | undefined };

export async function projectGit(root: string, ...args: string[]) {
  throwIfCancelled();
  try {
    const { stdout } = await promisify(execFile)('git', ['--no-replace-objects', '--literal-pathspecs',
      '-c', 'core.fsmonitor=false', ...args], {
      cwd: root, encoding: 'buffer', timeout: 15000, maxBuffer: 1_000_000, signal: operationSignal(),
      env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' }
    });
    return new TextDecoder('utf8', { fatal: true }).decode(stdout);
  } catch { throwIfCancelled(); return projectError(); }
}
const line = (s: string) => s.replace(/\r?\n$/, '');

async function repository(root: string) {
  const top = line(await projectGit(root, 'rev-parse', '--show-toplevel'));
  if (top !== root) projectError();
  return realpath(resolve(root, line(await projectGit(root, 'rev-parse', '--git-common-dir'))));
}

export async function openProject(input: GitProject) {
  if (!isAbsolute(input.root) || !isAbsolute(input.worktree ?? input.root) ||
      !['preview','enforce'].includes(input.mode ?? 'enforce')) projectError();
  const root = await realpath(input.root), worktree = await realpath(input.worktree ?? input.root);
  const common = await repository(root);
  if (worktree !== root && await repository(worktree) !== common) projectError();
  const head = async () => {
    const result = line(await projectGit(worktree, 'rev-parse', '--verify', 'HEAD^{commit}'));
    if (!gitCommit.safeParse(result).success) projectError();
    return result;
  };
  const commit = await head();
  const identity = async () => {
    const info = await stat(common, { bigint: true });
    return sha256(JSON.stringify(['local-git-v1', root, common, String(info.dev), String(info.ino), String(info.birthtimeNs)]));
  };
  const projectId = await identity();
  const prefix = 'git+' + pathToFileURL(root + sep).href;
  const tag = '?project=' + projectId;
  const path = (uri: string) => {
    if (!uri.startsWith(prefix)) return null;
    try {
      const name = relative(root, fileURLToPath(uri.slice(4))).split(sep).join('/');
      const original = 'git+' + pathToFileURL(join(root, name)).href;
      if ((original !== uri && original + tag !== uri) || !relativeFile.safeParse(name).success ||
          !/\.(md|markdown|txt)$/i.test(name) || name.split('/').some(part => part.startsWith('.') ||
            ['vendor','node_modules','build','dist','coverage'].includes(part))) return null;
      return name;
    } catch { return null; }
  };
  const blobs = new Map<string, string | null>();
  async function blob(name: string) {
    if (!relativeFile.safeParse(name).success) projectError();
    if (!blobs.has(name)) {
      if (blobs.size >= 200) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Too many project references');
      const entry = await projectGit(worktree, 'ls-tree', '-z', commit, '--', name);
      const found = /^(?:100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(entry);
      blobs.set(name, found && found[2] === name ? found[1]! : null);
    }
    return blobs.get(name)!;
  }
  const texts = new Map<string, string>();
  let total = 0;
  async function text(uri: string) {
    const name = path(uri);
    if (!name) return undefined;
    const id = await blob(name);
    if (!id) return null;
    if (!texts.has(id)) {
      const value = await projectGit(worktree, 'cat-file', 'blob', id);
      total += Buffer.byteLength(value);
      if (total > 5_000_000 || value.includes('\0')) projectError();
      texts.set(id, value.trim());
    }
    return texts.get(id)!;
  }
  async function validate() {
    throwIfCancelled();
    if (commit !== await head() || projectId !== await identity() || common !== await repository(worktree) ||
        (worktree !== root && common !== await repository(root))) projectError();
  }
  return { projectId, root, worktree, commit, prefix, tag, path, blob, text, validate };
}
export type ProjectSnapshot = Awaited<ReturnType<typeof openProject>>;

export function sourceBody(source: Evidence) { return source.body.slice(('# Evidence ' + source.meta.id + '\n\n').length); }

// A reviewer selects a complete paragraph. Include all preceding text (headings,
// units and caveats). An ambiguous duplicate is never considered a stable anchor.
function paragraph(text: string, n: number) {
  const blocks = text.split(/\r?\n[ \t]*\r?\n+/);
  const block = blocks[n - 1];
  return block && blocks.indexOf(block) === blocks.lastIndexOf(block) ? blocks.slice(0, n).join('\n\n') : undefined;
}

/** Paragraph reviews compare complete prefixes. Two prefixes of the
 * same file can both be true only if the shorter one also matches the
 * longer version. Compare both directions before accepting a new scope. */
export function overlappingReferences(a: Reference, b: Reference, evidence: Map<string, Evidence>, project: ProjectSnapshot) {
  const selections = (record: Reference) => {
    const review = record.projectReview;
    if (review?.historical) return [];
    return record.evidence.flatMap(path => {
      const item = evidence.get(path);
      const uri = item?.meta.sourceUri;
      if (!item || !uri?.startsWith('git+file:')) return [];
      const name = project.path(uri);
      const choice = review?.sources.find(s => s.id === item.meta.id);
      if (!name || (review && !choice)) return [];
      return [{ name, text: sourceBody(item), n: choice?.paragraph }];
    });
  };
  const left = selections(a), right = selections(b);
  const same = (x: typeof left[number], y: typeof left[number]) => {
    if (!x.n) return x.text === y.text;
    const anchor = paragraph(x.text, x.n);
    // Only compare the constraints each review imposes. The later text
    // of a paragraph-scoped version can change, e.g. a duplicate can go away.
    const target = y.n ? paragraph(y.text, y.n) : y.text;
    return !!anchor && !!target && anchor === paragraph(target, x.n);
  };
  return left.some(x => right.some(y => x.name === y.name && (same(x, y) || same(y, x))));
}

export async function checkReferences(record: Reference, evidence: Map<string, Evidence>, project: ProjectSnapshot | undefined): Promise<ProjectDecision | undefined> {
  const review = record.projectReview;
  const refs = record.evidence.map(p => evidence.get(p));
  const git = refs.filter((s): s is Evidence => !!s?.meta.sourceUri?.startsWith('git+file:'));
  if (!review && (!git.length || !project) && !refs.includes(undefined)) return undefined;
  const result: ProjectDecision = { id: record.id, revision: record.revision, status: 'current', sources: [] };
  if (!project || refs.includes(undefined)) return { ...result, status: 'unverified' };
  const unknown = { ...result, status: 'unverified' as const, sources: git.map(s => ({ id: s.meta.id, status: 'unverified' as const })) };
  if (review && review.projectId !== project.projectId) return unknown;

  const selected = new Map(review?.sources.map(s => [s.id, s]));
  if (review && (!selected.size || selected.size !== review.sources.length || [...selected.keys()].some(id => !git.some(s => s.meta.id === id)) ||
      git.some(s => !git.some(active => selected.has(active.meta.id) && active.meta.sourceUri === s.meta.sourceUri)))) {
    return unknown;
  }
  if (review?.either) {
    const pair = git.filter(source => selected.has(source.meta.id));
    const uri = pair[0]?.meta.sourceUri;
    if (review.historical || pair.length !== 2 || selected.size !== 2 || review.sources.some(s => s.paragraph) ||
        !uri?.endsWith(project.tag) || pair.some(s => s.meta.sourceUri !== uri ||
          s.meta.scope !== pair[0]!.meta.scope || s.meta.sensitivity !== pair[0]!.meta.sensitivity) ||
        sourceBody(pair[0]!) === sourceBody(pair[1]!)) return unknown;
  }
  if (review?.historical) return { ...result, status: 'historical', sources: git.map(s => ({ id: s.meta.id, status: 'historical' as const })) };
  for (const source of git) {
    const id = source.meta.id;
    if (review && !selected.has(id)) { result.sources.push({ id, status: 'historical' }); continue; }
    const current = await project.text(source.meta.sourceUri!);
    const original = sourceBody(source);
    const n = selected.get(id)?.paragraph;
    const anchor = n && paragraph(original, n);
    const match = n && !anchor ? undefined : current === original ? 'file'
      : n && anchor && current && anchor === paragraph(current, n) ? 'paragraph' : undefined;
    const status = current === undefined ? 'unverified' : current === null ? 'missing' : match ? 'current' : 'changed';
    result.sources.push({ id, status, ...(match ? { match } : {}) });
    if (status !== 'current') result.status = status;
  }
  // A second reviewed version is a choice of whole texts for the same
  // file, never an alternative to an unrelated source or a dependency.
  if (review?.either && result.sources.some(s => s.match === 'file')) {
    result.status = 'current';
    for (const source of result.sources) if (source.status === 'changed') source.status = 'historical';
  }
  return result;
}

export type ProjectHistory = Map<string, Map<string, string | null>>;
export type ProjectPage = MarkdownDocument<import('./types.js').MemoryMeta | import('./wiki-types.js').WikiPageMeta>;

export async function projectChecks(input: GitProject | undefined, pages: ProjectPage[], evidence: Map<string, Evidence>,
    project?: ProjectSnapshot) {
  const selected = project ?? (input && await openProject(input));
  const checks: ProjectDecision[] = [];
  const dependents = new Map<string, ProjectPage[]>();
  const queue: string[] = [];
  const key = (page: ProjectPage) => page.meta.type === 'memory' ? 'legacy:' + page.meta.id : page.meta.key;
  for (const page of pages) if (page.meta.type === 'wiki-page') {
    for (const parent of new Set([...page.meta.links, ...Object.keys(page.meta.dependencies)])) {
      const group = dependents.get(parent) ?? [];
      group.push(page);
      dependents.set(parent, group);
    }
  }
  const blocked = new Set<string>();
  for (const page of pages) {
    throwIfCancelled();
    if (!selected && !page.meta.projectReview) continue;
    const result = await checkReferences(page.meta, evidence, selected);
    if (!result) continue;
    checks.push(result);
    if (result.status !== 'current' && (input?.mode !== 'preview' || page.meta.projectReview)) {
      blocked.add(page.meta.id);
      queue.push(key(page));
    }
  }
  // A dependent cannot reinstate a withdrawn supporting fact, even in cycles.
  const decisions = new Map(checks.map(c => [c.id, c]));
  for (const parent of queue) for (const page of dependents.get(parent) ?? []) {
    const { id, revision } = page.meta;
    if (blocked.has(id)) continue;
    blocked.add(id);
    queue.push(key(page));
    const result = decisions.get(id);
    if (!result) checks.push({ id, revision, status: 'unverified', sources: [] });
    else if (result.status === 'current') result.status = 'unverified';
  }
  const report: ProjectReport = { commit: selected?.commit ?? null, mode: input?.mode ?? 'enforce', basis: 'committed-only', checks };
  const history: ProjectHistory = new Map();
  const byId = new Map([...evidence.values()].map(e => [e.meta.id, e]));
  for (const decision of checks) if (decision.status === 'current') {
    const redirects = new Map<string, string | null>();
    for (const s of decision.sources) if (s.status === 'historical') {
      const prior = byId.get(s.id);
      if (!prior) continue;
      const current = decision.sources.flatMap(entry => {
        if (entry.status !== 'current') return [];
        const next = byId.get(entry.id);
        return next && next.meta.sourceUri === prior.meta.sourceUri && next.meta.scope === prior.meta.scope &&
          next.meta.sensitivity === prior.meta.sensitivity ? [next.path] : [];
      });
      redirects.set(prior.path, current.length === 1 ? current[0]! : null);
    }
    if (redirects.size) history.set(decision.id, redirects);
  }
  return { blocked, report, project: selected, history };
}

/** Canonical documents retain their full lineage. Project-bound readers
 * show current citations, without rewriting an author's text or examples. */
export function readingSources(doc: ProjectPage, history?: ProjectHistory) {
  const archived = history?.get(doc.meta.id);
  if (!archived) return { body: doc.body, evidence: [...doc.meta.evidence] };
  const evidence = doc.meta.evidence.filter(path => !archived.has(path));
  const ordinary = doc.meta.type === 'memory' || doc.meta.key.startsWith('legacy:');
  const marker = ordinary ? '\n\n## Evidence\n\n' : '\n\n<!-- MEMOBRANCH_WIKI_LINKS -->\n\n## Source evidence\n\n';
  const at = doc.body.lastIndexOf(marker);
  const text = rewriteWikiLinks(at < 0 ? doc.body : doc.body.slice(0, at), doc.path, path => archived.get(path));
  if (at < 0) return { body: text, evidence };
  const lines = new Set([...archived.keys()].map(path => '- [' + posix.basename(path, ordinary ? '' : '.md') + '](' +
    posix.relative(posix.dirname(doc.path), path) + ')'));
  const body = text + doc.body.slice(at).split('\n').filter(line => !lines.has(line)).join('\n');
  return { body, evidence };
}

/** Recall records are encoded as one JSON object each, separated by blank lines. */
export function fitReferenceText(text: string, maximum: number, intro: string, warning: string) {
  const prefix = intro + warning;
  if (prefix.length > maximum) return '';
  let body = '';
  for (const record of text.split('\n\n')) {
    const next = body ? body + '\n\n' + record : record;
    if (next.length + prefix.length <= maximum) body = next;
  }
  return body || warning ? prefix + body : '';
}

export function projectNotice(report?: ProjectReport) {
  const statuses = [...new Set(report?.checks.filter(c => c.status !== 'current').map(c => c.status))];
  if (!statuses.length) return '';
  return 'Project references ' + statuses.join(', ') + '. Verify against the current checkout.';
}

export const projectAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('both'), id: z.string().min(1).max(100), revision: z.number().int().positive(),
    commit: gitCommit, from: z.string().regex(/^ev-[a-f0-9]{12}$/), to: z.string().regex(/^ev-[a-f0-9]{12}$/), confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('approve'), candidate: z.string().min(1).max(100), commit: gitCommit, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('review'), id: z.string().min(1).max(100), revision: z.number().int().positive(),
    commit: gitCommit, sources: projectReviewSchema.shape.sources, historical: z.boolean().default(false), confirm: z.literal(true) }).strict()
]);
