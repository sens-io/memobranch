import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { gitCommit, openProject, projectError } from './git-project.js';
import { throwIfCancelled } from './operation.js';
import { authorize } from './policy.js';
import { sha256 } from './utils.js';
import { WikiProof, stableWikiJson } from './wiki-proof.js';
import { wikiPlanSchema, wikiQueryResultSchema } from './wiki-schema.js';
import { importedWikiCaution, wikiImportArtifactSchema } from './wiki-import-artifact.js';
import type { WikiPageType } from './wiki-types.js';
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
export type CheckCandidates = Array<RecallResult['wikiPages'][number] & { kind: WikiPageType | 'memory' }>;

// Only remove a recognized machine block. An edited page can have real
// content between the blocks or after the last one, including on a return.
function withoutMetadata(text: string, heading: string, schema: z.ZodType) {
  const marker = '\n\n## ' + heading + '\n\n';
  const start = text.lastIndexOf(marker);
  if (start < 0) return text;
  const match = /^(`{3,})\n([^\n]+)\n\1(?=\n|$)/.exec(text.slice(start + marker.length));
  if (!match) return text;
  try {
    if (!schema.safeParse(JSON.parse(match[2]!)).success) return text;
  } catch { return text; }
  return text.slice(0, start) + '\n\n' + text.slice(start + marker.length + match[0].length);
}

const retainedRevisions = z.array(z.object({ key: z.string().min(1).max(200),
  revision: z.number().int().positive() }).strict()).min(1).max(50);
const analysisHeader = '\n\n## Generated analysis\n\nGenerated analysis; not independent raw evidence.\n\n';
const revisions = /\n\n## Cited revisions\n\n(?:- (?:mem-[a-f0-9]{12,64}|wp-[a-f0-9]{24}) revision [1-9]\d*(?:\n|$))+/;

function claimText(page: CheckCandidates[number]) {
  if (page.kind === 'memory') {
    const footer = page.body.lastIndexOf('\n\n## Evidence\n\n');
    const visible = footer < 0 ? page.body : page.body.slice(0, footer);
    const conditions = visible.lastIndexOf('\n\n## Applies when\n\n');
    const body = (conditions < 0 ? visible : visible.slice(0, conditions)).replace(/^# [^\n]*\n\n/, '');
    return { visible, body };
  }
  let visible = page.body.split(generatedLinksMarker)[0]!;
  if (page.kind === 'source' && visible.startsWith('# Imported compiled Wiki source\n\n' + importedWikiCaution)) {
    visible = withoutMetadata(visible, 'Origin', wikiImportArtifactSchema.shape.source);
    visible = withoutMetadata(visible, 'Retained page revisions', retainedRevisions);
  }
  if (page.kind === 'query' || page.kind === 'comparison') {
    const question = /^# [^\n]+\n\n## Question\n\n(`{3,})\n/.exec(visible);
    if (question) {
      const prefix = '\n' + question[1] + analysisHeader;
      const start = visible.indexOf(prefix, question[0].length);
      if (start < 0) return { visible, body: '' };
      const split = start + prefix.length;
      const answer = withoutMetadata(visible.slice(split), 'Generation', wikiQueryResultSchema.shape.generation)
        .replace(revisions, '\n\n');
      return { visible: visible.slice(0, split) + answer,
        body: withoutMetadata(answer, 'Uncertainty', wikiQueryResultSchema.shape.uncertainty) };
    }
  }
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
