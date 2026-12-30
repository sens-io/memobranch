import { posix } from 'node:path';
import { z } from 'zod';
import { Parser, XmlRenderer } from 'commonmark';
import { AgentMemoryError, toAgentMemoryError } from './errors.js';
import { authorize } from './policy.js';
import { reviewDiff } from './review-diff.js';
import { sha256 } from './utils.js';
import { generatedLinksMarker, type WikiEngine } from './wiki.js';
import { wikiLocalLinks } from './wiki-links.js';
import { stableWikiJson, WikiProof } from './wiki-proof.js';
import type { CaptureOptions, CaptureResult, MemoryVault } from './vault.js';
import type { WikiPlan, WikiPreview } from './wiki-types.js';

export const bundleLimit = 2_000_000;
const receipt = z.string().regex(/^[a-f0-9]{64}$/);
const keys = z
  .array(z.string().trim().min(1).max(200))
  .min(1)
  .max(25)
  .refine((v) => new Set(v).size === v.length);
const text = z
  .string()
  .min(1)
  .max(bundleLimit)
  .refine((v) => !/[\0\uD800-\uDFFF]/u.test(v));
export const bundleFilename = /^(?:index|wp-[a-f0-9]{24})\.md$/;
const filesSchema = z
  .record(z.string().regex(bundleFilename), text)
  .refine((f) => Object.keys(f).length >= 2 && Object.keys(f).length <= 26);
export const bundleAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('export'), keys, approval: receipt.optional() }).strict(),
  z.object({ action: z.literal('return'), files: filesSchema, approval: receipt.optional() }).strict(),
]);
export type BundleAction = z.input<typeof bundleAction>;
type Selection = Awaited<ReturnType<WikiEngine['bundleSelection']>>;
type Capture = (
  options: CaptureOptions,
  guard: {
    revalidate(): Promise<void>;
    validate(): void;
    reuseExistingWithoutCommit: true;
    committed(id: string, commit: string | null): void;
  }
) => Promise<CaptureResult>;
type Edit = { key: string; before: string; body: string; diff: ReturnType<typeof reviewDiff> };
export interface RecordInfo {
  key: string;
  title: string;
  revision: number;
  file: string;
  updatedAt: string;
  scope: string;
  sensitivity: string;
  links: string[];
  omittedLinks: number;
  sourceIds: string[];
  conditions: string[];
  uncertainty: string[];
  expiresAt?: string;
}
interface Summary {
  pages: RecordInfo[];
  notice: string;
}
export type BundleResult = Summary &
  (
    | {
        status: 'preview';
        action: 'export' | 'return';
        approval: string;
        edits: Edit[];
        previewFiles?: Record<string, string>;
      }
    | { status: 'exported'; files: Record<string, string> }
    | { status: 'proposed'; plan: WikiPlan; evidenceId: string; commit: string | null }
  );
const notice =
  'This is a standalone plaintext copy. Revocation cannot erase exported files. Return edits only at the original classification. Changes require separate Wiki review.';
function invalid(message: string): never {
  throw new AgentMemoryError('VALIDATION_FAILED', message);
}
function formatting(kind: 'indent' | 'navigation' | 'link', message: string): never {
  throw new AgentMemoryError('VALIDATION_FAILED', message, { bundleFormatting: kind });
}
function stale(): never {
  return invalid(
    'The bundle, its original pages or the selected checkout changed. Export a fresh copy and reconcile your edits.'
  );
}
function bounded(files: Record<string, string>) {
  if (Object.values(files).reduce((total, v) => total + Buffer.byteLength(v), 0) > bundleLimit)
    throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Wiki bundle exceeds 2 MB. Select fewer pages.');
}
function markdown(s: string) {
  return s.replace(/[\u0085\u2028\u2029]/gu, ' ').replace(/[\\`*_[\]<>()#~!|&]/g, '\\$&');
}
function header(mapping: Record<string, unknown>) {
  // YAML 1.2 core accepts JSON flow values. Quote ambiguous scalars explicitly.
  return (
    '---\n' +
    Object.entries(mapping)
      .map(
        ([k, v]) =>
          k +
          ': ' +
          JSON.stringify(v).replace(
            /[\u0085\u2028\u2029]/g,
            (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
          )
      )
      .join('\n') +
    '\n---\n\n'
  );
}
function normalize(s: string) {
  return s.replaceAll('\r\n', '\n');
}
function readKeys(files: Record<string, string>) {
  const index = normalize(files['index.md'] ?? '');
  const ids = [...index.matchAll(/^\* \[.*\]\((wp-[a-f0-9]{24}\.md)\) - /gm)].map((match) => match[1]!);
  if (!ids.length || ids.length + 1 !== Object.keys(files).length || new Set(ids).size !== ids.length) stale();
  const selected = ids.map((id) => {
    const line = normalize(files[id] ?? '').split('\n', 4)[2];
    if (!line?.startsWith('x-memobranch-key: ')) stale();
    try {
      return JSON.parse(line.slice('x-memobranch-key: '.length)) as unknown;
    } catch {
      return stale();
    }
  });
  const parsed = keys.safeParse(selected);
  if (!parsed.success) stale();
  return parsed.data;
}
type Page = Selection['pages'][number];
function bodyOf(page: Page) {
  return normalize(page.body.split(generatedLinksMarker)[0]!).trim();
}
// Convert the source vault's sibling-page paths to the flat directory. Do
// not change an example, label or code span that happens to resemble a link.
function portableBody(page: Page) {
  const original = bodyOf(page);
  if (!original.includes('../pages/')) return original;
  const document = new Parser().parse(original);
  const walker = document.walker();
  let step,
    changed = false;
  while ((step = walker.next())) {
    const node = step.node;
    if (!step.entering || !['link', 'image'].includes(node.type) || !node.destination) continue;
    const match = /^(?:\.\/)*\.\.\/pages\/(?=wp-[a-f0-9]{24}\.md(?:[?#]|$))/.exec(node.destination);
    if (!match) continue;
    node.destination = node.destination.replace('../pages/', '');
    changed = true;
  }
  if (!changed) return original;
  // CommonMark exposes destinations but no offsets for inline links. Label
  // potential destinations in a second parse, keeping the labels of reference
  // links intact even when they contain the exact same path.
  const marker = 'mb-' + sha256(original).slice(0, 18) + '-';
  const candidate = /(\](?:\(|:)[ \t\n>]*<?(?:\.\/)*)\.\.\/pages\/(?=wp-[a-f0-9]{24}\.md)/g;
  const marked = original.replace(candidate, (_, before: string, i: number) => before + marker + i + '/');
  const targets = new Set<number>();
  const probe = new Parser().parse(marked).walker();
  while ((step = probe.next())) {
    const node = step.node;
    if (!step.entering || !['link', 'image'].includes(node.type) || !node.destination) continue;
    const path = node.destination.replace(/^(?:\.\/)+/, '');
    if (path.startsWith(marker) && /^[0-9]+\/wp-[a-f0-9]{24}\.md(?:[?#]|$)/.test(path.slice(marker.length))) {
      targets.add(Number(path.slice(marker.length).split('/')[0]));
    }
  }
  const portable = original.replace(candidate, (match, before: string, i: number) =>
    targets.has(i) ? before : match
  );
  if (new XmlRenderer().render(document) !== new XmlRenderer().render(new Parser().parse(portable)))
    formatting(
      'link',
      'Cannot safely shorten all page paths. Use sibling filenames for local links in a separate review.'
    );
  return portable;
}
function checkLinks(body: string, page: Page, selection: Selection) {
  // Parse the final navigation sentinel too. An unclosed fenced block or
  // comment can swallow subsequent links even when the body alone parses.
  const links = wikiLocalLinks(body + '\n\n[Return to index](index.md)');
  if (links.pop() !== 'index.md')
    formatting('navigation', 'Close Markdown code blocks and comments before the navigation links');
  const allowed = new Set(
    selection.pages.filter((p) => page.meta.links.includes(p.meta.key)).map((p) => posix.basename(p.path))
  );
  for (const name of links) {
    if (name.includes('/') && !/^(?:\.\/)+[^/]+$/.test(name))
      formatting('link', 'Use the sibling page filename for local links. Review other path styles separately.');
    if (!allowed.has(name.replace(/^(?:\.\/)+/, '')))
      formatting(
        'link',
        'A local body link is outside the selected Wiki pages. Select every linked page or remove the local link in a separate review.'
      );
  }
}
function render(selection: Selection, proof: string) {
  const selected = new Map(selection.pages.map((page) => [page.meta.key, page]));
  const pages: RecordInfo[] = [],
    files: Record<string, string> = {},
    parts = new Map<string, { prefix: string; suffix: string; before: string }>();
  const index = [
    header({ okf_version: '0.3', title: 'MemoBranch Wiki', 'x-memobranch-export': proof }) + '# Selected Wiki pages\n',
  ];
  for (const page of selection.pages) {
    const { meta: m } = page,
      file = posix.basename(page.path),
      before = portableBody(page);
    if (before.includes('<!-- MemoBranch: retained context -->') || /[\0\uD800-\uDFFF]/u.test(before))
      invalid('A page contains reserved exchange text or invalid characters');
    checkLinks(before, page, selection);
    const related = m.links.flatMap((k) => selected.get(k) ?? []);
    const sources = m.evidence.map((path) => {
      const source = selection.evidence.get(path)!.meta;
      return {
        id: source.id,
        resource: 'MemoBranch vault evidence ' + source.id,
        'x-memobranch-sha256': source.sha256,
      };
    });
    pages.push({
      key: m.key,
      file,
      title: m.title,
      revision: m.revision,
      updatedAt: m.updatedAt,
      scope: m.scope,
      sensitivity: m.sensitivity,
      links: related.map((p) => p.meta.key),
      omittedLinks: m.links.length - related.length,
      sourceIds: sources.map((s) => s.id),
      conditions: m.conditions,
      uncertainty: m.uncertainty,
      ...(m.expiresAt && { expiresAt: m.expiresAt }),
    });
    const prefix = header({
      type: m.pageType,
      'x-memobranch-key': m.key,
      title: m.title,
      description: m.summary,
      sources,
      generated: { by: 'process:memobranch', at: m.updatedAt },
      status: 'stable',
      ...(m.expiresAt && { stale_after: m.expiresAt }),
      'x-memobranch-revision': m.revision,
      'x-memobranch-scope': m.scope,
      'x-memobranch-sensitivity': m.sensitivity,
      'x-memobranch-conditions': m.conditions,
      'x-memobranch-uncertainty': m.uncertainty,
    });
    const suffix =
      '\n\n<!-- MemoBranch: retained context -->\n' +
      [
        ...m.conditions.map((v) => '- Applies when: ' + markdown(v)),
        ...m.uncertainty.map((v) => '- Uncertain: ' + markdown(v)),
        ...(m.expiresAt ? ['- Expires: ' + m.expiresAt] : []),
        ...related.map((p) => '- [' + markdown(p.meta.title) + '](' + posix.basename(p.path) + ')'),
        '- [Back to index](index.md)',
      ].join('\n') +
      '\n';
    files[file] = prefix + before + suffix;
    parts.set(file, { prefix, suffix, before });
    index.push('* [' + markdown(m.title) + '](' + file + ') - ' + markdown(m.summary));
  }
  files['index.md'] = index.join('\n') + '\n';
  bounded(files);
  if (!filesSchema.safeParse(files).success) invalid('A selected page cannot be represented in a portable file');
  return { files, pages, parts };
}
function readEdits(selected: Selection, base: ReturnType<typeof render>, files: Record<string, string>): Edit[] {
  if (normalize(files['index.md'] ?? '') !== base.files['index.md']) stale();
  const edits: Edit[] = [];
  for (const page of selected.pages) {
    const name = posix.basename(page.path),
      { prefix, suffix, before } = base.parts.get(name)!;
    const value = normalize(files[name] ?? '');
    if (!value.startsWith(prefix) || !value.endsWith(suffix)) stale();
    const raw = value.slice(prefix.length, -suffix.length).replace(/^(?:[ \t]*\n)+/, '');
    if (raw.trimStart() !== raw && raw.trimStart() !== '')
      formatting(
        'indent',
        'Leading indentation cannot be preserved. Use a fenced code block at the start of the page.'
      );
    const body = raw.trim();
    if (body === before) continue;
    if (
      !body ||
      body.length > 100000 ||
      body.includes(generatedLinksMarker) ||
      body.includes('<!-- MemoBranch: retained context -->')
    )
      invalid('Only edit a nonempty Markdown body of up to 100000 characters');
    checkLinks(body, page, selected);
    edits.push({ key: page.meta.key, before, body, diff: reviewDiff(before, body) });
  }
  if (!edits.length) invalid('No changed Wiki bodies were supplied');
  return edits;
}

/** Never accept local paths via an Agent or Web request. The CLI adapter
 * supplies its own canonical destination binding and publication callback. */
export async function wikiBundle(
  vault: MemoryVault,
  engine: WikiEngine,
  input: unknown,
  capture: Capture,
  destination = 'memory',
  publish?: (files: Record<string, string>, validate: () => Promise<void>) => Promise<void>,
  assertFits?: (value: unknown) => void
): Promise<BundleResult> {
  const parsed = bundleAction.safeParse(input);
  if (!parsed.success) invalid('Choose up to 25 unique Wiki keys, or return a complete exported bundle');
  const request = parsed.data,
    identity = stableWikiJson(vault.principal),
    signer = new WikiProof(vault.root);
  if (request.action === 'return') bounded(request.files);
  const selection = request.action === 'export' ? request.keys : readKeys(request.files);
  selection.sort();
  const prepared = await vault.withReadSnapshot(async () => {
    const current = await engine.bundleSelection(selection);
    let labels = current.labels();
    const guard = () => {
      if (stableWikiJson(vault.principal) !== identity) invalid('Bundle reader changed');
      current.validate();
      if (request.action === 'return') authorize(vault.principal, 'write', { ...labels, tenantId: current.tenantId });
    };
    guard();
    const check = async () => {
      await current.project?.validate();
      guard();
    };
    const proof = await signer.sign({ kind: 'okf-0.3', digest: current.digest });
    const base = render(current, proof);
    const edits = request.action === 'return' ? readEdits(current, base, request.files) : [];
    const changes = edits.map(({ key, body }) => ({ key, body }));
    if (edits.length) labels = current.labels(edits.map((edit) => edit.key));
    // The evidence document stores JSON, not live Markdown relative to the
    // evidence directory. Escape the link delimiter without changing JSON values.
    const content = stableWikiJson({ kind: 'memobranch-return-v1', base: proof, changes }).replaceAll(
      '](',
      '\\u005d('
    );
    if (request.action === 'return' && content.length > current.limit)
      throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Returned edits exceed the configured evidence limit');
    const sourceUri = 'urn:memobranch:wiki-return:' + proof;
    const inspect = assertFits
      ? (plan: WikiPlan, review: WikiPreview) => {
          assertFits({ plan, confirm: true });
          assertFits(review);
          assertFits({
            status: 'proposed',
            plan,
            notice,
            pages: base.pages,
            evidenceId: 'ev-' + '0'.repeat(12),
            commit: '0'.repeat(64),
          });
        }
      : undefined;
    if (request.action === 'return') {
      guard();
      await engine.preflightBundle(selection, current.digest, changes, { ...labels, content, sourceUri }, inspect);
    }
    const approval = await signer.sign({
      kind: 'wiki-bundle-review',
      action: request.action,
      identity,
      destination,
      proof,
      content: sha256(content),
      files: sha256(stableWikiJson(base.files)),
    });
    if (request.approval && request.approval !== approval) stale();
    await check();
    if (request.action === 'export' && request.approval && publish) await publish(base.files, check);
    return { current, labels, base, check, guard, edits, content, changes, approval, sourceUri, inspect };
  }, 'read');
  const { current, base, guard, check, edits, content, changes, approval, sourceUri } = prepared;
  const summary = { pages: base.pages, notice };
  if (!request.approval) {
    await check();
    return {
      ...summary,
      status: 'preview',
      action: request.action,
      edits,
      approval,
      ...(request.action === 'export' && { previewFiles: base.files }),
    };
  }
  if (request.action === 'export') {
    if (!publish) await check();
    return { ...summary, status: 'exported', files: base.files };
  }
  // Capture cannot be nested under a read lock. Validate again while the writer
  // owns the vault and once more when constructing the signed proposal.
  let completedBundle: { evidenceId: string; commit: string | null } | undefined;
  try {
    const saved = await capture(
      { content, sourceUri, ...prepared.labels, extract: false },
      {
        reuseExistingWithoutCommit: true,
        committed(evidenceId, commit) {
          completedBundle = { evidenceId, commit };
        },
        validate: guard,
        revalidate: async () => {
          if ((await engine.bundleSelection(selection)).digest !== current.digest) stale();
          await check();
        },
      }
    );
    completedBundle = { evidenceId: saved.evidenceId, commit: saved.commit };
    const plan = await vault.withReadSnapshot(
      () => engine.proposeBundle(selection, current.digest, changes, saved.evidenceId, prepared.inspect),
      'write'
    );
    await check();
    return { ...summary, status: 'proposed', plan, ...completedBundle };
  } catch (error) {
    if (!completedBundle) throw error;
    const failure = toAgentMemoryError(error);
    throw new AgentMemoryError(
      failure.code,
      'Return evidence saved. Review the current pages and retry the proposal.',
      { ...failure.safeDetails, completedBundle },
      failure.exitCode
    );
  }
}
