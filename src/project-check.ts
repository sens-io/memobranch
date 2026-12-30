import { Parser, type Node } from 'commonmark';
import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { gitCommit, openProject, projectError } from './git-project.js';
import { throwIfCancelled } from './operation.js';
import { authorize } from './policy.js';
import { sha256 } from './utils.js';
import { WikiProof, stableWikiJson } from './wiki-proof.js';
import { wikiPlanSchema, wikiQueryResultSchema } from './wiki-schema.js';
import { wikiImportArtifactSchema } from './wiki-import-artifact.js';
import type { WikiPageType } from './wiki-types.js';
import { rewriteWikiLinks } from './wiki-links.js';
import { generatedLinksMarker } from './wiki.js';
import type { MemoryVault, RecallResult } from './vault.js';

const label = z.string().trim().min(1).max(160);
const phrase = z.string().trim().min(1).max(1000);
const citation = z.string().regex(/^ev-[a-f0-9]{12,64}$/);
const checks = z.object({
  id: label, query: z.string().trim().min(1).max(2000),
  required: z.array(z.object({ text: phrase, citations: z.array(citation).max(20).default([]) }).strict()).max(20).default([]),
  forbidden: z.array(phrase).max(20).default([]),
  expect: z.enum(['answer','empty','withheld']).default('answer'),
  limit: z.number().int().min(1).max(50).default(8),
  maxCharacters: z.number().int().min(1).max(50000).default(12000),
}).strict().refine(c => c.expect === 'answer' ? c.required.length > 0 : c.required.length === 0);
export const projectSuite = z.object({
  name: label, actor: label, commit: gitCommit.optional(),
  cases: z.array(checks).min(1).max(50).refine(cases => new Set(cases.map(c => c.id)).size === cases.length),
}).strict();
const outcome = z.enum(['pass','abstained','forbidden','missing','citation','unexpected','budget','no-warning']);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const baseline = z.object({
  kind: z.literal('project-check-v1'), binding: hex, projectCommit: gitCommit, vaultCommit: gitCommit,
  outcomes: z.array(outcome).min(1).max(50), proof: hex,
}).strict();
export const projectCheckInput = z.object({ suite: projectSuite, baseline: baseline.optional(), plan: wikiPlanSchema.optional() }).strict();
export type ProjectCheck = z.input<typeof projectCheckInput>;
type Outcome = z.infer<typeof outcome>;
type Suite = z.infer<typeof projectSuite>;

function invalid(): never { throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid or incompatible project checks'); }
const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
export type CheckCandidates = Array<RecallResult['wikiPages'][number] & { kind: WikiPageType | 'memory'; imported: boolean }>;

const retainedRevisions = z.array(z.object({ key: z.string().min(1).max(200),
  revision: z.number().int().positive() }).strict()).min(1).max(50);
const revisionLine = /^(?:[-*+]|\d+[.)])\s+(?:mem-[a-f0-9]{12,64}|wp-[a-f0-9]{24})\s+revision\s+[1-9]\d*$/;
const disclaimer = 'Generated analysis; not independent raw evidence.';

// Returned Markdown may include a preface, examples, hand-written answers
// and reformatted JSON. Inspect top-level blocks and retain the original
// lines so the comparison uses the same text as recall.
function wikiClaims(visible: string, source: boolean) {
  const lines = visible.split(/\r\n?|\n/), body = [...lines];
  const masked = [...lines];
  const headers = new Map<string, Node[]>();
  function collect(markdown: string) {
    for (let node = new Parser().parse(markdown).firstChild; node; node = node.next) {
      if (node.type !== 'heading' || node.level !== 2 || node.firstChild?.type !== 'text' || node.firstChild.next) continue;
      const label = node.firstChild.literal!.trim().toLowerCase();
      if (!headers.has(label)) headers.set(label, []);
      headers.get(label)!.push(node);
    }
  }
  collect(visible);
  // A model may leave a code fence or an HTML block open. The archive
  // appends a separate, schema-checked footer regardless of answer syntax.
  const generationLine = lines.findLastIndex(line => /^##\s+Generation\s*$/i.test(line));
  if (!source && generationLine > 0 && headers.get('generation')?.at(-1)?.sourcepos[0][0] !== generationLine + 1 &&
      lines.slice(generationLine + 1).some(line => /^##\s+Cited revisions\s*$/i.test(line))) {
    collect('\n'.repeat(generationLine) + lines.slice(generationLine).join('\n'));
  }
  const hide = (start: Node, end: Node, generated: boolean) => {
    const first = start.sourcepos[0][0] - 1, last = end.sourcepos[1][0];
    body.fill('', first, last);
    if (generated) masked.fill('', first, last);
  };
  function metadata(label: string, schema: z.ZodType, generated = true) {
    for (const heading of (headers.get(label.toLowerCase()) ?? []).toReversed()) {
      const block = heading.next;
      if (block?.type !== 'code_block' || !block.literal) continue;
      try {
        if (!schema.safeParse(JSON.parse(block.literal)).success) continue;
      } catch { continue; }
      hide(heading, block, generated);
      return heading;
    }
  }
  if (source) {
    metadata('Origin', wikiImportArtifactSchema.shape.source);
    metadata('Retained page revisions', retainedRevisions);
  } else {
    for (const question of headers.get('question') ?? []) {
      if (!question.next || question.next.type === 'heading') continue;
      if (question.prev?.type === 'heading' && question.prev.level === 1) hide(question.prev, question.prev, false);
      let last = question.next;
      if (last.type !== 'code_block') {
        while (last.next && !(last.next.type === 'heading' && last.next.level <= 2)) last = last.next;
      }
      hide(question, last, false);
      const analysis = last.next;
      if (analysis && headers.get('generated analysis')?.includes(analysis) && analysis.next?.type === 'paragraph' &&
          analysis.next.firstChild?.literal === disclaimer && !analysis.next.firstChild.next) hide(analysis, analysis.next, false);
    }
    const generation = metadata('Generation', wikiQueryResultSchema.shape.generation);
    const uncertainty = metadata('Uncertainty', wikiQueryResultSchema.shape.uncertainty, false);
    const cited = (headers.get('cited revisions') ?? []).findLast(node => node.next?.type === 'list' &&
      (!generation || generation.sourcepos[0][0] < node.sourcepos[0][0]) &&
      (!uncertainty || node.sourcepos[0][0] < uncertainty.sourcepos[0][0]));
    if (cited) {
      for (let row = cited.next!.firstChild; row; row = row.next) {
        const i = row.sourcepos[0][0] - 1;
        if (!revisionLine.test(lines[i]?.trim() ?? '')) continue;
        hide(cited, cited, true);
        body[i] = masked[i] = '';
      }
    }
  }
  return { visible: masked.join('\n'), body: body.join('\n') };
}

function claimText(page: CheckCandidates[number]) {
  // A real citation destination carries generated IDs and timestamps. Keep
  // its authored label and any code examples that merely resemble links.
  const claims = (markdown: string) => rewriteWikiLinks(markdown, page.path, path =>
    path.startsWith('evidence/') || /^wiki\/pages\/wp-[a-f0-9]{24}\.md$/.test(path) ? null : undefined);
  if (page.kind === 'memory') {
    const footer = page.body.lastIndexOf('\n\n## Evidence\n\n');
    const visible = claims(footer < 0 ? page.body : page.body.slice(0, footer));
    const body = visible.replace(/^# [^\n]*\n\n/, '').split('\n\n## Applies when\n\n')[0]!;
    return { visible, body };
  }
  const visible = claims(page.body.split(generatedLinksMarker)[0]!);
  if (page.imported) return wikiClaims(visible, true);
  if (page.kind === 'query' || page.kind === 'comparison') return wikiClaims(visible, false);
  return { visible, body: visible };
}

function evaluate(item: Suite['cases'][number], result: RecallResult, candidates: CheckCandidates): Outcome {
  // Generated paths, timestamps and revision IDs can contain arbitrary
  // substrings (for example the port being tested). Keep user-authored
  // questions and restrictions in forbidden checks, never as required claims.
  const selected = new Set([...result.memories, ...result.wikiPages].map(p => p.id));
  const all = candidates.map(page => {
    const wiki = page.kind !== 'memory';
    const { visible, body } = claimText(page);
    const key = !wiki ? page.key : page.key.replace(/:version:[a-f0-9]{24}$/,'')
      .replace(/^(?:source:ev-[a-f0-9]{12,64}|(?:query|comparison):(?:watch:)?[a-f0-9]{24,32})$/, '');
    const history = new Set(result.project?.checks.find(c => c.id === page.id)?.sources
      .filter(s => s.status !== 'current').map(s => s.id));
    return { selected:selected.has(page.id), body:norm(body),
      visible:norm([key,visible,...page.conditions,...page.uncertainty].join(' ')),
      citations:new Set(page.evidence.flatMap(path => path.match(/(ev-[a-f0-9]{12,64})\.md$/)?.[1] ?? []).filter(id => !history.has(id))) };
  });
  const records = all.filter(r => r.selected);
  if (item.forbidden.some(text => records.some(r => r.visible.includes(norm(text))))) return 'forbidden';
  if (item.expect !== 'answer') {
    if (records.length) return 'unexpected';
    if (result.truncated) return 'budget';
    if (item.expect === 'withheld' && !result.project?.checks.some(c => c.status !== 'current')) return 'no-warning';
    return 'abstained';
  }
  for (const required of item.required) {
    const matches = all.filter(r => r.body.includes(norm(required.text)));
    if (!matches.length) return 'missing';
    const cited = matches.filter(r => required.citations.every(id => r.citations.has(id)));
    if (!cited.length) return 'citation';
    if (!cited.some(r => r.selected)) return 'budget';
  }
  return 'pass';
}
const success = (value: Outcome) => value === 'pass' || value === 'abstained';
function summary(results: Outcome[], previous?: Outcome[]) {
  const counts = { pass:0, abstained:0, forbidden:0, missing:0, citation:0, unexpected:0, budget:0, 'no-warning':0 };
  let fixed = 0, regressions = 0;
  results.forEach((result,i) => {
    counts[result]++;
    if (!previous) return;
    if (success(previous[i]!) && !success(result)) regressions++;
    if (!success(previous[i]!) && success(result)) fixed++;
  });
  return { total: results.length, failed: results.filter(r => !success(r)).length, counts,
    ...(previous && { fixed, regressions }) };
}

type Recall = (query: string, options: { limit: number; maxCharacters: number }) => Promise<{ result:RecallResult; candidates:CheckCandidates }>;
export async function checkMemory(vault: MemoryVault, input: unknown, preview: (plan?: ProjectCheck['plan']) => Promise<Recall>) {
  const parsed = projectCheckInput.safeParse(input);
  if (!parsed.success) invalid();
  const { suite, plan, baseline: prior } = parsed.data;
  if (suite.actor !== vault.principal.id || !vault.project || vault.project.mode === 'preview') invalid();
  authorize(vault.principal,'read');
  if (plan) authorize(vault.principal,'review');
  const selected = await openProject(vault.project);
  if (suite.commit && suite.commit !== selected.commit) projectError();
  const config = await vault.config();
  const signer = new WikiProof(vault.root);
  const { id, scopes, permissions, maxSensitivity } = vault.principal;
  const role = { id, scopes:[...new Set(scopes)].sort(), permissions:[...new Set(permissions)].sort(), maxSensitivity };
  const binding = sha256(stableWikiJson(['project-check-v1',selected.projectId,config.vaultId,config.tenantId,role,suite]));
  const vaultCommit = (await vault.git.run(['rev-parse','HEAD'])).trim();
  if (prior) {
    if (prior.binding !== binding || prior.outcomes.length !== suite.cases.length) invalid();
    const { proof, ...payload } = prior;
    await signer.verify(payload, proof);
  }
  const approved = await preview();
  const proposed = plan ? await preview(plan) : null;
  const current: Outcome[] = [], candidate: Outcome[] = [];
  const run = async (item:Suite['cases'][number], recall: Recall) => {
    throwIfCancelled();
    const {result:response,candidates} = await recall(item.query,{limit:item.limit,maxCharacters:item.maxCharacters});
    if (response.project?.commit !== selected.commit || response.project.mode !== 'enforce') projectError();
    return evaluate(item,response,candidates);
  };
  for (const item of suite.cases) {
    current.push(await run(item,approved));
    if (proposed) candidate.push(await run(item,proposed));
  }
  if (plan) await preview(plan);
  const snapshot = { kind:'project-check-v1' as const, binding, projectCommit:selected.commit, vaultCommit, outcomes:current };
  const proof = await signer.sign(snapshot);
  await selected.validate();
  throwIfCancelled();
  return { current:summary(current,prior?.outcomes), ...(proposed && { proposed:summary(candidate,current) }),
    baseline:{ ...snapshot, proof }, rows:suite.cases.map(({id},i)=>({id,current:current[i]!,
      ...(prior && { previous:prior.outcomes[i]! }), ...(proposed && { proposed:candidate[i]! }) })) };
}
