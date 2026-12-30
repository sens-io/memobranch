import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { factEffectiveAt, factValidityConditions, factValidityFields } from './effective-time.js';
import { readingSources, type ProjectHistory, type ProjectPage, type ProjectReport, type ProjectSnapshot } from './git-project.js';
import type { ContextBlock, ContextBudgetOptions, ContextBudgetReport } from './context-budget.js';
import { sha256 } from './utils.js';
import { stableWikiJson } from './wiki-proof.js';

export const contextDetails = ['full', 'auto', 'overview', 'index'] as const;
export type ContextDetail = (typeof contextDetails)[number];
export const contextDetailSchema = z.enum(contextDetails);
const refPattern = /^((?:mem-[0-9a-f]{12}|wp-[0-9a-f]{24}))\.([1-9]\d{0,15})\.([0-9a-f]{64})$/;
export const referenceSchema = z.string().max(120).regex(refPattern);
export const expansionSchema = z
  .object({
    reference: referenceSchema,
    maxCharacters: z.number().int().positive().max(50000).optional(),
    maxTokens: z.number().int().positive().max(100000).optional(),
    includeSensitive: z.boolean().optional(),
    includeSecret: z.boolean().optional(),
  })
  .strict();

export function unavailable(): never {
  throw new AgentMemoryError(
    'NOT_FOUND',
    'Reference unavailable or changed. Recall again with current access and the selected checkout.'
  );
}
export function referenceId(value: string) {
  const match = refPattern.exec(value);
  return match?.[1] ?? unavailable();
}
export function currentDetail(value: unknown): ContextDetail {
  const result = contextDetailSchema.safeParse(value === undefined ? 'full' : value);
  if (!result.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Choose full, auto, overview or index context');
  return result.data;
}
export function activeNow(doc: ProjectPage) {
  const m = doc.meta;
  return (
    m.status === 'active' &&
    (!m.expiresAt || Date.parse(m.expiresAt) > Date.now()) &&
    (m.type !== 'memory' || factEffectiveAt(m))
  );
}
export function recordOf(doc: ProjectPage, history?: ProjectHistory) {
  const m = doc.meta;
  return {
    key: m.key,
    id: m.id,
    path: doc.path,
    revision: m.revision,
    ...readingSources(doc, history),
    conditions: [...m.conditions, ...(m.type === 'memory' ? factValidityConditions(m) : [])],
    uncertainty: m.type === 'memory' ? [] : [...m.uncertainty],
    ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
    ...(m.type === 'memory' ? factValidityFields(m) : {}),
  };
}

interface Binding {
  vaultId: string;
  tenantId: string;
  actor: string;
  project?: ProjectSnapshot | undefined;
  history?: ProjectHistory | undefined;
}
// This is a content locator, never a grant. Expansion obtains the authorized
// document from a fresh read and repeats approval, project and lifecycle checks.
export function referenceFor(doc: ProjectPage, binding: Binding) {
  const { vaultId, tenantId, actor, project } = binding;
  return [
    doc.meta.id,
    doc.meta.revision,
    sha256(stableWikiJson([vaultId, tenantId, actor, project ? [project.projectId, project.commit] : null, doc])),
  ].join('.');
}

export function contextBlock(
  doc: ProjectPage,
  section: ContextBlock['section'],
  binding: Binding,
  detail: ContextBudgetOptions['detail']
): ContextBlock {
  const record = recordOf(doc, binding.history),
    m = doc.meta;
  const block = { id: m.id, section, text: JSON.stringify(record) };
  if (!detail || detail === 'full') return block;
  const reference = referenceFor(doc, binding);
  const identity = { type: m.type === 'memory' ? m.kind : m.pageType, scope: m.scope, reference };
  // The index contains no statement, title or partial instruction. Keep the
  // topic and every qualification together, even when the topic itself is long.
  const index = JSON.stringify({ level: 'index', ...identity });
  const overview = JSON.stringify({
    level: 'overview',
    ...identity,
    topic: m.type === 'memory' ? m.key : m.title,
    conditions: record.conditions,
    uncertainty: record.uncertainty,
    ...(m.type === 'memory' ? factValidityFields(m) : {}),
    ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
    sources: record.evidence.map((p) => p.split('/').at(-1)!),
  });
  return { ...block, layers: { index, overview } };
}

export function contextSummary(budget: ContextBudgetReport, report?: ProjectReport) {
  const levels = budget.levels ?? [];
  const withheld = report?.checks.some((c) => c.status !== 'current') ?? false;
  const overBudget = budget.omitted.some((item) => item.reason === 'budget');
  return {
    status: levels.length
      ? levels.some((item) => item.level !== 'full')
        ? 'compact'
        : 'full'
      : overBudget
        ? 'budget'
        : withheld
          ? 'project'
          : 'no-match',
    overBudget,
    project: report?.commit ? 'bound' : 'unbound',
    referencesChanged: withheld,
    selected: levels.length,
  };
}
