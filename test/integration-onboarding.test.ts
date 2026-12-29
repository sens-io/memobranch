import assert from 'node:assert/strict';
import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { mock, test } from 'node:test';
import { runIntegrationSetup } from '../src/integration-cli.js';
import { applyClientSetup, previewClientSetup, removeClientSetup, verifyClientSetup } from '../src/onboarding.js';
import { principalFromEnv } from '../src/policy.js';
import { sha256 } from '../src/utils.js';
import { MemoryVault } from '../src/vault.js';

async function fixture(run: (options: { client: 'claude-code'; configPath: string; vaultRoot: string }, scratch: string) => Promise<void>) {
  await mkdir(join(process.cwd(), '.scratch'), { recursive: true });
  const scratch = await mkdtemp(join(process.cwd(), '.scratch', 'onboarding-test-'));
  try {
    const vaultRoot = join(scratch, 'vault');
    await new MemoryVault(vaultRoot).initialize('setup-test');
    await run({ client: 'claude-code', configPath: join(scratch, 'client', '.mcp.json'), vaultRoot }, scratch);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

test('Codex keeps a separator before settings appended directly after installation', async () => fixture(async (base, dir) => {
  const configPath = join(dir, 'config.toml');
  const options = { ...base, client: 'codex' as const, configPath };
  await writeFile(configPath, 'model = "example"');
  await applyClientSetup(await previewClientSetup(options));
  await writeFile(configPath, '[features]\nexample = true\n', { flag: 'a' });
  await removeClientSetup(await previewClientSetup(options));
  assert.equal(await readFile(configPath, 'utf8'), 'model = "example"\n[features]\nexample = true\n');
}));

test('Codex preserves TOML comments and refuses an edited managed block', async () => fixture(async (base, dir) => {
  const configPath = join(dir, 'config.toml');
  const options = { ...base, client: 'codex' as const, configPath };
  const before = '# keep\n[mcp_servers.other]\ncommand = "other"';
  await writeFile(configPath, before);
  await applyClientSetup(await previewClientSetup(options));
  assert.equal((await verifyClientSetup(options)).connected, true);
  const installed = await readFile(configPath, 'utf8');
  assert.match(installed, /\[mcp_servers\.memobranch\.env\]/);
  await writeFile(configPath, installed.replace('# End MemoBranch', '# Edited'));
  await assert.rejects(removeClientSetup(await previewClientSetup(options)), /block changed/);
  const after = '\n[features]\nexample = false\n';
  await writeFile(configPath, installed + after);
  await removeClientSetup(await previewClientSetup(options));
  assert.equal(await readFile(configPath, 'utf8'), before + after);
  await writeFile(configPath, '[mcp_servers.memobranch]\ncommand = "other"');
  await assert.rejects(previewClientSetup(options), /will not be overwritten/);
}));

test('OpenClaw removes only its own empty containers', async () => fixture(async (base, dir) => {
  const configPath = join(dir, 'openclaw.json');
  const options = { ...base, client: 'openclaw' as const, configPath };
  for (const initial of [{}, { mcp: {} }, { mcp: { servers: {} } }]) {
    await writeFile(configPath, JSON.stringify(initial));
    const { revision } = await applyClientSetup(await previewClientSetup(options));
    await removeClientSetup({ ...options, expectedRevision: revision });
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), initial);
  }
  await writeFile(configPath, '{}');
  await applyClientSetup(await previewClientSetup(options));
  const edited = JSON.parse(await readFile(configPath, 'utf8'));
  edited.mcp.servers.other = { command: 'other' };
  await writeFile(configPath, JSON.stringify(edited));
  await removeClientSetup(await previewClientSetup(options));
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), { mcp: { servers: { other: { command: 'other' } } } });
}));

test('OpenClaw uses nested servers and preserves other settings', async () => fixture(async (base, dir) => {
  const configPath = join(dir, 'openclaw.json');
  const options = { ...base, client: 'openclaw' as const, configPath };
  for (const mcp of [null, { servers: [] }, { servers: { $include: 'other.json' } }]) {
    await writeFile(configPath, JSON.stringify({ mcp }));
    await assert.rejects(previewClientSetup(options));
  }
  const initial = { agents: {}, mcp: { servers: { docs: { command: 'other' } } } };
  await writeFile(configPath, JSON.stringify(initial));
  const plan = await previewClientSetup(options);
  const { revision } = await applyClientSetup(plan);
  const installed = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(installed.mcpServers, undefined);
  const entry = installed.mcp.servers.memobranch;
  assert.equal(entry.transport, 'stdio');
  assert.equal(entry.type, undefined);
  assert.equal(entry.env.AMEM_ACTOR_ID, 'openclaw');
  assert.equal((await verifyClientSetup(options)).connected, true);
  await assert.rejects(removeClientSetup({ ...base, configPath, expectedRevision: revision }), /ownership/);
  await removeClientSetup({ ...options, expectedRevision: revision });
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), initial);
}));

test('Cursor preserves other servers, verifies real MCP and refuses cross-client removal', async () => fixture(async (base, dir) => {
  const configPath = join(dir, '.cursor', 'mcp.json');
  const options = { ...base, client: 'cursor' as const, configPath };
  await mkdir(join(dir, '.cursor'));
  const initial = { mcpServers: { other: { command: 'other' } } };
  await writeFile(configPath, JSON.stringify(initial));
  const plan = await previewClientSetup(options);
  assert.equal(plan.entry.env.AMEM_ACTOR_ID, 'cursor');
  assert.equal(plan.entry.env.AMEM_PERMISSIONS, 'read');
  const { revision } = await applyClientSetup(plan);
  assert.equal((await verifyClientSetup(options)).connected, true);
  await assert.rejects(removeClientSetup({ ...base, configPath, expectedRevision: revision }), /ownership/);
  await removeClientSetup({ ...options, expectedRevision: revision });
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), initial);
}));

test('preview is side-effect-free and a fresh launch uses a tenant-bound read-only principal', async () => fixture(async (options) => {
  const plan = await previewClientSetup(options);
  assert.equal(plan.expectedRevision, 'missing');
  assert.equal(plan.change, 'add');
  assert.equal(existsSync(join(options.configPath, '..')), false);
  assert.equal(plan.entry.env.AMEM_PERMISSIONS, 'read');
  assert.doesNotMatch(JSON.stringify(plan.entry), /AMEM_MASTER_KEY|AMEM_LLM_API_KEY|OPENAI_API_KEY/);
  assert.doesNotMatch(plan.entry.env.AMEM_PERMISSIONS, /review|admin/);
  assert.deepEqual(Object.keys(plan.entry.env).sort(), [
    'AMEM_ACTOR_ID', 'AMEM_ACTOR_NAME', 'AMEM_ALLOWED_SCOPES', 'AMEM_MAX_SENSITIVITY',
    'AMEM_PERMISSIONS', 'AMEM_TENANT_ID', 'AMEM_VAULT',
  ]);
  const principal = principalFromEnv(plan.entry.env);
  assert.deepEqual(principal.permissions, ['read']);
  assert.equal((await new MemoryVault(options.vaultRoot, { principal }).config()).tenantId, plan.entry.env.AMEM_TENANT_ID);
  await assert.rejects(runIntegrationSetup('apply', options), /preview first/);
  const applied = await applyClientSetup(plan);
  assert.equal(applied.applied, true);
  assert.equal(applied.backupPath, null);
  assert.equal((await stat(options.configPath)).mode & 0o777, 0o600);
  const verification = await verifyClientSetup(options);
  assert.equal(verification.connected, true);
  assert.equal(verification.automaticMemory, false);
  assert.equal((await applyClientSetup(await previewClientSetup(options))).applied, false);
}));

test('apply preserves unrelated settings, backs up exact bytes, and remove preserves later unrelated edits', async () => fixture(async (options) => {
  await mkdir(join(options.configPath, '..'), { recursive: true });
  const original = '{ "custom": {"value":42}, "mcpServers":{"other":{"command":"existing"}} }\n';
  await writeFile(options.configPath, original);
  const plan = await previewClientSetup({ ...options, permissions: 'read,write' });
  const applied = await applyClientSetup(plan);
  assert.ok(applied.backupPath);
  assert.equal(await readFile(applied.backupPath, 'utf8'), original);
  assert.equal((await stat(applied.backupPath)).mode & 0o777, 0o600);
  const current = JSON.parse(await readFile(options.configPath, 'utf8'));
  assert.deepEqual(current.mcpServers.other, { command: 'existing' });
  assert.deepEqual(current.custom, { value: 42 });
  assert.equal(current.mcpServers.memobranch.env.AMEM_PERMISSIONS, 'read,write');
  current.custom.later = true;
  await writeFile(options.configPath, JSON.stringify(current));
  await assert.rejects(removeClientSetup(options), /expected-revision/);
  await assert.rejects(removeClientSetup({ ...options, expectedRevision: plan.expectedRevision }), /changed/);
  assert.equal((await removeClientSetup({ ...options, expectedRevision: sha256(await readFile(options.configPath, 'utf8')) })).removed, true);
  const removed = JSON.parse(await readFile(options.configPath, 'utf8'));
  assert.deepEqual(removed.mcpServers, { other: { command: 'existing' } });
  assert.deepEqual(removed.custom, { value: 42, later: true });
  assert.equal((await removeClientSetup(options)).removed, false);
  assert.equal(existsSync(applied.backupPath), true, 'uninstall retains recoverable original bytes');
}));

test('revision changes and concurrent apply cannot overwrite another change', async () => fixture(async (options) => {
  const stale = await previewClientSetup(options);
  await mkdir(join(options.configPath, '..'), { recursive: true });
  await writeFile(options.configPath, '{"new":true}');
  await assert.rejects(applyClientSetup(stale), /changed/);
  const plan = await previewClientSetup(options);
  const results = await Promise.allSettled([applyClientSetup(plan), applyClientSetup(plan)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(JSON.parse(await readFile(options.configPath, 'utf8')).new, true);
  const files = await readdir(join(options.configPath, '..'));
  assert.equal(files.filter((file) => file.startsWith('.mcp.json.memobranch-backup-')).length, 1);
}));

test('setup never overwrites a conflicting server, adopts an existing entry, or removes a changed owned entry', async () => fixture(async (options) => {
  await mkdir(join(options.configPath, '..'), { recursive: true });
  await writeFile(options.configPath, '{"mcpServers":{"memobranch":{"command":"someone-else"}}}');
  await assert.rejects(previewClientSetup(options), /will not be overwritten/);
  const unchanged = await readFile(options.configPath, 'utf8');
  assert.equal((await removeClientSetup(options)).removed, false);
  assert.equal(await readFile(options.configPath, 'utf8'), unchanged);
  await rm(options.configPath);
  const plan = await previewClientSetup(options);
  await writeFile(options.configPath, JSON.stringify({ mcpServers: { memobranch: plan.entry } }));
  assert.equal((await applyClientSetup(await previewClientSetup(options))).applied, false);
  assert.equal((await removeClientSetup(options)).removed, false, 'matching pre-existing entry has no ownership record');
  await rm(options.configPath);
  await applyClientSetup(await previewClientSetup(options));
  const changed = JSON.parse(await readFile(options.configPath, 'utf8'));
  changed.mcpServers.memobranch.env.AMEM_ALLOWED_SCOPES = 'user';
  await writeFile(options.configPath, JSON.stringify(changed));
  await assert.rejects(removeClientSetup({ ...options, expectedRevision: sha256(await readFile(options.configPath, 'utf8')) }), /was changed/);
  assert.deepEqual(JSON.parse(await readFile(options.configPath, 'utf8')), changed);
}));

test('invalid JSON, non-object structure, symlinks, excessive config, and forged elevated plans fail closed', async () => fixture(async (options, scratch) => {
  await mkdir(join(options.configPath, '..'), { recursive: true });
  for (const content of ['{', '[]', '{"mcpServers":false}', 'x'.repeat(1_048_577)]) {
    await writeFile(options.configPath, content);
    await assert.rejects(previewClientSetup(options));
    assert.equal(await readFile(options.configPath, 'utf8'), content);
  }
  await rm(options.configPath);
  const target = join(scratch, 'other.json');
  await writeFile(target, '{}');
  await symlink(target, options.configPath);
  await assert.rejects(previewClientSetup(options), /symbolic links/);
  assert.equal(await readFile(target, 'utf8'), '{}');
  await rm(options.configPath);
  const plan = await previewClientSetup(options);
  plan.entry.env.AMEM_PERMISSIONS = 'admin';
  await assert.rejects(applyClientSetup(plan), /permissions/);
  assert.equal(existsSync(options.configPath), false);
}));

test('apply rejects oversized rendered output before backup, ownership, or installation and preserves original bytes', async () => fixture(async (options) => {
  await mkdir(join(options.configPath, '..'), { recursive: true });
  for (const value of [
    { settings: Array(200_000).fill(0) },
    { settings: Array(100_000).fill(0), label: '界'.repeat(140_000) },
  ]) {
    const original = JSON.stringify(value);
    const expanded = JSON.stringify(value, null, 2);
    assert.ok(Buffer.byteLength(original) < 1_048_576);
    assert.ok(Buffer.byteLength(expanded) > 1_048_576);
    if ('label' in value) assert.ok(expanded.length < 1_048_576, 'output limit counts UTF-8 bytes, not characters');
    await writeFile(options.configPath, original);
    const plan = await previewClientSetup(options);
    await assert.rejects(applyClientSetup(plan), /would exceed the 1 MiB limit/);
    assert.equal(await readFile(options.configPath, 'utf8'), original);
    assert.equal(existsSync(`${options.configPath}.memobranch-state.json`), false);
    assert.equal(JSON.parse(await readFile(options.configPath, 'utf8')).mcpServers, undefined);
    const files = await readdir(join(options.configPath, '..'));
    assert.equal(files.some((name) => name.startsWith('.mcp.json.memobranch-backup-')), false);
    assert.equal(files.some((name) => name.startsWith('.mcp.json.memobranch-tmp-')), false);
  }
}));

test('remove refuses oversized rendered output while retaining the current entry and ownership record', async () => fixture(async (options) => {
  const plan = await previewClientSetup(options);
  const applied = await applyClientSetup(plan);
  const current = JSON.parse(await readFile(options.configPath, 'utf8'));
  current.settings = Array(200_000).fill(0);
  const original = JSON.stringify(current);
  assert.ok(Buffer.byteLength(original) < 1_048_576);
  await writeFile(options.configPath, original);
  const state = await readFile(applied.statePath, 'utf8');
  await assert.rejects(removeClientSetup({ ...options, expectedRevision: sha256(original) }), /would exceed the 1 MiB limit/);
  assert.equal(await readFile(options.configPath, 'utf8'), original);
  assert.equal(await readFile(applied.statePath, 'utf8'), state);
  assert.deepEqual(JSON.parse(await readFile(options.configPath, 'utf8')).mcpServers.memobranch, plan.entry);
}));

test('verification waits for child close and escalates termination on protocol, output and process errors', async () => fixture(async (options) => {
  await applyClientSetup(await previewClientSetup(options));
  for (const failure of ['protocol', 'output', 'process', 'timeout'] as const) {
    const fake = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const signals: Array<NodeJS.Signals | undefined> = [];
    let closed = false;
    let requestSeen = false;
    Object.assign(fake, {
      stdin, stdout, stderr,
      kill(signal?: NodeJS.Signals) {
        signals.push(signal);
        if (signal === 'SIGKILL') queueMicrotask(() => {
          closed = true;
          stdin.destroy(); stdout.destroy(); stderr.destroy();
          fake.emit('close', null, 'SIGKILL');
        });
        return true;
      },
      unref() {},
    });
    stdin.on('data', () => {
      if (requestSeen) return;
      requestSeen = true;
      queueMicrotask(() => {
        if (failure === 'protocol') stdout.write('invalid-json\n');
        else if (failure === 'output') stderr.write(Buffer.alloc(1_048_577));
        else if (failure === 'process') fake.emit('error', new Error('private provider details'));
      });
    });
    const spawn = mock.method(childProcess, 'spawn', () => fake as unknown as ChildProcessWithoutNullStreams);
    // Speed up only the protocol deadline; exercise real cleanup timers and
    // require the returned promise to wait for the child close notification.
    const originalTimeout = globalThis.setTimeout;
    const timeout = mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      originalTimeout(callback, delay === 8_000 ? 10 : delay, ...args)) as typeof setTimeout);
    syncBuiltinESMExports();
    try {
      await assert.rejects(verifyClientSetup(options), (error: Error) => {
        assert.equal(closed, true, `${failure}: verification must wait for the child to close`);
        assert.doesNotMatch(error.message, /private provider details/);
        return failure === 'protocol' ? /invalid protocol/.test(error.message)
          : failure === 'output' ? /output exceeded/.test(error.message)
          : failure === 'timeout' ? /timed out/.test(error.message)
          : /Could not start/.test(error.message);
      });
      assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    } finally {
      timeout.mock.restore();
      spawn.mock.restore();
      syncBuiltinESMExports();
      stdin.destroy(); stdout.destroy(); stderr.destroy();
    }
  }
}));
