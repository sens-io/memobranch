import { maintenanceSupport } from './maintenance-support.js';
import type { WikiQueryResult } from './wiki-types.js';
import { externalSeries, newestSourceFirst } from './source-timeline.js';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { openProject, projectChecks, sourceBody, type ProjectPage } from './git-project.js';
import { authorize } from './policy.js';
import { throwIfCancelled } from './operation.js';
import { reviewDiff } from './review-diff.js';
import { WikiJobStore, wikiJobIdSchema } from './wiki-job-store.js';
import { stableWikiJson } from './wiki-proof.js';
import { nowIso, sha256 } from './utils.js';
import type { EvidenceMeta, MarkdownDocument } from './types.js';
import { sourcePageEvidence, wikiPageId } from './wiki-schema.js';
import type { WikiEngine } from './wiki.js';
import type { MemoryVault } from './vault.js';

type Evidence = MarkdownDocument<EvidenceMeta>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^wp-[a-f0-9]{24}$/);
const revision = z.number().int().positive();
const entry = { id: digest, version: digest };
const confirmed = { confirm: z.literal(true) };
export const impactAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('diff'), ...entry, source: z.string().regex(/^ev-[a-f0-9]{12,64}$/) }).strict(),
  z.object({ action: z.literal('defer'), ...entry, hours: z.number().int().min(1).max(720), ...confirmed }).strict(),
  z.object({ action: z.literal('dismiss'), ...entry, ...confirmed }).strict(),
  z.object({ action: z.literal('retry'), ...entry, ...confirmed }).strict(),
  z.object({ action: z.literal('enqueue'), ...entry, ...confirmed }).strict(),
  z.object({ action: z.literal('prepare'), ...entry, ...confirmed }).strict(),
  z.object({ action: z.literal('watch'), pageId: id, revision, ...confirmed }).strict(),
  z.object({ action: z.literal('pause'), ...entry, paused: z.boolean(), ...confirmed }).strict(),
  z.object({ action: z.literal('remove'), ...entry, ...confirmed }).strict(),
  z.object({ action: z.literal('refresh'), ...entry, ...confirmed }).strict(),
]);
export type ImpactAction = z.input<typeof impactAction>;

const watchSchema = z
  .object({
    id: digest,
    pageId: id,
    paused: z.boolean(),
    since: z.string().datetime(),
    // Earlier local previews used a different page for each proposed answer.
    pending: z
      .array(z.object({ pageId: id, origin: digest }).strict())
      .max(12)
      .optional(),
  })
  .strict();
type Watch = z.infer<typeof watchSchema>;
// Each approved answer has one immutable successor slot for this subscription.
// Competing drafts use the same target. Only the first approved plan can create
// it, and the next refresh starts from that page, never the pre-review draft.
const answerKey = (watchId: string, parent: string) => 'query:watch:' + hash([watchId, parent]).slice(0, 32);
const state = z
  .object({
    id: wikiJobIdSchema,
    binding: digest,
    createdAt: z.string().datetime(),
    watches: z.array(watchSchema).max(100),
    decisions: z.array(z.object({ ...entry, until: z.string().datetime().nullable() }).strict()).max(500),
  })
  .strict();
type State = z.infer<typeof state>;
const hash = (value: unknown) => sha256(stableWikiJson(value));
function stale(): never {
  throw new AgentMemoryError('VALIDATION_FAILED', 'Review the current project changes and retry');
}
const ref = (p: ProjectPage) => ({
  id: p.meta.id,
  revision: p.meta.revision,
  title: p.meta.type === 'memory' ? p.meta.key : p.meta.title,
  type: p.meta.type === 'memory' ? 'memory' : p.meta.pageType,
  status: p.meta.status,
});
type Ref = ReturnType<typeof ref>;
interface Group {
  id: string;
  path: string;
  kind: 'changed' | 'missing' | 'unimported';
  latest: Evidence | null;
  old: Map<string, Evidence>;
  pages: Map<string, Ref>;
  questions: Set<string>;
  identity: string | null;
}

function questionOf(page: ProjectPage) {
  if (page.meta.type !== 'wiki-page' || !['query', 'comparison'].includes(page.meta.pageType) || !page.meta.originHash)
    return;
  const question = /^# [^\n]+\n\n## Question\n\n(`{3,})\n/.exec(page.body);
  if (!question) return;
  const end = page.body.indexOf('\n' + question[1] + '\n\n## Generated analysis\n\n', question[0].length);
  if (end <= question[0].length) return;
  const citations = page.body.split('\n\n## Cited revisions\n\n').at(-1)!.split('\n\n## Uncertainty\n\n')[0]!;
  const cited = [...citations.matchAll(/^- ((?:wp|mem)-[a-f0-9]{12,24}) revision (\d+)$/gm)].map((m) => ({
    id: m[1]!,
    revision: Number(m[2]),
  }));
  if (!cited.length) return;
  return {
    question: page.body.slice(question[0].length, end),
    cited,
    title: page.meta.title,
    pageType: page.meta.pageType as 'query' | 'comparison',
  };
}

/** Groups are derived on demand. Only the owner's preferences and question
 * references persist. No polling process, Git checkout or unattended approval. */
export async function projectImpact(
  vault: MemoryVault,
  engine: WikiEngine,
  jobs: import('./wiki-jobs.js').WikiJobs,
  input: unknown,
  load: () => Promise<{ pages: ProjectPage[]; evidence: Evidence[] }>
) {
  const parsed = impactAction.safeParse(input);
  if (!parsed.success) stale();
  const a = parsed.data;
  const identity = stableWikiJson(vault.principal);
  let compilation: Awaited<ReturnType<WikiEngine['ingest']>> | undefined;
  let answer: WikiQueryResult | undefined;
  let started: string | undefined;
  const scan = () =>
    vault.withReadSnapshot(async () => {
      const config = await vault.config();
      const check = () => {
        throwIfCancelled();
        if (identity !== stableWikiJson(vault.principal)) stale();
        authorize(vault.principal, 'read', { tenantId: config.tenantId });
        if (a.action !== 'list' && a.action !== 'diff')
          authorize(vault.principal, 'write', { tenantId: config.tenantId });
      };
      check();
      if (!vault.project)
        throw new AgentMemoryError('CONFIG_INVALID', 'Select a Git project to use the maintenance inbox');
      const project = await openProject(vault.project);
      const { pages, evidence } = await load();
      const byPath = new Map(evidence.map((e) => [e.path, e]));
      const byId = new Map(pages.map((p) => [p.meta.id, p]));
      const checked = await projectChecks({ ...vault.project, mode: 'enforce' }, pages, byPath, project);
      const { report, blocked } = checked;
      const decisions = new Map(report.checks.map((c) => [c.id, c]));
      const { scopes, maxSensitivity, id: actor } = vault.principal;
      const binding = hash([
        config.vaultId,
        config.tenantId,
        project.projectId,
        actor,
        [...scopes].sort(),
        maxSensitivity,
      ]);
      const snapshot = hash([binding, project.commit, config]);
      if (started && started !== snapshot) stale();
      started = snapshot;
      const store = new WikiJobStore(vault.root, vault.encryption, 'project-inbox');
      const key = 'wj-' + binding.slice(0, 32);
      const preferences = vault.encryption.available;
      if (!preferences && !['list', 'diff', 'prepare'].includes(a.action))
        throw new AgentMemoryError('ENCRYPTION_KEY_UNAVAILABLE', 'Set AMEM_MASTER_KEY to store review choices');
      const dir = join(vault.root, '.amem', 'erasures');
      const stat = await lstat(dir).catch((e) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (stat && (!stat.isDirectory() || (await readdir(dir)).some((name) => name.endsWith('.json')))) stale();
      const keys = preferences ? await store.ids() : [];
      let prefs: State = { id: key, binding, createdAt: nowIso(), watches: [], decisions: [] };
      const interrupted = keys.includes(key) && !(await vault.encryption.hasKey(key));
      if (keys.includes(key) && !interrupted) {
        const loaded = state.safeParse(await store.read(key));
        if (!loaded.success || loaded.data.id !== key || loaded.data.binding !== binding) stale();
        prefs = loaded.data;
      }
      const finish = async <T>(value: T, save = false) => {
        await project.validate();
        check();
        if (save) {
          if (!keys.includes(key) && keys.length >= 100)
            throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Too many project inboxes');
          prefs.decisions = prefs.decisions.filter((d) => !d.until || Date.parse(d.until) > Date.now());
          if (!prefs.watches.length && !prefs.decisions.length) {
            if (keys.includes(key)) await store.remove(key);
            return value;
          }
          const result = state.safeParse(prefs);
          if (!result.success)
            throw new AgentMemoryError(
              'CONTENT_TOO_LARGE',
              'Remove a subscription or old decision before adding more'
            );
          if (interrupted) await store.remove(key);
          await store.write(result.data);
        }
        return value;
      };
      const families = new Map<string, Evidence[]>();
      const location = (e: Evidence) => {
        const uri = e.meta.sourceUri;
        if (!uri) return;
        if (uri.startsWith('git+file:')) return project.path(uri) ?? undefined;
        return externalSeries(e) ? uri : undefined;
      };
      const family = (e: Evidence) =>
        hash([location(e), e.meta.scope, e.meta.sensitivity, e.meta.sourceUri?.startsWith('git+file:')]);
      for (const e of evidence)
        if (location(e)) {
          const group = family(e),
            items = families.get(group) ?? [];
          items.push(e);
          families.set(group, items);
        }
      const references = new Map<string, ProjectPage[]>();
      const dependents = new Map<string, ProjectPage[]>();
      for (const p of pages) {
        for (const path of p.meta.evidence) {
          const shared = references.get(path) ?? [];
          shared.push(p);
          references.set(path, shared);
        }
        if (p.meta.type === 'wiki-page')
          for (const key of new Set([...p.meta.links, ...Object.keys(p.meta.dependencies)])) {
            const linked = dependents.get(key) ?? [];
            linked.push(p);
            dependents.set(key, linked);
          }
      }
      const changes = new Map<string, Group>();
      const available = new Map<string, Group>();
      const byPage = new Map<string, Set<string>>();
      for (const [id, items] of families) {
        throwIfCancelled();
        const first = items[0]!,
          path = location(first)!;
        const git = first.meta.sourceUri!.startsWith('git+file:');
        const referenced = items.filter((e) => references.has(e.path));
        if (!referenced.length) continue;
        const current = git ? await project.text(first.meta.sourceUri!) : undefined;
        const latest = items.sort(newestSourceFirst).find((e) => !git || sourceBody(e) === current) ?? null;
        const group: Group = {
          id,
          path,
          latest,
          kind: latest ? 'changed' : current === null ? 'missing' : 'unimported',
          identity: git ? await project.blob(path) : (latest?.meta.id ?? null),
          old: new Map(),
          pages: new Map(),
          questions: new Set(),
        };
        available.set(id, group);
        for (const e of referenced) {
          if (e === latest) continue;
          for (const page of references.get(e.path) ?? []) {
            const m = page.meta;
            if (m.projectReview?.historical) continue;
            if (
              git &&
              !['changed', 'missing'].includes(
                decisions.get(m.id)?.sources.find((s) => s.id === e.meta.id)?.status ?? ''
              )
            )
              continue;
            group.old.set(e.meta.id, e);
            group.pages.set(m.id, ref(page));
            const related = byPage.get(m.id) ?? new Set();
            related.add(id);
            byPage.set(m.id, related);
          }
        }
        if (!group.old.size) continue;
        // Carry the impact through explicit Wiki links, including pages without
        // a direct reference to the changed path. Walk each cycle just once.
        for (const reference of group.pages.values()) {
          const parent = byId.get(reference.id)!.meta;
          for (const page of dependents.get(parent.type === 'memory' ? 'legacy:' + parent.id : parent.key) ?? []) {
            if (group.pages.has(page.meta.id) || page.meta.projectReview?.historical) continue;
            group.pages.set(page.meta.id, ref(page));
            const related = byPage.get(page.meta.id) ?? new Set();
            related.add(id);
            byPage.set(page.meta.id, related);
          }
        }
        changes.set(id, group);
      }

      // Only page names are needed to follow a withdrawn intermediate step.
      // The displayed endpoint must still be in the authorized eligible set.
      const stored = new Set(
        prefs.watches.length
          ? await readdir(join(vault.root, 'wiki', 'pages')).catch((e) => {
              if (e.code === 'ENOENT') return [];
              throw e;
            })
          : []
      );
      // A source summary can have incidental evidence inherited from the catalog.
      // Its own immutable identity must match the replacement under consideration.
      const byEvidenceId = new Map(evidence.map((e) => [e.meta.id, e]));
      const directSupport = (p: ProjectPage, e: Evidence, previous = false) => {
        const m = p.meta;
        // A saved answer can have cited an older version of this same file.
        // A new answer must be able to cite the exact current evidence path.
        if (
          !previous &&
          e.meta.sourceUri?.startsWith('git+file:') &&
          !decisions.get(m.id)?.sources.some((s) => s.id === e.meta.id && s.status === 'current')
        )
          return false;
        if (m.type !== 'wiki-page' || m.pageType !== 'source') return m.evidence.includes(e.path);
        const primary = byEvidenceId.get(sourcePageEvidence(m.key) ?? '');
        if (!primary) return false;
        if (primary.meta.id === e.meta.id) return true;
        // An explicit same-file version is direct support. A coincidental
        // catalog reference (including another Git document) is not.
        return (
          primary.meta.sourceUri?.startsWith('git+file:') &&
          primary.meta.sourceUri === e.meta.sourceUri &&
          primary.meta.scope === e.meta.scope &&
          primary.meta.sensitivity === e.meta.sensitivity &&
          (previous || m.projectReview?.sources.some((s) => s.id === e.meta.id))
        );
      };
      const { blocked: unusable, missingSupport } = maintenanceSupport(pages, byEvidenceId, checked, []);
      const targetOf = (w: Watch) => {
        const prior = w.pending?.find((p) => stored.has(p.pageId + '.md'));
        if (prior) {
          const doc = byId.get(prior.pageId);
          if (doc && (doc.meta.type !== 'wiki-page' || doc.meta.originHash !== prior.origin)) return;
        }
        let parent = prior?.pageId ?? w.pageId;
        for (let remaining = stored.size; remaining >= 0; remaining--) {
          const target = wikiPageId(answerKey(w.id, parent));
          if (!stored.has(target + '.md')) break;
          if (!remaining) return;
          parent = target;
        }
        const page = byId.get(parent);
        if (!page) return;
        const q = questionOf(page);
        if (!q || hash([binding, q.title, q.question, q.pageType]) !== w.id) return;
        const cited = q.cited.map((item) => ({ ...item, current: byId.get(item.id)?.meta.revision ?? null }));
        return { w, page, q, cited };
      };
      const targets = prefs.watches.flatMap((w) => targetOf(w) ?? []);
      // Collect affected subscriptions before adding their paragraph reviews.
      // Otherwise the order in which the owner subscribed can change the result.
      const affected = targets.filter(
        ({ w, page, cited }) =>
          !w.paused &&
          !page.meta.projectReview?.historical &&
          (byPage.has(page.meta.id) ||
            blocked.has(page.meta.id) ||
            cited.some((c) => c.current !== c.revision || blocked.has(c.id) || byPage.has(c.id)))
      );
      const includePartial = (id: string) => {
        const participant = byId.get(id);
        if (!participant) return;
        const involved = new Set<string>();
        for (const source of decisions.get(id)?.sources ?? []) {
          if (source.match !== 'paragraph') continue;
          const prior = byEvidenceId.get(source.id);
          if (!prior) continue;
          const group = available.get(family(prior));
          if (!group) continue;
          changes.set(group.id, group);
          group.old.set(prior.meta.id, prior);
          group.pages.set(id, ref(participant));
          involved.add(group.id);
        }
        if (involved.size) byPage.set(id, new Set([...(byPage.get(id) ?? []), ...involved]));
        return involved;
      };
      for (const { w, page, cited } of affected) {
        for (const id of [page.meta.id, ...cited.map((item) => item.id)]) {
          includePartial(id);
          for (const parent of missingSupport(id)) {
            for (const group of includePartial(parent) ?? []) changes.get(group)?.questions.add(w.id);
          }
        }
      }

      // A summary for the current input may itself still rely on an earlier
      // paragraph of another document. Include those inputs only for the
      // source being recompiled, not incidental references in the catalog.
      const required = new Map<string, Set<string>>();
      for (const group of changes.values()) {
        const current = group.latest;
        if (!current) continue;
        const summaries = (references.get(current.path) ?? []).filter(
          (p) =>
            p.meta.type === 'wiki-page' &&
            p.meta.pageType === 'source' &&
            sourcePageEvidence(p.meta.key) === current.meta.id &&
            !blocked.has(p.meta.id)
        );
        if (summaries.some((p) => !unusable.has(p.meta.id))) continue;
        const inputs = new Set<string>();
        for (const p of summaries) {
          for (const parent of missingSupport(p.meta.id)) {
            for (const other of includePartial(parent) ?? []) if (other !== group.id) inputs.add(other);
          }
        }
        if (inputs.size) required.set(group.id, inputs);
      }
      const watches = targets.map(({ w, page, q, cited }) => {
        const ids = new Set([
          ...(byPage.get(page.meta.id) ?? []),
          ...cited.flatMap((c) => [...(byPage.get(c.id) ?? [])]),
        ]);
        const changed =
          ids.size > 0 ||
          blocked.has(page.meta.id) ||
          cited.some((c) => c.current !== c.revision || blocked.has(c.id));
        if (!w.paused) for (const id of ids) changes.get(id)?.questions.add(w.id);
        const supports = [...ids].map((id) => {
          const change = changes.get(id)!;
          const current = change.latest;
          const eligible = current
            ? (references.get(current.path) ?? [])
                .filter(
                  (p) =>
                    directSupport(p, current) &&
                    !unusable.has(p.meta.id) &&
                    !byPage.has(p.meta.id) &&
                    p.meta.id !== page.meta.id
                )
                .map((p) => [p.meta.id, p.meta.revision])
            : [];
          return { id, identity: change.identity, source: current?.meta.id, eligible };
        });
        const needsNewSource = blocked.has(page.meta.id) && !ids.size;
        const replaced = (citation: string) => {
          const source = byId.get(citation);
          return (
            source &&
            source.meta.evidence.some((path) => {
              const ev = byPath.get(path);
              if (!ev || !location(ev) || !directSupport(source, ev, true)) return false;
              const group = changes.get(family(ev));
              return group && ids.has(group.id) && group.old.has(ev.meta.id);
            })
          );
        };
        const ready =
          changed &&
          !needsNewSource &&
          !page.meta.projectReview?.historical &&
          cited.every(
            (c) =>
              c.current !== null &&
              (!unusable.has(c.id) ||
                (byId.get(c.id)?.meta.projectReview?.historical ? replaced(c.id) : byPage.has(c.id) || replaced(c.id)))
          ) &&
          supports.every((item) => item.eligible.length > 0);
        const version = hash([w, ref(page), cited, supports, changed, ready]);
        return {
          id: w.id,
          version,
          paused: w.paused,
          pageId: page.meta.id,
          checkedAt: page.meta.updatedAt,
          title: q.title,
          question: q.question,
          citations: cited,
          changed,
          ready,
          issues: page.meta.type === 'wiki-page' ? page.meta.uncertainty : [],
          conflicted: page.meta.status === 'conflicted',
          groups: [...ids],
          pageType: q.pageType,
        };
      });
      const unavailable = prefs.watches
        .filter((w) => !watches.some((view) => view.id === w.id))
        .map((w) => ({ id: w.id, version: hash([w, 'unavailable']) }));
      // Full texts must be reviewed together when a new claim depends on
      // multiple changed files still supporting earlier claims by paragraph.
      const partial = new Set(
        report.checks.flatMap((c) =>
          c.status === 'current' ? c.sources.filter((s) => s.match === 'paragraph').map((s) => s.id) : []
        )
      );
      const together = new Map<string, Set<string>>();
      for (const related of byPage.values()) {
        const ids = [...related].filter((id) => {
          const change = changes.get(id)!;
          return [...change.old.keys()].some((key) => partial.has(key));
        });
        if (ids.length < 2) continue;
        for (const id of ids) {
          const set = together.get(id) ?? new Set<string>();
          for (const other of ids) if (other !== id) set.add(other);
          together.set(id, set);
        }
      }
      const groups = [...changes.values()]
        .map((group) => {
          const pages = [...group.pages.values()].sort((a, b) => a.id.localeCompare(b.id));
          const sources = [...group.old.keys()].sort(),
            questions = [...group.questions].sort();
          const inputs = new Set([group.id]);
          for (const id of inputs) {
            for (const other of required.get(id) ?? []) inputs.add(other);
            for (const other of together.get(id) ?? []) inputs.add(other);
          }
          inputs.delete(group.id);
          const related = [...inputs].sort().map((id) => changes.get(id)!);
          const additional = related.flatMap((g) =>
            g.latest ? [{ path: g.path, evidenceId: g.latest.meta.id }] : []
          );
          const awaiting = related.filter((g) => !g.latest).map((g) => g.path);
          const version = hash([
            group.id,
            sources,
            group.identity,
            group.latest?.meta.id ?? null,
            pages,
            questions,
            ...additional,
            ...related.filter((g) => !g.latest).map((g) => [g.id, g.identity]),
          ]);
          const choice = prefs.decisions.find((d) => d.id === group.id && d.version === version);
          const status = !choice
            ? 'open'
            : !choice.until
              ? 'dismissed'
              : Date.parse(choice.until) > Date.now()
                ? 'deferred'
                : 'open';
          return {
            id: group.id,
            version,
            path: group.path,
            kind: group.kind,
            status,
            until: status === 'deferred' ? choice!.until : null,
            sources,
            latest: group.latest?.meta.id ?? null,
            additional,
            awaiting,
            pages,
            questions,
          };
        })
        .sort((a, b) => a.path.localeCompare(b.path));
      if (a.action === 'list')
        return finish({ action: 'list' as const, commit: project.commit, preferences, groups, watches, unavailable });
      if (a.action === 'watch') {
        const page = byId.get(a.pageId) ?? stale();
        const q = questionOf(page) ?? stale();
        if (page.meta.revision !== a.revision) stale();
        const id = hash([binding, q.title, q.question, q.pageType]);
        const existing = prefs.watches.find((w) => w.id === id);
        if (!existing) prefs.watches.push({ id, pageId: a.pageId, since: nowIso(), paused: false });
        else if (!watches.some((w) => w.id === id && w.pageId === a.pageId)) {
          existing.pageId = a.pageId;
          delete existing.pending;
        }
        return finish({ action: 'watch' as const, id }, true);
      }
      if (a.action === 'pause' || a.action === 'remove' || a.action === 'refresh') {
        const view = watches.find((w) => w.id === a.id && w.version === a.version);
        const watch = prefs.watches.find((w) => w.id === a.id) ?? stale();
        if (a.action === 'remove') {
          if (!view && !unavailable.some((w) => w.id === a.id && w.version === a.version)) stale();
          prefs.watches = prefs.watches.filter((w) => w !== watch);
          return finish({ action: 'remove' as const, id: watch.id }, true);
        }
        if (!view) stale();
        if (a.action === 'pause') {
          watch.paused = a.paused;
          return finish({ action: 'pause' as const, id: watch.id }, true);
        }
        if (!view.ready || view.paused) stale();
        const omit = new Set([...byPage.keys(), view.pageId]);
        if (!answer)
          return finish({
            produce: async () => {
              check();
              answer = await engine.query(view.question, {}, { omit });
            },
          });
        if (
          answer.question !== view.question ||
          view.citations.some(
            (c) =>
              c.current !== c.revision &&
              !blocked.has(c.id) &&
              !byPage.has(c.id) &&
              !answer!.citations.some((item) => item.id === c.id && item.revision === c.current)
          )
        )
          stale();
        if (
          !answer.citations.length ||
          answer.citations.some((c) => !byId.has(c.id) || c.id === view.pageId || blocked.has(c.id))
        )
          stale();
        for (const id of view.groups) {
          const current = changes.get(id)?.latest;
          if (
            !current ||
            !answer.citations.some((c) => directSupport(byId.get(c.id)!, current) && c.evidence.includes(current.path))
          )
            stale();
        }
        const key = answerKey(watch.id, view.pageId);
        const { plan } = await engine.file(answer, { title: view.title, pageType: view.pageType, key });
        return finish({ action: 'refresh' as const, plan, answer });
      }
      const item = groups.find((g) => g.id === a.id && g.version === a.version) ?? stale();
      const group = changes.get(item.id) ?? stale();
      if (a.action === 'diff') {
        const old = group.old.get(a.source) ?? stale();
        return finish({
          action: 'diff' as const,
          before: old.meta.id,
          after: group.latest?.meta.id ?? null,
          diff: group.latest ? reviewDiff(sourceBody(old), sourceBody(group.latest)) : null,
        });
      }
      const evidenceIds = [item.latest, ...item.additional.map((e) => e.evidenceId)]
        .filter((id): id is string => !!id)
        .sort();
      if (a.action === 'enqueue') {
        if (!group.latest || item.awaiting.length || item.status !== 'open') stale();
        const active = await jobs.enqueue({ evidenceIds }, { projectId: project.projectId, commit: project.commit });
        return finish({ action: 'enqueue' as const, job: active });
      }
      if (a.action === 'prepare') {
        if (!group.latest || item.awaiting.length || item.status !== 'open') stale();
        if (!compilation)
          return finish({
            produce: async () => {
              check();
              compilation = await engine.ingest({ evidenceIds }, true);
            },
          });
        const { plan, duplicate } = compilation;
        if (plan) await engine.preview(plan);
        return finish({ action: 'prepare' as const, plan, duplicate });
      }
      prefs.decisions = prefs.decisions.filter(
        (d) => d.id !== item.id && groups.some((g) => g.id === d.id && g.version === d.version)
      );
      if (a.action !== 'retry')
        prefs.decisions.push({
          id: item.id,
          version: item.version,
          until: a.action === 'defer' ? new Date(Date.now() + a.hours * 3600000).toISOString() : null,
        });
      return finish({ action: a.action, id: item.id }, true);
    }, 'read');
  // Provider latency must not block a competing reader, cancellation or worker.
  const phase = await scan();
  if (!('produce' in phase)) return phase;
  await phase.produce();
  const result = await scan();
  if ('produce' in result) stale();
  return result;
}
