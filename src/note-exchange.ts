import { randomUUID } from 'node:crypto';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { readBoundedFile } from './directory-import.js';
import { AgentMemoryError } from './errors.js';
import { throwIfCancelled } from './operation.js';
import { authorize } from './policy.js';
import { reviewDiff } from './review-diff.js';
import { scopes, sensitivities } from './types.js';
import { sha256 } from './utils.js';
import type { MemoryVault } from './vault.js';
import { generatedLinksMarker } from './wiki.js';
import { WikiProof, stableWikiJson } from './wiki-proof.js';
import { wikiPageId } from './wiki-schema.js';

const approval = z.string().regex(/^[a-f0-9]{64}$/).optional();
const file = z.string().min(1).max(4096).refine(value => value === value.trim() && !value.includes('\0'));
const note = z.object({ action: z.enum(['export','return']), key: z.string().min(1).max(200),
  file, approval }).strict();
const migration = z.object({ file, approval, scope: z.enum(scopes).default('user'),
  sensitivity: z.enum(sensitivities).default('internal') }).strict();
const message = z.object({ role: z.enum(['system','developer','user','assistant','tool']), content: z.string().min(1) }).strict();
const messages = z.array(message).min(1).max(10000);
const chat = z.union([messages, z.object({ messages }).strict()]);
function invalid(reason: string): never { throw new AgentMemoryError('VALIDATION_FAILED', reason); }

async function destination(vault: MemoryVault, input: string) {
  const absolute = resolve(input);
  const parent = await realpath(dirname(absolute));
  const root = await realpath(vault.root);
  const path = join(parent, basename(absolute));
  if (path === root || path.startsWith(root + sep) || !basename(path).trim()) invalid('Select a file outside the memory vault');
  return path;
}
async function publish(path: string, markdown: string) {
  const parent = dirname(path);
  const temporary = join(parent, '.memobranch-' + randomUUID() + '.tmp');
  if (await realpath(parent) !== parent) invalid('Destination changed');
  let published = false;
  let failure: unknown;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(markdown); await handle.sync(); }
    finally { await handle.close(); }
    throwIfCancelled();
    if (await realpath(parent) !== parent) invalid('Destination changed');
    await link(temporary, path);
    published = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await unlink(temporary); }
    catch (error) {
      if (!published) throw new AggregateError([failure, error], 'Note export and cleanup failed. Check ' + temporary);
      return temporary;
    }
  }
  return null;
}

async function read(path: string) {
  const bytes = await readBoundedFile(dirname(path), path);
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  if (!text.trim() || text.includes('\0')) invalid('Expected nonempty UTF-8 without NUL characters');
  return text;
}

/** Local library and CLI only. The selected file is never taken from a note. */
export async function obsidianNote(vault: MemoryVault, options: z.input<typeof note>) {
  const parsed = note.safeParse(options);
  if (!parsed.success) invalid('Invalid note selection');
  const { action, key, file, approval } = parsed.data;
  if (!/\.md$/i.test(file) || key.startsWith('legacy:')) invalid('Choose a Markdown file and a compiled Wiki page');
  const signer = new WikiProof(vault.root);
  const prepared = await vault.withReadSnapshot(async () => {
    const config = await vault.config();
    const path = await destination(vault, file);
    const page = (await vault.wikiCatalog()).find(p => p.key === key && p.id === wikiPageId(key));
    if (!page || page.sensitivity === 'secret' || page.sensitivity === 'sensitive') invalid('Page unavailable for plaintext note exchange');
    const resource = { tenantId: config.tenantId, scope: page.scope, sensitivity: page.sensitivity };
    authorize(vault.principal, 'read', resource);
    if (action === 'return') authorize(vault.principal, 'write', resource);
    const doc = await vault.get(page.id);
    const body = doc.body.split(generatedLinksMarker)[0]!.trim();
    const identity = { kind: 'obsidian-v1', vault: config.vaultId, ...resource, key, revision: page.revision,
      digest: sha256(stableWikiJson({ meta: doc.meta, body: doc.body })) };
    const header = '<!-- MemoBranch ' + await signer.sign(identity) + ' -->';
    let edited = body;
    if (action === 'return') {
      const source = (await read(path)).replaceAll('\r\n','\n');
      if (!source.startsWith(header + '\n')) invalid('Note header or Wiki revision changed. Export a fresh copy and reconcile manually');
      edited = source.slice(header.length).trim();
      if (!edited || edited === body || edited.includes(generatedLinksMarker)) invalid('Expected an edited note without generated metadata');
    } else if (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })) {
      invalid('Choose a new file. Existing notes are never overwritten');
    }
    const markdown = header + '\n\n' + edited + '\n';
    if (Buffer.byteLength(markdown) > 1_000_000 || edited.length > config.limits.maxContentCharacters) invalid('Note exceeds exchange limits');
    const token = await signer.sign({ ...identity, action, path, actor: vault.principal.id, edit: sha256(edited) });
    if (approval !== undefined && approval !== token) invalid('Review the current note and destination again');
    throwIfCancelled();
    if (typeof doc.meta.expiresAt === 'string' && Date.parse(doc.meta.expiresAt) <= Date.now()) invalid('Page expired');
    const cleanupRequired = approval && action === 'export' ? await publish(path, markdown) : null;
    return { action, path, key, cleanupRequired, revision: page.revision, ...resource, approval: token,
      before: action === 'return' ? body : '', after: edited, diff: reviewDiff(action === 'return' ? body : '', edited) };
  }, 'read');
  if (!approval) return { status: 'preview' as const, ...prepared };
  if (action === 'export') return { status: 'exported' as const, path: prepared.path, cleanupRequired: prepared.cleanupRequired };
  const result = await vault.wikiCorrect(key, prepared.after, { expectedRevision: prepared.revision });
  return { status: 'proposed' as const, ...result };
}

export async function migrateAgentFile(vault: MemoryVault, options: z.input<typeof migration>) {
  const parsed = migration.safeParse(options);
  if (!parsed.success) invalid('Invalid migration selection');
  const { scope, sensitivity, approval } = parsed.data;
  const config = await vault.config();
  const resource = { tenantId: config.tenantId, scope, sensitivity };
  authorize(vault.principal, 'read', resource);
  authorize(vault.principal, 'write', resource);
  const path = await destination(vault, parsed.data.file);
  const extension = extname(path).toLowerCase();
  if (!['.md','.markdown','.json','.jsonl'].includes(extension)) invalid('Expected Markdown or JSON conversation records');
  const text = await read(path);
  if (text.trim().length > config.limits.maxContentCharacters) invalid('Migration exceeds vault content limit');
  let count = 0;
  if (extension === '.json' || extension === '.jsonl') {
    try {
      const value = extension === '.json' ? JSON.parse(text) : text.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const data = chat.parse(value);
      const rows = Array.isArray(data) ? data : data.messages;
      if (rows.some(row => !row.content.trim() || row.content.includes('\0') || Buffer.from(row.content).toString() !== row.content)) throw new Error();
      count = rows.length;
    } catch { invalid('Expected a nonempty list of role/content messages'); }
  }
  const sourceUri = pathToFileURL(path).href;
  const payload = { kind: 'agent-migration-v1', vault: config.vaultId, actor: vault.principal.id,
    ...resource, sourceUri, digest: sha256(text), count };
  const signer = new WikiProof(vault.root);
  if (!approval) return { status: 'preview' as const, ...payload, text, approval: await signer.sign(payload) };
  await signer.verify(payload, approval);
  throwIfCancelled();
  return { status: 'captured' as const, ...await vault.capture({ content: text, sourceUri, scope, sensitivity, extract: false }) };
}
