import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { gitCommit, openProject, projectError } from './git-project.js';
import { throwIfCancelled } from './operation.js';
import { authorize } from './policy.js';
import { sha256 } from './utils.js';
import { WikiProof, stableWikiJson } from './wiki-proof.js';
import { wikiPlanSchema } from './wiki-schema.js';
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
function evaluate(item: Suite['cases'][number], result: RecallResult): Outcome {
  // Check the records actually packed for the caller. Generated citation blocks,
  // paths and evidence IDs cannot satisfy a required claim.
  const records = result.text ? result.text.split('\n\n').map(line => {
    const page = JSON.parse(line) as RecallResult['wikiPages'][number];
    const body = page.id.startsWith('wp-') ? page.body.split(generatedLinksMarker)[0]! :
      page.body.replace(/^# [^\n]*\n\n/,'').split('\n\n## Applies when\n\n')[0]!;
    return { body: norm(body), visible: norm([page.key,page.body,...page.conditions,...page.uncertainty].join(' ')),
      citations: new Set(page.evidence.flatMap(path => path.match(/(ev-[a-f0-9]{12,64})\.md$/)?.[1] ?? [])) };
  }) : [];
  if (item.forbidden.some(text => records.some(r => r.visible.includes(norm(text))))) return 'forbidden';
  if (item.expect !== 'answer') {
    if (records.length) return 'unexpected';
    if (result.truncated) return 'budget';
    if (item.expect === 'withheld' && !result.project?.checks.some(c => c.status !== 'current')) return 'no-warning';
    return 'abstained';
  }
  for (const required of item.required) {
    const matches = records.filter(r => r.body.includes(norm(required.text)));
    if (!matches.length) return result.truncated ? 'budget' : 'missing';
    if (!matches.some(r => required.citations.every(id => r.citations.has(id)))) return 'citation';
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

type Recall = (query: string, options: { limit: number; maxCharacters: number }) => Promise<RecallResult>;
export async function checkMemory(vault: MemoryVault, input: unknown, preview: (plan: NonNullable<ProjectCheck['plan']>) => Promise<Recall>) {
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
  const binding = sha256(stableWikiJson(['project-check-v1',selected.projectId,config.vaultId,config.tenantId,vault.principal,suite]));
  const vaultCommit = (await vault.git.run(['rev-parse','HEAD'])).trim();
  if (prior) {
    if (prior.binding !== binding || prior.outcomes.length !== suite.cases.length) invalid();
    const { proof, ...payload } = prior;
    await signer.verify(payload, proof);
  }
  const proposed = plan ? await preview(plan) : null;
  const current: Outcome[] = [], candidate: Outcome[] = [];
  const run = async (item:Suite['cases'][number], recall: Recall) => {
    throwIfCancelled();
    const response = await recall(item.query,{limit:item.limit,maxCharacters:item.maxCharacters});
    if (response.project?.commit !== selected.commit || response.project.mode !== 'enforce') projectError();
    return evaluate(item,response);
  };
  for (const item of suite.cases) {
    current.push(await run(item, (query,options) => vault.recall(query,options)));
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
