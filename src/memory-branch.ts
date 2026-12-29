import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { MemoryVault } from './vault.js';
import type { EncryptionManager } from './encryption.js';
import { authorize } from './policy.js';
import { AgentMemoryError } from './errors.js';
import { WikiJobStore, wikiJobIdSchema } from './wiki-job-store.js';
import { wikiPlanSchema } from './wiki-schema.js';
import { stableWikiJson } from './wiki-proof.js';
import type { WikiPlan } from './wiki-types.js';
import { throwIfCancelled } from './operation.js';

const label = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f]+$/u);
const page = z.string().min(1).max(500);
const note = z.string().trim().min(1).max(2000).refine(s => !s.includes('\0') && Buffer.from(s).toString() === s);
const rev = z.number().int().positive().safe();
const record = z.object({
  id: wikiJobIdSchema, createdAt: z.string().datetime(), tenant: label, owner: label, reviewer: label,
  name: label, revision: rev, state: z.enum(['draft','open','returned','approved']),
  plan: wikiPlanSchema, approvals: z.array(page).max(40),
  comments: z.array(z.object({ page, text: note, actor: label, revision: rev }).strict()).max(201)
}).strict();
const ref = { id: wikiJobIdSchema, revision: rev };
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), name: label, reviewer: label, plan: wikiPlanSchema }).strict(),
  z.object({ action: z.literal('status'), id: wikiJobIdSchema }).strict(),
  z.object({ action: z.literal('show'), id: wikiJobIdSchema }).strict(),
  z.object({ action: z.literal('replace'), ...ref, plan: wikiPlanSchema }).strict(),
  z.object({ action: z.literal('submit'), ...ref }).strict(),
  z.object({ action: z.literal('comment'), ...ref, page, text: note }).strict(),
  z.object({ action: z.literal('return'), ...ref, page, text: note }).strict(),
  z.object({ action: z.literal('approve'), ...ref, page }).strict(),
  z.object({ action: z.literal('merge'), ...ref }).strict(),
  z.object({ action: z.literal('discard'), ...ref }).strict()
]);
function invalid(): never { throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid branch action, revision or review state'); }
function denied(): never { throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Branch is unavailable to this actor'); }

export async function memoryBranch(vault: MemoryVault, encryption: EncryptionManager, input: unknown,
  locked: <T>(action: () => Promise<T>) => Promise<T>,
  apply: (plan: WikiPlan, check: () => Promise<void>) => ReturnType<MemoryVault['wikiApply']>) {
  const parsed = command.safeParse(input);
  if (!parsed.success) invalid();
  const cmd = parsed.data;
  const principal = vault.principal;
  const identity = stableWikiJson(principal);
  const actor = principal.id;
  const store = new WikiJobStore(vault.root, encryption, 'memory-branches');
  const check = () => {
    throwIfCancelled();
    if (stableWikiJson(vault.principal) !== identity || !label.safeParse(actor).success || actor !== actor.trim()) denied();
  };
  async function context() {
    const config = await vault.config();
    authorize(principal, 'read', { tenantId: config.tenantId });
    if (!encryption.available) throw new AgentMemoryError('ENCRYPTION_KEY_UNAVAILABLE', 'Memory branches require AMEM_MASTER_KEY');
    const folder = join(vault.root, '.amem', 'erasures');
    const state = await lstat(folder).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (state && (!state.isDirectory() || (await readdir(folder)).some(n => n.endsWith('.json')))) {
      throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Recover pending erasure before accessing memory branches');
    }
    check();
    return config;
  }
  async function load(id: string) {
    const config = await context();
    const result = record.safeParse(await store.read(id));
    if (!result.success) invalid();
    const b = result.data;
    if (b.id !== id || b.tenant !== config.tenantId || b.plan.vaultId !== config.vaultId || b.owner === b.reviewer) denied();
    if (actor !== b.owner && (actor !== b.reviewer || b.state === 'draft')) denied();
    authorize(principal, actor === b.owner ? 'write' : 'review', { tenantId: b.tenant });
    check();
    if ('revision' in cmd && cmd.revision !== b.revision) invalid();
    return b;
  }
  const result = await locked(async () => {
    let b: z.infer<typeof record>;
    if (cmd.action === 'create') {
      const config = await context();
      authorize(principal, 'write', { tenantId: config.tenantId });
      if (cmd.reviewer === actor || cmd.plan.vaultId !== config.vaultId || (await store.ids()).length >= 100) invalid();
      b = { id: 'wj-' + randomUUID().replaceAll('-', ''), name: cmd.name, owner: actor, reviewer: cmd.reviewer,
        createdAt: new Date().toISOString(), tenant: config.tenantId, revision: 1, state: 'draft',
        approvals: [], comments: [], plan: cmd.plan };
    } else {
      b = await load(cmd.id);
      if (cmd.action === 'status') {
        if (actor !== b.owner) denied();
        return { branchId: b.id, currentRevision: b.revision };
      }
      if (cmd.action === 'discard') {
        if (actor !== b.owner) denied();
        await store.remove(b.id);
        return { discarded: b.id };
      }
      if (cmd.action === 'replace') {
        if (actor !== b.owner || cmd.plan.vaultId !== b.plan.vaultId) denied();
        // A rebase may change access requirements. Never carry old discussion across snapshots.
        b.plan = cmd.plan; b.approvals = []; b.comments = []; b.state = 'draft';
      }
    }
    const preview = await vault.wikiPreview(b.plan);
    const keys = preview.affectedPageKeys;
    if (!keys.length || ('page' in cmd && !keys.includes(cmd.page))) invalid();
    if (cmd.action === 'submit') {
      if (actor !== b.owner || b.state !== 'draft') invalid();
      b.state = 'open';
    }
    if (cmd.action === 'approve' || cmd.action === 'return' || cmd.action === 'comment') {
      if (b.state !== 'open' || (cmd.action !== 'comment' && actor !== b.reviewer)) invalid();
      if (cmd.action === 'approve') {
        if (b.approvals.includes(cmd.page)) invalid();
        b.approvals.push(cmd.page);
        if (keys.every(k => b.approvals.includes(k))) b.state = 'approved';
      } else {
        if (cmd.action === 'comment' && b.comments.length >= 199) invalid();
        b.comments.push({ page: cmd.page, text: cmd.text, actor, revision: b.revision });
        if (cmd.action === 'return') { b.state = 'returned'; b.approvals = []; }
      }
    }
    check();
    if (cmd.action === 'merge') {
      if (actor !== b.reviewer || b.state !== 'approved' || !keys.every(k => b.approvals.includes(k))) invalid();
      return { merge: b };
    }
    if (cmd.action !== 'show') {
      if (cmd.action !== 'create') b.revision++;
      if (!record.safeParse(b).success) invalid();
      if (['create', 'replace', 'comment'].includes(cmd.action) && Buffer.byteLength(JSON.stringify(b)) > 4_950_000) {
        throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Reserve space for review decisions');
      }
      await store.write(b);
    }
    const { plan, ...metadata } = b;
    return { ...metadata, preview };
  });
  check();
  if (!('merge' in result) || !result.merge) return result;
  const branch = result.merge;
  // The transaction takes the writer lock again. Recheck identity and every decision inside it.
  const merged = await apply(branch.plan, async () => {
    if (stableWikiJson(await load(branch.id)) !== stableWikiJson(branch)) invalid();
  });
  // Never remove a replacement submitted between commit and local cleanup.
  let cleaned = false;
  try {
    await locked(async () => {
      if (stableWikiJson(await load(branch.id)) === stableWikiJson(branch)) {
        await store.remove(branch.id);
        cleaned = true;
      }
    });
  } catch { /* A committed transaction must not be reported as failed cleanup. */ }
  return { merged: branch.id, ...merged, cleaned };
}
