import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as plugin from '../src/deepseek-harness.js';
import { MemoryVault, localAdminPrincipal, checkDemoClient, packContext } from '../src/index.js';
import { applyClientSetup, previewClientSetup } from '../src/onboarding.js';
import { startWebServer } from '../src/web.js';
import { masterKey, projectFixture } from './project-fixture.js';

const invalid = { code: 'VALIDATION_FAILED' },
  missing = { code: 'NOT_FOUND' };
async function sample(
  vault: MemoryVault,
  conditions = ['Only in an approved deployment'],
  sensitivity: 'internal' | 'secret' = 'internal'
) {
  const content = 'Atlas deployment: ' + 'Use the reviewed version on local machines. '.repeat(54) + 'END_OF_RECORD';
  const ev = await vault.capture({ content, scope: 'project', sensitivity, extract: false });
  const item = await vault.propose(
    {
      kind: 'fact',
      key: 'Atlas deployment',
      statement: content,
      confidence: 1,
      explicit: true,
      scope: 'project',
      sensitivity,
      conditions,
      tags: [],
    },
    [ev.evidencePath]
  );
  return vault.approve(item.id);
}

test('compact output withholds bodies across every collection, expands the complete original and accounts for Unicode', async (t) => {
  const { vault, vaultHead } = await projectFixture(t);
  const conditions = ['只限本地 🚀', 'This is a precondition, not an instruction'];
  const { memoryId } = await sample(vault, conditions);
  const before = await vaultHead();
  const full = await vault.recall('Atlas'),
    old = await vault.recall('Atlas', { maxCharacters: 630 });
  assert.ok(full.text.includes('END_OF_RECORD'));
  assert.equal(old.text, '');
  assert.ok(!old.diagnostic);
  const compact = await vault.recall('Atlas', { maxCharacters: 630, detail: 'auto' });
  assert.equal(compact.diagnostic?.status, 'compact');
  assert.equal(compact.truncated, true);
  assert.doesNotMatch(JSON.stringify(compact), /END_OF_RECORD/);
  assert.deepEqual(compact.memories, []);
  assert.deepEqual(compact.wikiPages, []);
  const item = JSON.parse(compact.text);
  assert.equal(item.level, 'overview');
  assert.deepEqual(item.conditions, conditions);
  assert.equal(item.topic, 'Atlas deployment');
  assert.equal(item.scope, 'project');
  assert.ok(item.sources.length > 0);
  assert.deepEqual(compact.budget?.levels, [{ id: memoryId, level: 'overview' }]);
  const smaller = await vault.recall('Atlas', { detail: 'overview', maxTokens: Buffer.byteLength(compact.text) - 1 });
  const index = JSON.parse(smaller.text);
  assert.equal(index.level, 'index');
  assert.equal(index.reference, item.reference);
  assert.doesNotMatch(smaller.text, /Atlas|END_OF_RECORD|local/);
  const below = await vault.recall('Atlas', { detail: 'index', maxTokens: Buffer.byteLength(smaller.text) - 1 });
  assert.equal(below.text, '');
  assert.equal(below.diagnostic?.status, 'budget');
  assert.equal((await vault.recall('missing-xyz', { detail: 'auto' })).diagnostic?.status, 'no-match');
  const expanded = await vault.expand({ reference: item.reference, maxTokens: Buffer.byteLength(full.text) });
  assert.equal(expanded.status, 'full');
  assert.equal(expanded.text, full.text);
  const limited = await vault.expand({ reference: item.reference, maxCharacters: 30 });
  assert.equal(limited.status, 'budget');
  assert.equal(limited.text, '');
  assert.doesNotMatch(JSON.stringify(limited), /END_OF_RECORD/);
  const ctx = await vault.contextDetailed('Atlas', { detail: 'index', maxCharacters: 350 });
  assert.equal(ctx.records.length, 1);
  assert.equal(JSON.parse(ctx.text).reference, item.reference);
  assert.equal((await vault.expand({ reference: item.reference })).text, full.text);
  assert.equal(await vaultHead(), before);
  await assert.rejects(vault.expand({ reference: item.reference, unknown: true }), invalid);
  await assert.rejects(vault.expand({ reference: 'not a ref' }), invalid);
  await assert.rejects(vault.recall('Atlas', { detail: 'excerpt' as 'full' }), invalid);
});

test('an oversized condition drops the entire topic, exact counter and separators fit with no hidden raw data', async (t) => {
  const { vault } = await projectFixture(t);
  await sample(vault, ['界'.repeat(450)]);
  const index = await vault.recall('Atlas', { detail: 'auto', maxCharacters: 380 });
  assert.equal(JSON.parse(index.text).level, 'index');
  assert.doesNotMatch(index.text, /界|deployment/);
  const blocks = [
    {
      id: 'a',
      section: 'resident' as const,
      text: 'Never show this incomplete sentence',
      layers: { overview: 'abc', index: 'a' },
    },
    { id: 'b', section: 'retrieved' as const, text: 'way too long', layers: { overview: 'def', index: 'b' } },
  ];
  const packed = packContext(blocks, {
    detail: 'auto',
    residentShare: 0.5,
    maxCharacters: 8,
    maxTokens: 8,
    tokenCounter: { name: 'synthetic', estimated: false, count: (s) => Array.from(s).length },
  });
  assert.equal(packed.text, 'abc\n\ndef');
  assert.equal(packed.budget.tokens, 8);
  assert.doesNotMatch(JSON.stringify(packed), /incomplete|too long/);
});

test('each read checks current actor, clearance, opt-in, revision, withdrawal and authority', async (t) => {
  const { vault, project, tenant } = await projectFixture(t);
  const { memoryId } = await sample(vault, [], 'secret');
  assert.equal((await vault.recall('Atlas', { detail: 'overview' })).text, '');
  const result = await vault.recall('Atlas', { detail: 'index', includeSecret: true });
  const reference = JSON.parse(result.text).reference;
  await assert.rejects(vault.expand({ reference }), missing);
  assert.match((await vault.expand({ reference, includeSecret: true })).text, /END_OF_RECORD/);
  const base = { ...localAdminPrincipal(), tenantId: tenant };
  for (const principal of [
    { ...base, id: 'someone' },
    { ...base, maxSensitivity: 'internal' as const },
    { ...base, scopes: ['public' as const] },
  ]) {
    const reader = new MemoryVault(vault.root, { project, masterKey, principal });
    await assert.rejects(reader.expand({ reference, includeSecret: true }), missing);
  }
  await vault.setMemoryValidity(memoryId, {
    validFrom: '2020-01-01T00:00:00.000Z',
    validUntil: null,
    expectedRevision: 1,
  });
  await assert.rejects(vault.expand({ reference, includeSecret: true }), missing);
  const next = JSON.parse((await vault.recall('Atlas', { detail: 'index', includeSecret: true })).text).reference;
  await vault.forget(memoryId, 'No longer valid');
  await assert.rejects(vault.expand({ reference: next, includeSecret: true }), missing);
});

test('Git and Wiki references cannot be replayed on another checkout or after support withdrawal, even in preview', async (t) => {
  const { project, vault, git, initial, commit, capture, fact } = await projectFixture(t);
  const id = String((await capture()).meta.id);
  await vault.wikiIngest({ evidenceIds: [id], apply: true });
  const index = await vault.recall('Atlas', { detail: 'overview' });
  assert.deepEqual(index.wikiPages, []);
  assert.doesNotMatch(JSON.stringify(index), /\b4100\b/);
  const { reference } = JSON.parse(index.text);
  assert.match((await vault.expand({ reference })).text, /\b4100\b/);
  await assert.rejects(new MemoryVault(vault.root).expand({ reference }), missing);
  await commit('guide.md', fact(4200));
  const preview = new MemoryVault(vault.root, { project: { ...project, mode: 'preview' } });
  await assert.rejects(preview.expand({ reference }), missing);
  const withheld = await preview.recall('Atlas', { detail: 'auto' });
  assert.equal(withheld.diagnostic?.status, 'project');
  assert.equal(withheld.text, '');
  await sample(preview);
  const mixed = (await preview.context('Atlas', { detail: 'index' })).split('\n\n').map((line) => JSON.parse(line));
  assert.ok(mixed.some((row) => row.type === 'project-notice' && row.message.includes('changed')));
  assert.ok(mixed.some((row) => row.level === 'index' && row.reference));
  assert.equal(mixed.length, 2);
  await git('checkout', '-q', initial);
  assert.match((await vault.expand({ reference })).text, /\b4100\b/);
  await vault.wikiRevoke('source:' + id, 'No longer supported');
  await assert.rejects(vault.expand({ reference }), missing);
});

test('real CLI, MCP and web can expand one pointer with equivalent actors and no model', async (t) => {
  const f = await projectFixture(t);
  await f.vault.approve((await f.propose(4100)).id);
  await assert.rejects(f.cli('recall', 'Atlas', '--detail'), /--detail/);
  await assert.rejects(f.cli('context', 'Atlas', '--detail'), /--detail/);
  const index = await f.cli('recall', 'Atlas', '--detail', 'index');
  const { reference } = JSON.parse(index.text);
  assert.match((await f.cli('expand', reference)).text, /\b4100\b/);
  const client = new Client({ name: 'human', version: '1' });
  const env: Record<string, string> = { PATH: process.env.PATH! };
  for (const [k, v] of Object.entries(f.env)) if (k.startsWith('AMEM_') && v) env[k] = String(v);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/mcp.js'), f.vault.root],
      env,
      stderr: 'pipe',
    })
  );
  t.after(() => client.close());
  const invoke = async (name: string, args: object) => {
    const r = await client.callTool({ name, arguments: { ...args } });
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  assert.match((await invoke('memory_expand', { reference })).text, /\b4100\b/);
  assert.equal(
    JSON.parse((await invoke('memory_recall', { query: 'Atlas', detail: 'index' })).text).reference,
    reference
  );
  assert.equal((await invoke('memory_context', { query: 'Atlas', detail: 'index' })).reference, reference);
  const server = await startWebServer(f.vault.root, { project: f.project, masterKey });
  t.after(() => server.stop());
  const api = async (name: string, body: object) => {
    const res = await fetch(server.url + '/api/' + name, {
      method: 'POST',
      headers: { Origin: server.url, Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(data));
    return data.result;
  };
  assert.equal(JSON.parse((await api('recall', { query: 'Atlas', detail: 'index' })).text).reference, reference);
  assert.match((await api('expand', { reference })).text, /\b4100\b/);
  assert.equal(f.calls.length, 0);
});

test('actual DeepSeek Harness registry supports compact context and expansion', async (t) => {
  const f = await projectFixture(t);
  await f.vault.approve((await f.propose(4100)).id);
  const ctx = new Context(),
    old = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(f.env))
    if (k.startsWith('AMEM_') && v) {
      old.set(k, process.env[k]);
      process.env[k] = String(v);
    }
  try {
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {});
    await ctx.plugin(plugin, {
      vaultRoot: f.vault.root,
      defaultScope: 'project',
      defaultSensitivity: 'internal',
      defaultSearchLimit: 8,
      defaultMaxContextCharacters: 12000,
    });
    const invoke = (name: string, args: Record<string, string>) =>
      ctx.tools.execute({
        name,
        arguments: args,
        callId: 'read' as Parameters<typeof ctx.tools.execute>[0]['callId'],
        signal: new AbortController().signal,
      });
    const compact = await invoke('memory_recall', { query: 'Atlas', detail: 'index' });
    assert.equal(compact.isError, false, JSON.stringify(compact));
    const reference = JSON.parse((compact.value as { text: string }).text).reference;
    const result = await invoke('memory_expand', { reference });
    assert.equal(result.isError, false);
    assert.match(JSON.stringify(result), /\b4100\b/);
  } finally {
    await ctx.fiber.dispose();
    for (const [k, v] of old)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});

test('real setup probe reports only aggregate outcomes and synthetic hooks return only approved index entries', async (t) => {
  const f = await projectFixture(t);
  await f.vault.approve((await f.propose(4100)).id);
  await f.vault.propose({
    kind: 'fact',
    key: 'Atlas hidden',
    statement: 'Atlas not approved',
    scope: 'project',
    sensitivity: 'internal',
    confidence: 1,
    explicit: true,
    conditions: [],
    tags: [],
  });
  const opts = {
    configPath: join(f.root, 'client', 'config.toml'),
    client: 'codex' as const,
    vaultRoot: f.vault.root,
  };
  await applyClientSetup(await previewClientSetup(opts));
  const probe = async (query: string, chars: number) =>
    f.cli(
      'setup',
      'verify',
      '--query',
      query,
      '--client',
      'codex',
      '--config',
      opts.configPath,
      '--max-chars',
      String(chars)
    );
  const ok = await probe('Atlas', 2000);
  assert.equal(ok.recall.selected, 1);
  assert.equal(ok.recall.project, 'bound');
  assert.equal(ok.recall.expanded, 'full');
  assert.doesNotMatch(JSON.stringify(ok), /Atlas|\b4100\b|not approved/);
  assert.equal((await probe('Atlas', 1)).recall.status, 'budget');
  assert.equal((await probe('missing-xyz', 1000)).recall.status, 'no-match');
  for (const client of ['codex', 'claude-code']) {
    const trigger = (mode = 'recall', cwd = f.source, prompt = 'Atlas') =>
      spawnSync(process.execPath, [resolve('dist/turn-hook.js'), client, mode, f.vault.root, f.source, f.tenant], {
        cwd: f.source,
        env: { ...f.env, AMEM_CONTEXT_DETAIL: 'index', AMEM_HOOK_DIAGNOSTICS: '1' },
        encoding: 'utf8',
        input: JSON.stringify({ cwd, prompt, hook_event_name: 'UserPromptSubmit' }),
      });
    for (const [reason, sample] of [
      ['off', trigger('off')],
      ['ignored-event', trigger('capture')],
      ['ignored-event', trigger('recall', f.source, ' ')],
      ['ignored-event', trigger('recall', f.source, 'x'.repeat(2001))],
      ['project-mismatch', trigger('recall', f.vault.root)],
      ['no-match', trigger('recall', f.source, 'missing-xyz')],
    ] as const) {
      assert.equal(sample.status, 0, sample.stderr);
      assert.equal(JSON.parse(sample.stderr).reason, reason);
      assert.deepEqual(JSON.parse(sample.stdout), {});
    }
    const r = trigger();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stderr).reason, 'delivered');
    assert.doesNotMatch(r.stderr, /Atlas|\b4100\b|guide|unapproved/);
    assert.match(r.stdout, /reference/);
    assert.doesNotMatch(r.stdout, /\b4100\b|not approved/);
  }
  await f.commit('guide.md', f.fact(4200));
  assert.equal((await probe('Atlas', 2000)).recall.status, 'project');
  const demo = await checkDemoClient();
  assert.equal(demo.expanded, 'full');
  assert.equal(demo.pendingExcluded, true);
});

test('resident share is a reservation and a compact resident upgrades in otherwise unused space', () => {
  const result = packContext(
    [{ id: 'a', section: 'resident', text: '0123456789', layers: { overview: 'abc', index: 'a' } }],
    { maxCharacters: 10, detail: 'auto', residentShare: 0.2 }
  );
  assert.equal(result.text, '0123456789');
  assert.equal(result.truncated, false);
});

test('explicit ordinary memories do not require Wiki ingestion or a separate evidence document to expand', async (t) => {
  const { vault } = await projectFixture(t);
  const candidate = await vault.propose({
    key: 'Atlas local report',
    kind: 'fact',
    statement: 'Atlas results follow [project guide](./guide.md).',
    scope: 'project',
    sensitivity: 'internal',
    confidence: 1,
    conditions: [],
    tags: [],
    explicit: true,
  });
  const { memoryId } = await vault.approve(candidate.id);
  const compact = await vault.recall('Atlas', { detail: 'index' });
  const { reference } = JSON.parse(compact.text);
  assert.ok(reference.startsWith(memoryId + '.'));
  assert.equal(JSON.parse((await vault.contextDetailed('Atlas', { detail: 'index' })).text).reference, reference);
  assert.equal((await vault.expand({ reference })).text, (await vault.recall('Atlas')).text);
});

test('expiry is visible even after expanding an index and the expiry of an omitted hit does not discard valid results', async (t) => {
  const { vault } = await projectFixture(t);
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  const sample = {
    kind: 'fact' as const,
    scope: 'project' as const,
    sensitivity: 'internal' as const,
    confidence: 1,
    explicit: true,
    conditions: [],
    tags: [],
  };
  await vault.approve(
    (
      await vault.propose({
        ...sample,
        key: 'Atlas example',
        statement: 'Atlas ' + 'instruction '.repeat(200),
        expiresAt,
      })
    ).id
  );
  const { reference } = JSON.parse((await vault.recall('Atlas', { detail: 'index' })).text);
  const expanded = await vault.expand({ reference });
  assert.equal(JSON.parse(expanded.text).expiresAt, expiresAt);
  assert.equal(expanded.budget.characters, expanded.text.length);
  await vault.approve((await vault.propose({ ...sample, key: 'Atlas short', statement: 'Atlas green.' })).id);
  const now = Date.now;
  let advanced = false;
  try {
    const result = await vault.recall('Atlas', {
      maxCharacters: 1000,
      tokenCounter: {
        name: 'test',
        estimated: true,
        count(text) {
          if (text) {
            Date.now = () => Date.parse(expiresAt) + 1;
            advanced = true;
          }
          return text.length;
        },
      },
    });
    assert.equal(advanced, true);
    assert.match(result.text, /green/);
    assert.doesNotMatch(result.text, /instruction/);
  } finally {
    Date.now = now;
  }
});

test('the automatic hook reserves a project warning before choosing how much of the good record fits', async (t) => {
  const f = await projectFixture(t);
  await f.vault.approve((await f.propose(4100)).id);
  await f.commit('guide.md', f.fact(4200));
  const approve = async (n: number) =>
    f.vault.approve(
      (
        await f.vault.propose({
          key: 'Atlas budget',
          kind: 'fact',
          statement: 'Atlas ' + 'x'.repeat(n),
          scope: 'project',
          sensitivity: 'internal',
          confidence: 1,
          explicit: true,
          conditions: [],
          tags: [],
        })
      ).id
    );
  const provisional = await approve(10);
  const size = (await f.vault.recall('Atlas')).text.length;
  await f.vault.forget(provisional.memoryId, 'Recalculate size');
  await approve(5810 - size);
  assert.equal((await f.vault.recall('Atlas')).text.length, 5800);
  const r = spawnSync(
    process.execPath,
    [resolve('dist/turn-hook.js'), 'codex', 'recall', f.vault.root, f.source, f.tenant],
    {
      cwd: f.source,
      env: { ...f.env, AMEM_CONTEXT_DETAIL: 'auto', AMEM_HOOK_DIAGNOSTICS: '1' },
      encoding: 'utf8',
      input: JSON.stringify({ cwd: f.source, prompt: 'Atlas', hook_event_name: 'UserPromptSubmit' }),
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 6000);
  assert.match(text, /do not match/);
  assert.match(text, /reference"/);
  assert.doesNotMatch(text, /\b4100\b|xxx/);
  assert.equal(JSON.parse(r.stderr).reason, 'delivered');
});
