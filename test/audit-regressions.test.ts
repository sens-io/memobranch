import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, test } from 'node:test';
import { AgentMemoryError, redactSecrets } from '../src/errors.js';
import { OperationsTelemetry } from '../src/audit.js';
import { evidenceDigest, legacyEvidenceDigest } from '../src/evidence.js';
import { LlmClient } from '../src/llm.js';
import { MaintenanceService } from '../src/maintenance.js';
import { parseMarkdown, serializeMarkdown } from '../src/markdown.js';
import type { Principal } from '../src/policy.js';
import type { ProposedMemory, Scope, Sensitivity } from '../src/types.js';
import { MemoryVault } from '../src/vault.js';
import { VaultTransaction } from '../src/transaction.js';
import { sha256, withFileLock } from '../src/utils.js';

const roots: string[] = [];
const masterKey = '51'.repeat(32);
const exec = promisify(execFile);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshVault(options: ConstructorParameters<typeof MemoryVault>[1] = {}): Promise<MemoryVault> {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-audit-'));
  roots.push(root);
  const vault = new MemoryVault(root, options);
  await vault.initialize('audit-regression');
  return vault;
}

function principal(tenantId: string, overrides: Partial<Principal> = {}): Principal {
  return {
    id: 'limited',
    name: 'Limited principal',
    permissions: ['read'],
    scopes: ['user'],
    maxSensitivity: 'public',
    tenantId,
    ...overrides,
  };
}

test('context, get, and history enforce principal scope, sensitivity, and tenant', async () => {
  const admin = await freshVault();
  const config = await admin.config();
  const proposed = await admin.propose({
    kind: 'fact', key: 'restricted context', statement: 'CONTEXT_SCOPE_LEAK_CANARY', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await admin.consolidate();

  const limited = new MemoryVault(admin.root, { principal: principal(config.tenantId) });
  assert.doesNotMatch(await limited.context('CONTEXT_SCOPE_LEAK_CANARY'), /CONTEXT_SCOPE_LEAK_CANARY/);

  const otherTenant = new MemoryVault(admin.root, {
    principal: principal('another-tenant', { scopes: ['user', 'project', 'team', 'public'], maxSensitivity: 'secret' }),
  });
  const memory = await admin.get((await admin.search('CONTEXT_SCOPE_LEAK_CANARY'))[0]!.id);
  await assert.rejects(otherTenant.get(String(memory.meta.id)), authorizationDenied);
  await assert.rejects(otherTenant.history(), authorizationDenied);
  assert.ok(proposed.id);
});

test('non-admin principals without a tenant fail closed while local admins remain usable', async () => {
  const admin = await freshVault();
  const unbound: Principal = {
    id: 'unbound', name: 'Unbound reader', permissions: ['read'], scopes: ['user', 'project', 'team', 'public'], maxSensitivity: 'secret',
  };
  const limited = new MemoryVault(admin.root, { principal: unbound });
  await assert.rejects(limited.config(), authorizationDenied);
  await assert.rejects(limited.search('anything'), authorizationDenied);
  await assert.rejects(limited.history(), authorizationDenied);
  assert.equal((await admin.config()).version, 2);

  const newRoot = await mkdtemp(join(tmpdir(), 'memobranch-unbound-init-'));
  roots.push(newRoot);
  const unboundMaintainer = new MemoryVault(newRoot, { principal: { ...unbound, permissions: ['maintain'] } });
  await assert.rejects(unboundMaintainer.initialize('denied'), authorizationDenied);
  assert.equal(existsSync(join(newRoot, 'agent-memory.json')), false);
});

test('runtime keys and journals are ignored by an enclosing Git repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-outer-git-'));
  roots.push(root);
  await exec('git', ['init'], { cwd: root });
  await writeFile(join(root, '.gitignore'), '# Existing project rules\n.env.local\n');
  const vault = new MemoryVault(root, { masterKey });
  await vault.initialize('outer-git');
  const ignore = await readFile(join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /# Existing project rules/);
  assert.match(ignore, /^\.amem\/$/m);
  assert.equal((await exec('git', ['status', '--porcelain', '--', '.amem'], { cwd: root })).stdout, '');
});

class DowngradingLlm extends LlmClient {
  override async extractMemories(_content: string, _defaults: { scope: Scope; sensitivity: Sensitivity }): Promise<ProposedMemory[]> {
    return [{
      kind: 'fact', key: 'classified', statement: 'CLASSIFIED_PAYLOAD_91C2', scope: 'public', sensitivity: 'public',
      confidence: 1, explicit: true, conditions: [], tags: [],
    }];
  }
}

class RecordingEmbeddingLlm extends LlmClient {
  readonly embeddingCalls: string[][] = [];

  override canEmbed(): boolean {
    return true;
  }

  override async embed(inputs: string[]): Promise<number[][]> {
    this.embeddingCalls.push([...inputs]);
    return inputs.map(() => [1, 0]);
  }
}

test('evidence provenance prevents an LLM from broadening scope or lowering sensitivity', async () => {
  const vault = await freshVault({ masterKey, llm: new DowngradingLlm() });
  const result = await vault.capture({
    content: 'CLASSIFIED_PAYLOAD_91C2', scope: 'team', sensitivity: 'secret', extract: true,
  });
  const candidate = await vault.get(result.candidates[0]!.id);
  assert.equal(candidate.meta.scope, 'team');
  assert.equal(candidate.meta.sensitivity, 'secret');
  const raw = await readFile(join(vault.root, result.candidates[0]!.path), 'utf8');
  assert.doesNotMatch(raw, /CLASSIFIED_PAYLOAD_91C2/);
  const gitMatch = await vault.git.run(['grep', '-n', 'CLASSIFIED_PAYLOAD_91C2', 'HEAD'], { allowFailure: true });
  assert.equal(gitMatch, '');
});

test('limited writers cannot erase other scopes from generated projections', async () => {
  const admin = await freshVault();
  const config = await admin.config();
  await admin.propose({
    kind: 'fact', key: 'project resident', statement: 'PROJECT_RESIDENT_CANARY', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await admin.consolidate();
  assert.match(await readFile(join(admin.root, 'MEMORY.md'), 'utf8'), /PROJECT_RESIDENT_CANARY/);

  const writer = new MemoryVault(admin.root, {
    principal: principal(config.tenantId, { permissions: ['read', 'write'], maxSensitivity: 'internal' }),
  });
  await writer.capture({ content: 'ordinary user evidence', scope: 'user', sensitivity: 'internal' });
  assert.match(await readFile(join(admin.root, 'MEMORY.md'), 'utf8'), /PROJECT_RESIDENT_CANARY/);
  assert.equal(existsSync(join(admin.root, 'agent-memory.json')), true);
});

test('an old lock owned by a live process is never stolen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-lock-audit-'));
  roots.push(root);
  const lock = join(root, 'write.lock');
  const handle = await open(lock, 'wx');
  await handle.writeFile(`${process.pid}\n2000-01-01T00:00:00.000Z\n`);
  await handle.close();
  await assert.rejects(withFileLock(lock, async () => undefined, 75), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'LOCK_TIMEOUT');
});

test('concurrent stale-lock observers never overlap critical sections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-lock-race-audit-'));
  roots.push(root);
  const lock = join(root, 'write.lock');
  const critical = join(root, 'critical');
  const violations = join(root, 'violations');
  await writeFile(lock, `${JSON.stringify({ version: 1, pid: 2147483647, ownerToken: 'dead', createdAt: '2000-01-01T00:00:00.000Z' })}\n`);
  const worker = fileURLToPath(new URL('./fixtures/lock-worker.ts', import.meta.url));
  const start = String(Date.now() + 750);
  await Promise.all(Array.from({ length: 12 }, () => exec(process.execPath, ['--import', 'tsx', worker, lock, critical, violations, start])));
  assert.equal(existsSync(violations), false);
});

test('concurrent initialization is serialized and idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-init-audit-'));
  roots.push(root);
  const [first, second] = await Promise.all([new MemoryVault(root).initialize('concurrent'), new MemoryVault(root).initialize('concurrent')]);
  assert.deepEqual([first.created, second.created].sort(), [false, true]);
});

test('erasure failure makes no success commit and a durable intent can recover', async () => {
  const vault = await freshVault({ masterKey });
  await vault.propose({
    kind: 'fact', key: 'erasure target', statement: 'ERASURE_HISTORY_CANARY', scope: 'project',
    sensitivity: 'secret', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const memory = (await vault.search('ERASURE_HISTORY_CANARY', { includeSecret: true }))[0]!;
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  const originalErase = vault.encryption.erase.bind(vault.encryption);
  vault.encryption.erase = async () => { throw new Error('simulated key-store failure'); };
  await assert.rejects(vault.erase(memory.id, 'test failure ordering'), /simulated key-store failure/);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(await vault.encryption.hasKey(memory.id), true);
  const audit = await readFile(join(vault.root, '.amem', 'audit.jsonl'), 'utf8');
  const eraseEvents = audit.trim().split('\n').map((line) => JSON.parse(line) as { operation: string; outcome: string }).filter((event) => event.operation === 'erase');
  assert.equal(eraseEvents.at(-1)?.outcome, 'error');

  vault.encryption.erase = originalErase;
  const intentPath = join(vault.root, '.amem', 'erasures', `${memory.id}.json`);
  const legacyIntent = JSON.parse(await readFile(intentPath, 'utf8')) as Record<string, unknown>;
  delete legacyIntent.reasonSha256;
  await writeFile(intentPath, `${JSON.stringify(legacyIntent, null, 2)}\n`);
  await vault.recover();
  assert.equal(await vault.encryption.hasKey(memory.id), false);
  assert.equal((await vault.search('ERASURE_HISTORY_CANARY', { includeSecret: true })).length, 0);
  await assert.rejects(vault.get(memory.id), (error: unknown) => error instanceof AgentMemoryError && error.code === 'NOT_FOUND');
  const tombstone = parseMarkdown<Record<string, unknown>>(await readFile(join(vault.root, memory.path), 'utf8'));
  assert.equal(tombstone.meta.reasonRecorded, false);
  assert.equal(tombstone.meta.reasonSha256, undefined);
});

test('successful erasure commits only a digest of the normalized reason', async () => {
  const vault = await freshVault({ masterKey });
  await vault.propose({
    kind: 'fact', key: 'digest erasure target', statement: 'ERASURE_DIGEST_PAYLOAD_994A', scope: 'project',
    sensitivity: 'secret', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const memory = (await vault.search('ERASURE_DIGEST_PAYLOAD_994A', { includeSecret: true }))[0]!;
  const reason = '  legal deletion request 2026-09  ';
  await vault.erase('digest erasure target', reason);
  const raw = await readFile(join(vault.root, memory.path), 'utf8');
  const tombstone = parseMarkdown<Record<string, unknown>>(raw);
  assert.equal(tombstone.meta.reasonRecorded, true);
  assert.equal(tombstone.meta.reasonSha256, sha256(reason.trim()));
  assert.doesNotMatch(raw, /legal deletion request 2026-09/);
  const audit = await readFile(join(vault.root, '.amem', 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(audit, /digest erasure target|legal deletion request 2026-09/);
});

test('index metadata tampering is unhealthy and cannot lower canonical authorization', async () => {
  const admin = await freshVault();
  const config = await admin.config();
  await admin.propose({
    kind: 'fact', key: 'indexed restriction', statement: 'INDEX_AUTH_CANARY', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await admin.consolidate();
  const indexPath = join(admin.root, '.amem', 'search-index.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8')) as { documents: Array<Record<string, unknown>> };
  index.documents[0]!.scope = 'user';
  index.documents[0]!.sensitivity = 'public';
  await writeFile(indexPath, `${JSON.stringify(index)}\n`);
  assert.equal((await admin.doctor()).index?.healthy, false);

  const limited = new MemoryVault(admin.root, { principal: principal(config.tenantId) });
  assert.equal((await limited.search('INDEX_AUTH_CANARY')).length, 0);
});

test('a long-lived search cache observes revocation completed by another process', async () => {
  const longLived = await freshVault();
  await longLived.propose({
    kind: 'fact', key: 'cross process revocation', statement: 'CROSS_PROCESS_REVOCATION_77C1', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await longLived.consolidate();
  const warmed = await longLived.search('CROSS_PROCESS_REVOCATION_77C1');
  assert.equal(warmed.length, 1);

  const secondProcess = new MemoryVault(longLived.root);
  await secondProcess.forget(warmed[0]!.id, 'revoked by another process');
  assert.equal((await longLived.search('CROSS_PROCESS_REVOCATION_77C1')).length, 0);
});

test('cached search fails closed after canonical clearance changes or a post-commit refresh failure', async () => {
  const admin = await freshVault();
  await admin.propose({
    kind: 'fact', key: 'stale authorization policy', statement: 'STALE_AUTHORIZATION_CANARY_7341', scope: 'public',
    sensitivity: 'public', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await admin.consolidate();
  const config = await admin.config();
  const reader = new MemoryVault(admin.root, {
    principal: principal(config.tenantId, { scopes: ['public'], maxSensitivity: 'public' }),
  });
  const initial = await reader.search('STALE_AUTHORIZATION_CANARY_7341');
  assert.equal(initial.length, 1);
  const path = join(admin.root, initial[0]!.path);
  const canonical = parseMarkdown<Record<string, unknown>>(await readFile(path, 'utf8'));
  canonical.meta.sensitivity = 'internal';
  await writeFile(path, serializeMarkdown(canonical.meta, canonical.body));
  await admin.git.commit('manual: raise canonical sensitivity', { id: 'operator', name: 'Operator' }, ['wiki']);
  assert.equal((await reader.search('STALE_AUTHORIZATION_CANARY_7341')).length, 0);

  const revocation = await admin.propose({
    kind: 'fact', key: 'revocation policy', statement: 'REVOKED_INDEX_CANARY_6207', scope: 'public',
    sensitivity: 'public', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await admin.consolidate();
  const warmed = await admin.search('REVOKED_INDEX_CANARY_6207');
  assert.equal(warmed.length, 1);
  const originalReindex = admin.reindex.bind(admin);
  admin.reindex = async () => { throw new Error('simulated durable index write failure'); };
  const forgotten = await admin.forget(warmed[0]!.id, 'third-party revocation regression');
  admin.reindex = originalReindex;
  assert.ok(forgotten.commit);
  assert.equal((await admin.search('REVOKED_INDEX_CANARY_6207')).length, 0);
  assert.ok(revocation.id);
});

test('effective encryption policy protects every configured sensitivity', async () => {
  const vault = await freshVault({ masterKey });
  const configPath = join(vault.root, 'agent-memory.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as { policy: { requireEncryptionFor: string[] } };
  config.policy.requireEncryptionFor = ['internal', 'sensitive', 'secret'];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const captured = await vault.capture({ content: 'INTERNAL_ENCRYPTION_CANARY_2984', scope: 'project', sensitivity: 'internal' });
  const evidenceRaw = await readFile(join(vault.root, captured.evidencePath), 'utf8');
  assert.doesNotMatch(evidenceRaw, /INTERNAL_ENCRYPTION_CANARY_2984/);
  assert.equal(parseMarkdown<Record<string, unknown>>(evidenceRaw).meta.encrypted, 'aes-256-gcm');
  const candidate = await vault.propose({
    kind: 'fact', key: 'internal encrypted key', statement: 'INTERNAL_MEMORY_CANARY_2984', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const memory = (await vault.search('INTERNAL_MEMORY_CANARY_2984'))[0]!;
  const memoryRaw = await readFile(join(vault.root, memory.path), 'utf8');
  assert.doesNotMatch(memoryRaw, /INTERNAL_MEMORY_CANARY_2984|internal encrypted key/i);
  assert.match(memory.path, /\/mem-[a-f0-9]{12}\.md$/);
  assert.doesNotMatch(await readFile(join(vault.root, 'MEMORY.md'), 'utf8'), /INTERNAL_MEMORY_CANARY_2984/);
  assert.doesNotMatch(await readFile(join(vault.root, 'INDEX.md'), 'utf8'), /INTERNAL_MEMORY_CANARY_2984|internal encrypted key/i);
  assert.ok(candidate.id);
  assert.equal(await vault.encryption.hasKey(memory.id), true);
  await vault.erase(memory.id, 'configured internal erasure');
  assert.equal(await vault.encryption.hasKey(memory.id), false);
  assert.equal((await vault.search('INTERNAL_MEMORY_CANARY_2984')).length, 0);
  const tombstoneRaw = await readFile(join(vault.root, memory.path), 'utf8');
  const tombstoneOuter = parseMarkdown<Record<string, unknown>>(tombstoneRaw);
  assert.equal(tombstoneOuter.meta.encrypted, 'aes-256-gcm');
  assert.equal(tombstoneOuter.meta.keyRef, `tombstone:${memory.id}`);
  assert.equal((await vault.doctor()).healthy, true);

  const journal = await VaultTransaction.begin(
    vault.root,
    vault.git,
    vault.principal,
    'test: configured policy journal',
    masterKey,
    ['internal', 'sensitive', 'secret'],
  );
  const journalCanary = 'INTERNAL_JOURNAL_CANARY_7139';
  await journal.write('wiki/project/fact/journal-policy.md', serializeMarkdown({ sensitivity: 'internal' }, journalCanary));
  const journalNames = await readdir(join(vault.root, '.amem', 'transactions'));
  assert.equal(journalNames.length, 1);
  const journalRaw = await readFile(join(vault.root, '.amem', 'transactions', journalNames[0]!), 'utf8');
  assert.doesNotMatch(journalRaw, /INTERNAL_JOURNAL_CANARY_7139/);
  assert.match(journalRaw, /aes-256-gcm/);
  await journal.rollback();

  const noKey = await freshVault();
  const noKeyConfigPath = join(noKey.root, 'agent-memory.json');
  const noKeyConfig = JSON.parse(await readFile(noKeyConfigPath, 'utf8')) as { policy: { requireEncryptionFor: string[] } };
  noKeyConfig.policy.requireEncryptionFor = ['internal', 'sensitive', 'secret'];
  await writeFile(noKeyConfigPath, `${JSON.stringify(noKeyConfig, null, 2)}\n`);
  await assert.rejects(
    noKey.capture({ content: 'must not persist', scope: 'project', sensitivity: 'internal' }),
    (error: unknown) => error instanceof AgentMemoryError && error.code === 'ENCRYPTION_KEY_UNAVAILABLE',
  );
});

test('encrypted documents never enter embedding requests after policy changes', async () => {
  const llm = new RecordingEmbeddingLlm();
  const vault = await freshVault({ masterKey, llm });
  const configPath = join(vault.root, 'agent-memory.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as {
    policy: { requireEncryptionFor: string[] };
    index: { embeddingModel: string | null };
  };
  config.policy.requireEncryptionFor = ['internal', 'sensitive', 'secret'];
  config.index.embeddingModel = 'recording-test-model';
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  await vault.propose({
    kind: 'fact', key: 'encrypted semantic record', statement: 'EMBEDDING_PLAINTEXT_LEAK_CANARY_5216', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();

  config.policy.requireEncryptionFor = ['sensitive', 'secret'];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  llm.embeddingCalls.length = 0;
  const result = await vault.searchDetailed('encrypted semantic record', { semantic: true });
  assert.equal(result.hits.length, 1);
  assert.equal(result.semanticStatus, 'ready');
  assert.equal(llm.embeddingCalls.length, 1);
  assert.deepEqual(llm.embeddingCalls[0], ['encrypted semantic record']);
  assert.doesNotMatch(llm.embeddingCalls.flat().join('\n'), /EMBEDDING_PLAINTEXT_LEAK_CANARY_5216/);
});

test('revoked encrypted memories cannot displace active search results', async () => {
  const vault = await freshVault({ masterKey });
  const term = 'EPHEMERAL_RANKING_CANARY_8254';
  await vault.propose({
    kind: 'fact', key: 'active encrypted result', statement: `${term} active`, scope: 'project',
    sensitivity: 'secret', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const active = (await vault.search(term, { includeSecret: true }))[0]!;
  for (let index = 0; index < 3; index += 1) {
    await vault.propose({
      kind: 'fact', key: `revoked encrypted result ${index}`,
      statement: `${term} ${term} ${term} revoked ${index}`,
      scope: 'project', sensitivity: 'secret', confidence: 1, explicit: true, conditions: [], tags: [],
    });
    await vault.consolidate();
    const revoked = (await vault.search(`revoked ${index}`, { includeSecret: true }))[0]!;
    await vault.forget(revoked.id, 'ranking regression fixture');
  }
  const hits = await vault.search(term, { includeSecret: true, limit: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.id, active.id);
});

test('migration can encrypt existing plaintext after the encryption policy expands', async () => {
  const vault = await freshVault({ masterKey });
  const captured = await vault.capture({
    content: 'POLICY_EXPANSION_MIGRATION_CANARY_4038', scope: 'project', sensitivity: 'internal',
  });
  const before = await readFile(join(vault.root, captured.evidencePath), 'utf8');
  assert.match(before, /POLICY_EXPANSION_MIGRATION_CANARY_4038/);

  const configPath = join(vault.root, 'agent-memory.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as { policy: { requireEncryptionFor: string[] } };
  config.policy.requireEncryptionFor = ['internal', 'sensitive', 'secret'];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  await vault.git.commit('config: expand encryption policy', vault.principal, ['agent-memory.json']);

  const migrated = await vault.migrate();
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.encrypted, 1);
  const after = await readFile(join(vault.root, captured.evidencePath), 'utf8');
  assert.doesNotMatch(after, /POLICY_EXPANSION_MIGRATION_CANARY_4038/);
  assert.equal(parseMarkdown<Record<string, unknown>>(after).meta.encrypted, 'aes-256-gcm');
  assert.equal((await vault.doctor()).healthy, true);
});

test('complete managed schemas reject malformed canonical memories', async () => {
  const vault = await freshVault();
  const directory = join(vault.root, 'wiki', 'public', 'fact');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'injected.md'), serializeMarkdown(
    { id: 'mem-injected', type: 'memory', key: 'injected', kind: 'fact', scope: 'public', sensitivity: 'public', status: 'active' },
    '# Injected\n\nINVALID_SCHEMA_CANARY_1138',
  ));
  await writeFile(join(vault.root, 'candidates', 'injected.md'), serializeMarkdown(
    { id: 'cand-injected', type: 'memory-candidate', key: 'injected', kind: 'fact', scope: 'public', sensitivity: 'public', status: 'pending' },
    '# Candidate\n\nMissing required candidate fields.',
  ));
  await writeFile(join(directory, 'erased.md'), serializeMarkdown(
    { id: 'mem-erased', type: 'memory-erased', scope: 'public', sensitivity: 'internal', status: 'revoked', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), erasedAt: new Date().toISOString(), reasonRecorded: true },
    '# Erased memory\n\nMissing the required reason commitment.',
  ));
  await vault.git.commit('remote-like: inject malformed documents', { id: 'remote', name: 'Remote' }, ['candidates', 'wiki']);
  await vault.reindex(false);
  const report = await vault.doctor();
  assert.equal(report.healthy, false);
  assert.match(report.documents?.errors.join('\n') ?? '', /Invalid managed document schema/);
  assert.equal(report.documents?.errors.length, 3);
  await assert.rejects(
    (vault as unknown as { validateManagedState(): Promise<void> }).validateManagedState(),
    (error: unknown) => error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT',
  );
  assert.equal((await vault.search('INVALID_SCHEMA_CANARY_1138')).length, 0);
});

test('metadata references and managed document identities are validated across files', async () => {
  const vault = await freshVault();
  const timestamp = new Date().toISOString();
  const candidatePath = join(vault.root, 'candidates', 'forged-procedure.md');
  await writeFile(candidatePath, serializeMarkdown({
    id: 'cand-forged-procedure', type: 'memory-candidate', createdAt: timestamp, updatedAt: timestamp,
    kind: 'procedure', key: 'forged procedure', scope: 'team', sensitivity: 'internal', confidence: 1,
    explicit: false, status: 'pending', evidence: ['evidence/missing-one.md', 'evidence/missing-two.md'],
    conditions: [], tags: [], conflictsWith: [],
  }, '# Candidate: forged procedure\n\nNever auto-promote this.'));
  await vault.git.commit('remote-like: add forged procedure', { id: 'remote', name: 'Remote' }, ['candidates']);
  const report = await vault.doctor();
  assert.equal(report.healthy, false);
  assert.match(report.documents?.errors.join('\n') ?? '', /evidence reference is missing or invalid/);
  await assert.rejects(vault.consolidate(), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'VALIDATION_FAILED');

  await rm(candidatePath);
  await vault.git.commit('test: remove forged procedure', vault.principal, ['candidates']);
  await vault.propose({
    kind: 'fact', key: 'duplicate identity source', statement: 'DUPLICATE_ID_CANARY_1904', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const source = (await vault.search('DUPLICATE_ID_CANARY_1904'))[0]!;
  const duplicatePath = join(vault.root, 'wiki', 'project', 'fact', 'duplicate-copy.md');
  await writeFile(duplicatePath, await readFile(join(vault.root, source.path), 'utf8'));
  await vault.git.commit('remote-like: duplicate canonical identity', { id: 'remote', name: 'Remote' }, ['wiki']);
  const duplicateReport = await vault.doctor();
  assert.equal(duplicateReport.healthy, false);
  assert.match(duplicateReport.documents?.errors.join('\n') ?? '', /Duplicate managed document id/);
});

test('explicit migration upgrades legacy evidence without changing its identity or path', async () => {
  const vault = await freshVault();
  const content = 'LEGACY_EVIDENCE_CANARY_8852';
  const scope = 'project';
  const sensitivity = 'internal';
  const sourceUri = '';
  const legacySha256 = legacyEvidenceDigest(scope, sourceUri, content);
  const id = `ev-${legacySha256.slice(0, 12)}`;
  const path = `evidence/2026/01/01/legacy-${id}.md`;
  await mkdir(join(vault.root, 'evidence', '2026', '01', '01'), { recursive: true });
  await writeFile(join(vault.root, path), serializeMarkdown({
    id, type: 'evidence', createdAt: new Date().toISOString(), actor: 'old-version', scope,
    sensitivity, sha256: legacySha256, immutable: true,
  }, `# Evidence ${id}\n\n${content}`));
  await vault.git.commit('old-version: capture evidence', { id: 'old-version', name: 'Old version' }, ['evidence']);
  assert.equal((await vault.doctor()).healthy, false);

  const migrated = await vault.migrate();
  assert.equal(migrated.evidenceDigests, 1);
  assert.ok(migrated.commit);
  const document = parseMarkdown<Record<string, unknown>>(await readFile(join(vault.root, path), 'utf8'));
  assert.equal(document.meta.id, id);
  assert.equal(document.meta.digestVersion, 2);
  assert.equal(document.meta.legacySha256, legacySha256);
  assert.equal(document.meta.sha256, evidenceDigest(scope, sensitivity, sourceUri, content));
  assert.equal((await vault.get(id)).path, path);
  assert.equal((await vault.doctor()).healthy, true);
});

test('only the maintenance lease owner can release a live lease', async () => {
  const vault = await freshVault();
  const owner = new MaintenanceService(vault);
  const handle = await owner.start({ port: 0 });
  try {
    const leasePath = join(vault.root, '.amem', 'service.json');
    const before = await readFile(leasePath, 'utf8');
    const unrelated = new MaintenanceService(new MemoryVault(vault.root));
    await unrelated.stop();
    assert.equal(await readFile(leasePath, 'utf8'), before);
    const duplicate = new MaintenanceService(new MemoryVault(vault.root));
    await assert.rejects(
      duplicate.start({ port: 0 }),
      (error: unknown) => error instanceof AgentMemoryError && error.code === 'LOCK_TIMEOUT',
    );
  } finally {
    await handle.stop();
  }

  const racers = [
    new MaintenanceService(new MemoryVault(vault.root)),
    new MaintenanceService(new MemoryVault(vault.root)),
  ];
  const starts = await Promise.allSettled(racers.map((service) => service.start({ port: 0 })));
  assert.equal(starts.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = starts.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.ok(rejected?.reason instanceof AgentMemoryError && rejected.reason.code === 'LOCK_TIMEOUT');
  for (const result of starts) if (result.status === 'fulfilled') await result.value.stop();

  const failedStartup = new MaintenanceService(new MemoryVault(vault.root));
  const startupInternals = failedStartup as unknown as { updateLease(state: { host: string; port: number }): Promise<void> };
  startupInternals.updateLease = async () => { throw new Error('simulated lease publication failure'); };
  await assert.rejects(failedStartup.start({ port: 0 }), /simulated lease publication failure/);
  const afterFailure = new MaintenanceService(new MemoryVault(vault.root));
  const afterFailureHandle = await afterFailure.start({ port: 0 });
  await afterFailureHandle.stop();
});

test('damaged metrics survive concurrent updates and committed writes until repaired', async () => {
  const vault = await freshVault();
  const { telemetry } = vault;
  const valid = { version: 1, counters: { operations_capture_success: 8 }, gauges: { index_documents: 2 } };
  for (const damaged of [
    '{broken',
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, counters: [] }),
    JSON.stringify({ ...valid, counters: { operations_capture_success: -1 } }),
    JSON.stringify({ ...valid, gauges: [] }),
    JSON.stringify({ ...valid, gauges: { index_documents: 'missing' } }),
  ]) {
    await writeFile(telemetry.metricsPath, damaged);
    await Promise.all([telemetry.increment('operations_capture_success'), telemetry.gauge('index_documents', 3)]);
    assert.equal(await readFile(telemetry.metricsPath, 'utf8'), damaged);
    await assert.rejects(telemetry.usage(), /Usage unavailable/);
    assert.equal(await telemetry.prometheus(), '');
  }

  const invalidUtf8 = Buffer.from(JSON.stringify(valid));
  invalidUtf8[invalidUtf8.indexOf('capture')] = 0xff;
  await writeFile(telemetry.metricsPath, invalidUtf8);
  const capture = await vault.capture({ content: 'Capture with damaged metrics', scope: 'project', sensitivity: 'internal', extract: false });
  assert.ok(existsSync(join(vault.root, capture.evidencePath)));
  assert.deepEqual(await readFile(telemetry.metricsPath), invalidUtf8);
  assert.match(await readFile(telemetry.auditPath, 'utf8'), /"operation":"capture","outcome":"success"/);
  await assert.rejects(telemetry.usage(), /Usage unavailable/);

  await writeFile(telemetry.metricsPath, JSON.stringify(valid));
  await Promise.all([telemetry.increment('operations_capture_success'), telemetry.gauge('index_documents', 3)]);
  assert.equal((await telemetry.usage()).rows.find(row => row.operation === 'capture')?.success, 9);
  assert.match(await telemetry.prometheus(), /agent_memory_index_documents 3/);
  await telemetry.increment('operations_capture_success', Number.MAX_SAFE_INTEGER);
  await telemetry.increment('operations_capture_success', NaN);
  assert.equal((await telemetry.usage()).rows.find(row => row.operation === 'capture')?.success, 9);
});

test('concurrent metrics and audit writes preserve every accepted update', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-telemetry-audit-'));
  roots.push(root);
  const telemetry = new OperationsTelemetry(root);
  await Promise.all(Array.from({ length: 100 }, () => telemetry.increment('concurrent')));
  const metrics = JSON.parse(await readFile(join(root, '.amem', 'metrics.json'), 'utf8')) as { counters: Record<string, number> };
  assert.equal(metrics.counters.concurrent, 100);

  await Promise.all(Array.from({ length: 25 }, (_, index) => telemetry.record({
    operation: 'parallel_audit', outcome: 'success', principalId: `worker-${index}`,
  })));
  const events = (await readFile(join(root, '.amem', 'audit.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(events.length, 25);
  assert.equal(new Set(events.map((line) => JSON.parse(line).principalId)).size, 25);

  const unavailableTelemetry = new OperationsTelemetry(root);
  unavailableTelemetry.record = async () => { throw new Error('simulated telemetry outage'); };
  assert.equal(await unavailableTelemetry.operation('committed_action', principal('tenant'), async () => 'committed'), 'committed');
  const actionFailure = new Error('action failed');
  await assert.rejects(unavailableTelemetry.operation('failed_action', principal('tenant'), async () => { throw actionFailure; }), actionFailure);
});

test('evidence hash changes make health fail and cannot be swept into another commit', async () => {
  const vault = await freshVault();
  const captured = await vault.capture({ content: 'ORIGINAL_EVIDENCE_C82A', scope: 'project', sensitivity: 'internal' });
  const path = join(vault.root, captured.evidencePath);
  await writeFile(path, (await readFile(path, 'utf8')).replace('ORIGINAL_EVIDENCE_C82A', 'TAMPERED_EVIDENCE_C82A'));
  const report = await vault.doctor();
  assert.equal(report.healthy, false);
  assert.equal(report.evidence?.healthy, false);
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(vault.propose({
    kind: 'fact', key: 'unrelated', statement: 'unrelated proposal', scope: 'project', sensitivity: 'internal',
    confidence: 1, explicit: true, conditions: [], tags: [],
  }), (error: unknown) => error instanceof AgentMemoryError && error.code === 'VALIDATION_FAILED');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
});

test('evidence sensitivity downgrade fails integrity and cannot become publicly searchable', async () => {
  const admin = await freshVault();
  const config = await admin.config();
  const captured = await admin.capture({ content: 'EVIDENCE_DOWNGRADE_CANARY_38B1', scope: 'user', sensitivity: 'internal' });
  const absolute = join(admin.root, captured.evidencePath);
  await writeFile(absolute, (await readFile(absolute, 'utf8')).replace('sensitivity: internal', 'sensitivity: public'));
  await admin.git.commit('audit: simulate unauthorized evidence downgrade', admin.principal, [captured.evidencePath]);
  const report = await admin.doctor();
  assert.equal(report.healthy, false);
  assert.equal(report.evidence?.healthy, false);

  const publicReader = new MemoryVault(admin.root, { principal: principal(config.tenantId) });
  assert.equal((await publicReader.search('EVIDENCE_DOWNGRADE_CANARY_38B1', { includeEvidence: true })).length, 0);
  await assert.rejects(publicReader.get(captured.evidenceId), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'VALIDATION_FAILED');
});

test('plaintext confidential documents are unhealthy and rejected during remote synchronization', async () => {
  const local = await freshVault();
  const plaintextPath = 'wiki/project/fact/plaintext-secret.md';
  await mkdir(join(local.root, 'wiki', 'project', 'fact'), { recursive: true });
  await writeFile(join(local.root, plaintextPath), serializeMarkdown({
    id: 'mem-plaintext-secret', type: 'memory', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    validatedAt: new Date().toISOString(), kind: 'fact', key: 'plaintext secret', scope: 'project', sensitivity: 'secret',
    confidence: 1, status: 'active', evidence: [], conditions: [], tags: [], revision: 1,
  }, '# Plaintext secret\n\nPLAINTEXT_SECRET_CANARY_76E4'));
  const localReport = await local.doctor();
  assert.equal(localReport.healthy, false);
  assert.equal(localReport.documents?.healthy, false);

  const { vault, clone } = await remoteFixture();
  const remotePath = join(clone, plaintextPath);
  await mkdir(join(clone, 'wiki', 'project', 'fact'), { recursive: true });
  await writeFile(remotePath, await readFile(join(local.root, plaintextPath), 'utf8'));
  await exec('git', ['add', plaintextPath], { cwd: clone });
  await exec('git', ['commit', '-m', 'remote: add plaintext secret'], { cwd: clone });
  await exec('git', ['push', 'origin', 'main'], { cwd: clone });
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(vault.sync({ push: false }), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(existsSync(join(vault.root, plaintextPath)), false);
});

test('remote synchronization cannot modify or delete committed evidence', async () => {
  const { vault, clone } = await remoteFixture();
  const captured = await vault.capture({ content: 'REMOTE_IMMUTABLE_EVIDENCE_922F', scope: 'project', sensitivity: 'internal' });
  await vault.sync({ push: true });
  await exec('git', ['pull', '--ff-only'], { cwd: clone });
  const evidencePath = join(clone, captured.evidencePath);
  await writeFile(evidencePath, (await readFile(evidencePath, 'utf8')).replace('sensitivity: internal', 'sensitivity: public'));
  await exec('git', ['add', captured.evidencePath], { cwd: clone });
  await exec('git', ['commit', '-m', 'remote: rewrite evidence metadata'], { cwd: clone });
  await exec('git', ['push', 'origin', 'main'], { cwd: clone });
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(vault.sync({ push: false }), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.match(await readFile(join(vault.root, captured.evidencePath), 'utf8'), /sensitivity: internal/);
});

test('remote synchronization rejects symbolic links in managed vault paths', async () => {
  const { vault, clone } = await remoteFixture();
  const outside = join(tmpdir(), `memobranch-symlink-target-${Date.now()}`);
  roots.push(outside);
  await writeFile(outside, 'OUTSIDE_SYMLINK_CANARY_9335');
  const linkPath = join(clone, 'wiki', 'project', 'fact', 'linked.md');
  await mkdir(join(clone, 'wiki', 'project', 'fact'), { recursive: true });
  await symlink(outside, linkPath);
  await exec('git', ['add', 'wiki/project/fact/linked.md'], { cwd: clone });
  await exec('git', ['commit', '-m', 'remote: add managed symlink'], { cwd: clone });
  await exec('git', ['push', 'origin', 'main'], { cwd: clone });
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(vault.sync({ push: false }), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(existsSync(join(vault.root, 'wiki', 'project', 'fact', 'linked.md')), false);
  assert.equal(await readFile(outside, 'utf8'), 'OUTSIDE_SYMLINK_CANARY_9335');
});

test('secret logical keys remain absent from Git paths, content, and visible history subjects', async () => {
  const vault = await freshVault({ masterKey });
  const config = await vault.config();
  const secretKey = 'SECRET_KEY_GIT_CANARY_4FD2';
  await vault.propose({
    kind: 'fact', key: secretKey, statement: 'SECRET_GIT_PAYLOAD_1B94', scope: 'project', sensitivity: 'secret',
    confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const paths = await vault.git.run(['ls-tree', '-r', '--name-only', 'HEAD']);
  const subjects = await vault.git.run(['log', '--format=%s']);
  const content = await vault.git.run(['grep', '-n', secretKey, 'HEAD'], { allowFailure: true });
  assert.doesNotMatch(paths.toLowerCase(), /secret-key-git-canary-4fd2/);
  assert.doesNotMatch(subjects, new RegExp(secretKey));
  assert.equal(content, '');

  const publicReader = new MemoryVault(vault.root, { principal: principal(config.tenantId) });
  const history = await publicReader.history();
  assert.ok(history.length > 0);
  assert.ok(history.every((entry) => entry.subject === '[redacted]'));
});

test('conflicts are excluded from ordinary retrieval and rejection restores the prior fact', async () => {
  const vault = await freshVault();
  await vault.propose({
    kind: 'fact', key: 'conflict lifecycle', statement: 'ORIGINAL_CONFLICT_VALUE', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const replacement = await vault.propose({
    kind: 'fact', key: 'conflict lifecycle', statement: 'REPLACEMENT_CONFLICT_VALUE', scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  assert.equal((await vault.search('ORIGINAL_CONFLICT_VALUE')).length, 0);
  await vault.reject(replacement.id, 'replacement was incorrect');
  assert.equal((await vault.doctor()).conflicts.length, 0);
  assert.equal((await vault.search('ORIGINAL_CONFLICT_VALUE')).length, 1);
});

test('explicit procedures still require the configured evidence threshold', async () => {
  const vault = await freshVault();
  const candidate = await vault.propose({
    kind: 'procedure', key: 'unsafe shortcut', statement: 'Deploy without evidence.', scope: 'team',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [],
  });
  assert.deepEqual((await vault.consolidate()).deferred, [candidate.id]);
});

test('credential-bearing URL variants are rejected before config or Git changes', async () => {
  const vault = await freshVault();
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  for (const url of [
    'https://example.test/repo.git?X-Amz-Signature=SECRET123',
    'https://example.test/repo.git#credential=SECRET123',
    'ghp_SECRET123@example.test:org/repo.git',
  ]) {
    await assert.rejects(vault.configureRemote({ name: 'origin', url, branch: 'main', push: false }), remoteInvalid);
  }
  assert.equal((await vault.config()).remote, null);
  assert.equal(await vault.git.getRemoteUrl('origin'), null);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(redactSecrets('ghp_1234567890 github_pat_1234567890 glpat-1234567890 sk-proj-1234567890'),
    '[redacted-token] [redacted-token] [redacted-token] [redacted-token]');
});

test('failed remote configuration restores Git and tracked configuration together', async () => {
  const vault = await freshVault();
  const remote = await mkdtemp(join(tmpdir(), 'memobranch-config-remote-'));
  roots.push(remote);
  await exec('git', ['init', '--bare', '--initial-branch=main', remote]);
  const configure = vault.git.configureRemote.bind(vault.git);
  vault.git.configureRemote = async (name, url) => {
    await configure(name, url);
    throw new Error('simulated post-config failure');
  };
  await assert.rejects(vault.configureRemote({ name: 'origin', url: remote, branch: 'main', push: false }), /simulated post-config failure/);
  vault.git.configureRemote = configure;
  assert.equal((await vault.config()).remote, null);
  assert.equal(await vault.git.getRemoteUrl('origin'), null);
});

test('invalid remote fast-forward is rolled back to the exact pre-sync revision', async () => {
  const { vault, remote, clone } = await remoteFixture();
  await mkdir(join(clone, 'wiki', 'project', 'fact'), { recursive: true });
  await writeFile(join(clone, 'wiki', 'project', 'fact', 'malformed.md'), '---\nid: malformed\ntype: memory\n---\n# malformed\n');
  await exec('git', ['add', 'wiki/project/fact/malformed.md'], { cwd: clone });
  await exec('git', ['commit', '-m', 'remote: malformed state'], { cwd: clone });
  await exec('git', ['push', 'origin', 'main'], { cwd: clone });
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  await assert.rejects(vault.sync({ push: false }), (error: unknown) => error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(existsSync(join(vault.root, 'wiki', 'project', 'fact', 'malformed.md')), false);
  assert.ok(remote);
});

test('push failure after a remote pull restores local history and managed files', async () => {
  const { vault, clone } = await remoteFixture();
  await writeFile(join(clone, 'log.md'), `${await readFile(join(clone, 'log.md'), 'utf8')}\nREMOTE_PUSH_FAILURE_CANARY\n`);
  await exec('git', ['add', 'log.md'], { cwd: clone });
  await exec('git', ['commit', '-m', 'remote: update before push failure'], { cwd: clone });
  await exec('git', ['push', 'origin', 'main'], { cwd: clone });
  await vault.git.run(['remote', 'set-url', '--add', '--push', 'origin', join(tmpdir(), `missing-push-${Date.now()}`)]);
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  const log = await readFile(join(vault.root, 'log.md'), 'utf8');
  await assert.rejects(vault.sync({ push: true }), (error: unknown) => error instanceof AgentMemoryError && error.code === 'REMOTE_TRANSPORT');
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  assert.equal(await readFile(join(vault.root, 'log.md'), 'utf8'), log);
});

test('a failure after a successful push never rolls local history behind the remote', async () => {
  const { vault, remote } = await remoteFixture();
  await vault.capture({ content: 'POST_PUSH_FAILURE_CANARY_6372', scope: 'project', sensitivity: 'internal' });
  const pushedHead = await vault.git.run(['rev-parse', 'HEAD']);
  const remoteStatus = vault.git.remoteStatus.bind(vault.git);
  let statusCalls = 0;
  vault.git.remoteStatus = async (...args) => {
    statusCalls += 1;
    if (statusCalls === 2) throw new AgentMemoryError('REMOTE_TRANSPORT', 'simulated post-push status failure');
    return remoteStatus(...args);
  };
  await assert.rejects(vault.sync({ push: true }), (error: unknown) =>
    error instanceof AgentMemoryError && error.code === 'REMOTE_TRANSPORT');
  vault.git.remoteStatus = remoteStatus;
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), pushedHead);
  assert.equal((await exec('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'])).stdout.trim(), pushedHead);
});

test('health endpoint returns unavailable when doctor reports an unhealthy vault', async () => {
  const vault = await freshVault();
  await vault.propose({
    kind: 'fact', key: 'health conflict', statement: 'HEALTH_VALUE_ONE', scope: 'project', sensitivity: 'internal',
    confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  await vault.propose({
    kind: 'fact', key: 'health conflict', statement: 'HEALTH_VALUE_TWO', scope: 'project', sensitivity: 'internal',
    confidence: 1, explicit: true, conditions: [], tags: [],
  });
  await vault.consolidate();
  const service = new MaintenanceService(vault);
  const handle = await service.start({ port: 0 });
  try {
    const response = await fetch(`http://${handle.host}:${handle.port}/healthz`);
    assert.equal(response.status, 503);
    assert.equal((await response.json() as { status: string }).status, 'unavailable');
  } finally {
    await handle.stop();
  }
});

async function remoteFixture(): Promise<{ vault: MemoryVault; remote: string; clone: string }> {
  const remote = await mkdtemp(join(tmpdir(), 'memobranch-audit-remote-'));
  roots.push(remote);
  await exec('git', ['init', '--bare', remote]);
  const vault = await freshVault();
  await vault.configureRemote({ name: 'origin', url: remote, branch: 'main', push: false });
  await vault.sync({ push: true });
  const cloneParent = await mkdtemp(join(tmpdir(), 'memobranch-audit-clone-'));
  roots.push(cloneParent);
  const clone = join(cloneParent, 'clone');
  await exec('git', ['clone', '--branch', 'main', remote, clone]);
  await exec('git', ['config', 'user.name', 'Audit remote'], { cwd: clone });
  await exec('git', ['config', 'user.email', 'audit@example.test'], { cwd: clone });
  return { vault, remote, clone };
}

function authorizationDenied(error: unknown): boolean {
  return error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED';
}

function remoteInvalid(error: unknown): boolean {
  return error instanceof AgentMemoryError && error.code === 'REMOTE_INVALID';
}
