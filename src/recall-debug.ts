import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { WikiProof, stableWikiJson } from './wiki-proof.js';
import { throwIfCancelled } from './operation.js';
import { sha256 } from './utils.js';
import type { Principal } from './policy.js';
import type { VaultConfig } from './types.js';

const decision = z.object({
  id: z.string().max(200), revision: z.number().int().positive(), rank: z.number().int().positive(),
  score: z.number().finite(), baseline: z.number().finite(), semantic: z.boolean(),
  reason: z.enum(['selected', 'budget', 'duplicate', 'limit', 'project'])
}).strict();
export type RecallDecision = z.infer<typeof decision>;
const receipt = z.object({
  kind: z.literal('recall-debug-v1'), binding: z.string().length(64), at: z.string().datetime(),
  decisions: z.array(decision).max(1000), proof: z.string().length(64)
}).strict();
export const debugOptions = z.object({
  residentShare: z.number().min(0).max(1).optional(), adaptive: z.boolean().optional(), limit: z.number().int().positive().safe().optional(),
  includeSensitive: z.boolean().optional(), includeSecret: z.boolean().optional(), semantic: z.boolean().optional(),
  maxCharacters: z.number().int().positive().safe().optional(), maxTokens: z.number().int().positive().safe().optional()
}).strict();
export async function inspectRecall<T>(root: string, config: VaultConfig, principal: Principal, query: string,
  previous: unknown, run: (decisions: RecallDecision[]) => Promise<T>) {
  const identity = stableWikiJson(principal);
  const binding = sha256(stableWikiJson([config.vaultId, config.tenantId, principal.id, query]));
  const signer = new WikiProof(root);
  const prior = new Map<string, RecallDecision>();
  if (previous !== undefined) {
    const parsed = receipt.safeParse(previous);
    if (!parsed.success || parsed.data.binding !== binding) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid recall receipt');
    const { proof, ...payload } = parsed.data;
    await signer.verify(payload, proof);
    for (const item of payload.decisions) prior.set(item.id, item);
  }
  const decisions: RecallDecision[] = [];
  const result = await run(decisions);
  const omittedDecisions = Math.max(0, decisions.length - 1000);
  decisions.splice(1000);
  const payload = { kind: 'recall-debug-v1' as const, binding, at: new Date().toISOString(), decisions };
  const proof = await signer.sign(payload);
  throwIfCancelled();
  if (stableWikiJson(principal) !== identity) throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Recall authority changed');
  const comparison = decisions.map(item => {
    const old = prior.get(item.id);
    return { current: item, previous: old?.revision === item.revision ? old : null };
  });
  return { result, ...(omittedDecisions && { omittedDecisions }), receipt: { ...payload, proof }, comparison };
}
