import { openProject, projectGit } from './git-project.js';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { scanDirectory } from './directory-import.js';
import { evidenceDigest } from './evidence.js';
import { AgentMemoryError } from './errors.js';
import { cancellationError, combineSignals, withOperation, operationSignal, throwIfCancelled } from './operation.js';
import { authorize } from './policy.js';
import { scopes, sensitivities } from './types.js';
import type { MemoryVault } from './vault.js';

const optionsSchema = z.object({
  git: z.boolean().default(false), confirm: z.boolean().default(false),
  scope: z.enum(scopes).default('project'), sensitivity: z.enum(sensitivities).default('internal')
}).strict();
type Options = z.input<typeof optionsSchema>;
function invalid(message: string): never { throw new AgentMemoryError('VALIDATION_FAILED', message); }

async function gitDocuments(root: string) {
  const git = (...args: string[]) => projectGit(root, ...args);
  if ((await git('rev-parse','--show-toplevel')).replace(/\r?\n$/, '') !== root) invalid('Select the Git working tree root');
  const commit = (await git('rev-parse','--verify','HEAD^{commit}')).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) invalid('Invalid Git revision');
  const files: { path: string; content: string }[] = [];
  let total = 0;
  const entries = (await git('ls-tree','-r','-z',commit)).split('\0');
  if (entries.length > 5001) invalid('Git tree exceeds 5000 entries');
  for (const line of entries) {
    if (!line) continue;
    const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/s.exec(line);
    if (!match) continue;
    const path = match[3]!;
    if (!/\.(md|markdown|txt)$/i.test(path) || path.split('/').some(s => s.startsWith('.') || ['node_modules','build','dist','vendor','coverage'].includes(s))) continue;
    if (path.includes('\\') || /[\x00-\x1f]/.test(path) || files.length >= 100) invalid('Invalid Git path or too many documents');
    const content = await git('cat-file','blob',match[2]!);
    total += Buffer.byteLength(content);
    if (total > 5_000_000 || !content.trim() || content.includes('\0')) invalid('Invalid or oversized Git documents');
    files.push({ path, content });
  }
  return { commit, files };
}

/** Local host only. No filesystem paths are accepted from Web or MCP. */
export async function syncSources(vault: MemoryVault, directory: string, options: Options = {}) {
  return runSync(vault, directory, options);
}

async function runSync(vault: MemoryVault, directory: string, options: Options, pinned?: { root: string; ino: number; dev: number }) {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success || !directory?.trim()) invalid('Invalid source sync selection');
  const { git, confirm, scope, sensitivity } = parsed.data;
  const config = await vault.config();
  const resource = { tenantId: config.tenantId, scope, sensitivity };
  authorize(vault.principal, 'read', resource);
  if (confirm) authorize(vault.principal, 'write', resource);
  const root = await realpath(directory), target = await realpath(vault.root);
  async function checkRoot() {
    if (!pinned) return;
    const current = await lstat(root);
    if (await realpath(directory) !== pinned.root || root !== pinned.root || current.ino !== pinned.ino || current.dev !== pinned.dev || !current.isDirectory()) invalid('Source directory changed');
  }
  await checkRoot();
  if (root === target || root.startsWith(target + sep) || target.startsWith(root + sep) || root === sep) invalid('Source and vault must be separate directories');
  const selected = git && vault.project ? await openProject(vault.project) : null;
  if (selected && selected.worktree !== root) invalid('Select the configured worktree');
  const origin = selected?.root ?? root;
  if (origin === target || origin.startsWith(target + sep) || target.startsWith(origin + sep)) invalid('Source and vault must be separate directories');
  const prefix = (git ? 'git+' : '') + pathToFileURL(origin + sep).href;
  const snapshot = git ? await gitDocuments(root) : await scanDirectory(root, true).then(({ plan, contents }) => {
    if (plan.root !== root) invalid('Source directory changed');
    return { commit: null, files: plan.files.map((file, i) => ({ path: file.path, content: contents[i]! })) };
  });
  if (selected && snapshot.commit !== selected.commit) invalid('Source commit changed');
  const inventory = (await vault.sourceInventory(prefix, scope, sensitivity))
    .filter(item => selected ? item.uri.endsWith(selected.tag) : !git || !item.uri.includes('?project='));
  const known = new Map(inventory.map(item => [item.digest, item.id]));
  const missing = new Set(inventory.map(item => item.uri));
  const changes = snapshot.files.map(({ path, content }) => {
    const uri = (git ? 'git+' : '') + pathToFileURL(join(origin, path)).href + (selected?.tag ?? '');
    if (!uri.startsWith(prefix) || uri.length > 4096 || content.trim().length > config.limits.maxContentCharacters) invalid('Source exceeds vault limits');
    const digest = evidenceDigest(scope, sensitivity, uri, content.trim());
    const existed = missing.delete(uri);
    return { path, uri, content, digest, action: known.has(digest) ? 'retained' : existed ? 'changed' : 'added' };
  });
  const entries = [];
  for (const { path, uri, content, digest, action } of changes) {
    throwIfCancelled();
    await checkRoot();
    const saved = confirm && action !== 'retained' ? await vault.capture({ content, scope, sensitivity, sourceUri: uri, extract: false }) : null;
    entries.push({ path, action, evidenceId: saved?.evidenceId ?? known.get(digest) ?? null, commit: saved?.commit ?? null });
  }
  await selected?.validate();
  return { root, sourceCommit: snapshot.commit, confirm, entries, absent: [...missing].sort() };
}

export async function watchSources(vault: MemoryVault, directory: string, options: Options, intervalMs: number,
  report: (result: Awaited<ReturnType<typeof syncSources>>) => void | Promise<void>, signal?: AbortSignal): Promise<never> {
  if (signal) {
    const parent = operationSignal();
    const combined = combineSignals(parent ? [parent, signal] : [signal]);
    try { return await withOperation(combined.signal, () => watchSources(vault, directory, options, intervalMs, report)); }
    finally { combined.dispose(); }
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 86400000) invalid('Expected 1000 to 86400000 milliseconds');
  if (!directory?.trim()) invalid('An explicit directory is required');
  const requested = resolve(directory);
  const root = await realpath(requested);
  const { ino, dev } = await lstat(root);
  const selected = optionsSchema.parse(options);
  for (;;) {
    throwIfCancelled();
    const result = await runSync(vault, requested, selected, { root, ino, dev });
    if (result.root !== root) invalid('Source directory changed');
    const active = operationSignal();
    if (!active) await report(result);
    else {
      throwIfCancelled();
      let abort!: () => void;
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(cancellationError());
        active.addEventListener('abort', abort, { once: true });
      });
      try { await Promise.race([stopped, Promise.resolve().then(() => { throwIfCancelled(); return report(result); })]); }
      finally { active.removeEventListener('abort', abort); }
    }
    try { await delay(intervalMs, undefined, { signal: operationSignal() }); }
    catch (error) { throwIfCancelled(); throw error; }
  }
}
