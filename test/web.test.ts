import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { Script, createContext, runInContext } from 'node:vm';
import { test, type TestContext } from 'node:test';
import { LlmClient } from '../src/llm.js';
import { MemoryVault } from '../src/vault.js';
import { startWebServer, type WebHandle } from '../src/web.js';
import { webScript } from '../src/web-ui.js';
import type { Principal } from '../src/policy.js';
import { operationSignal } from '../src/operation.js';
import { defaultVaultConfig } from '../src/config.js';
import { publicSettings } from '../src/settings.js';
import { VaultTransaction } from '../src/transaction.js';

test('web: branding serves exactly the README logo without credentials or a broader file route', async t => {
  const { start } = await fixture(t);
  const handle = await start();
  const response = await fetch(`${handle.url}/assets/logo.png`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('../assets/logo.png', import.meta.url)));
  const html = await (await fetch(handle.url)).text();
  assert.match(html, /rel="icon" type="image\/png" href="\/assets\/logo\.png"/);
  for (const path of ['/assets/missing.png', '/assets/agent-memory.json']) {
    assert.equal((await fetch(`${handle.url}${path}`)).status, 404);
  }
  assert.equal((await fetch(`${handle.url}/assets/logo.png`, { method: 'POST' })).status, 404);
});

test('web: nested extension fields stay private and survive an allowlisted save', async t => {
  const { root, vault, start } = await fixture(t);
  const config = await vault.config();
  const extended = { ...config, index: { ...config.index, apiKey: 'PRIVATE_INDEX_CANARY' },
    maintenance: { ...config.maintenance, credential: 'PRIVATE_MAINTENANCE_CANARY' },
    limits: { ...config.limits, token: 'PRIVATE_LIMITS_CANARY' } };
  await writeFile(join(root, 'agent-memory.json'), JSON.stringify(extended));
  await vault.git.commit('test: configuration extensions', vault.principal);
  const handle = await start();
  const response = await call(handle, 'settings');
  assert.equal(response.status, 200);
  assert.doesNotMatch(JSON.stringify(response), /PRIVATE_|apiKey|credential|token/);
  const saved = await call(handle, 'settings-save', { ...response.body.result,
    values: { ...response.body.result.values, name: 'Safe update' }, confirm: true });
  assert.equal(saved.status, 200);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_/);
  const after = JSON.parse(await readFile(join(root, 'agent-memory.json'), 'utf8'));
  assert.equal(after.index.apiKey, extended.index.apiKey);
  assert.equal(after.maintenance.credential, extended.maintenance.credential);
  assert.equal(after.limits.token, extended.limits.token);
});

async function fixture(t: TestContext, llm = new LlmClient({ apiKey: '', embeddingModel: '' })) {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-web-'));
  const masterKey = '48'.repeat(32);
  const vault = new MemoryVault(root, { llm, masterKey });
  await vault.initialize('web-test');
  const handles: WebHandle[] = [];
  t.after(async () => { await Promise.all(handles.map(handle => handle.stop())); await rm(root, { recursive: true, force: true }); });
  async function start(principal?: Principal) {
    const handle = await startWebServer(root, { llm, masterKey, ...(principal ? { principal } : {}) });
    handles.push(handle);
    return handle;
  }
  return { root, vault, start };
}

async function call(handle: WebHandle, operation: string, input: unknown = {}, headers: Record<string, string> = {}) {
  const response = await fetch(`${handle.url}/api/${operation}`, { method: 'POST', headers: {
    'Content-Type': 'application/json', Origin: handle.url, Authorization: `Bearer ${handle.token}`, ...headers,
  }, body: JSON.stringify(input) });
  return { status: response.status, body: await response.json() as { result: any; error?: { code: string; message: string } } };
}

test('usage dashboard restricts aggregate counts and excludes arbitrary metric names and evidence', async t => {
  const { vault, start } = await fixture(t);
  const admin = await start();
  await vault.capture({ content: 'private-meter-example', scope: 'project', sensitivity: 'internal', extract: false });
  await vault.telemetry.increment('unrelated_private_counter', 999);
  const usage = await call(admin, 'usage');
  assert.equal(usage.status, 200);
  assert.equal(usage.body.result.rows.find((row: {operation: string}) => row.operation === 'capture').success, 1);
  assert.doesNotMatch(JSON.stringify(usage.body), /private-meter-example|unrelated_private_counter/);
  const restricted = await start({ ...vault.principal, scopes: ['project'] });
  assert.equal((await call(restricted, 'usage')).status, 403);
  const limitedClearance = await start({ ...vault.principal, maxSensitivity: 'internal' });
  assert.equal((await call(limitedClearance, 'usage')).status, 403);
  const reader = await start({ ...vault.principal, permissions: ['read'], tenantId: (await vault.config()).tenantId });
  assert.equal((await call(reader, 'usage')).status, 403);
  await writeFile(vault.telemetry.metricsPath, '{broken');
  assert.notEqual((await call(admin, 'usage')).status, 200);
});

test('CLI demo isolates the caller vault and removes the temporary vault on shutdown', { timeout: 30000 }, async t => {
  const { vault, root } = await fixture(t);
  const head = await vault.git.run(['rev-parse','HEAD']);
  const scratch = join(process.cwd(), '.scratch');
  await mkdir(scratch, { recursive: true });
  const temp = await mkdtemp(join(scratch, 'test-demo-'));
  const objects = join(temp, 'outside-objects');
  await mkdir(objects);
  t.after(() => rm(temp, { recursive: true, force: true }));
  const child = spawn(process.execPath, [join(process.cwd(),'dist/cli.js'), 'demo'], {
    cwd: root, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, AMEM_MASTER_KEY: 'bad-key',
      GIT_INDEX_FILE: join(temp, 'outside-index'), GIT_OBJECT_DIRECTORY: objects,
      AMEM_LLM_API_KEY: 'invalid', AMEM_SHARED_WIKI_CONFIG: '/unused', AMEM_PERMISSIONS: 'read' }
  });
  const exit = once(child, 'exit');
  try {
    const handle = await new Promise<WebHandle>((accept, reject) => {
      let buffer = '';
      child.stdout.on('data', chunk => {
        buffer += chunk;
        try { accept(JSON.parse(buffer)); } catch { /* incomplete frame */ }
      });
      child.once('exit', () => reject(new Error('Demo stopped before readiness')));
    });
    const session = await call(handle,'session');
    assert.match(session.body.result.name, /演示/);
    const pending = await call(handle,'records',{ collection:'candidates', status:'pending' });
    assert.equal(pending.body.result.total, 1);
    const query = await call(handle,'query',{ question:'Atlas 备份' });
    assert.equal(query.status, 200);
    assert.match(query.body.result.answer, /7 天/);
    assert.equal((await call(handle,'capture',{ scope:'project', sensitivity:'internal', content:'demo only' })).status, 200);
    assert.equal((await call(handle,'usage')).body.result.rows[0].success, 2);
    assert.equal((await readdir(temp)).filter(f => f.startsWith('memobranch-demo-')).length, 1);
  } finally {
    child.kill('SIGTERM');
    await exit;
  }
  assert.equal((await readdir(temp)).filter(f => f.startsWith('memobranch-demo-')).length, 0);
  assert.deepEqual(await readdir(objects), []);
  assert.ok(!(await readdir(temp)).includes('outside-index'));
  assert.equal(await vault.git.run(['rev-parse','HEAD']), head);
  assert.equal((await vault.listRecords({ collection:'evidence' })).total, 0);
});

test('CLI demo handles a forwarded second interrupt during cleanup', { skip: process.platform === 'win32', timeout: 30000 }, async t => {
  const scratch = join(process.cwd(), '.scratch');
  await mkdir(scratch, { recursive: true });
  const temp = await mkdtemp(join(scratch, 'demo-interrupt-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  // A terminal and npx can both deliver SIGINT. Send the second interrupt at
  // the start of the real removal to exercise the shutdown window reliably.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const remove = fs.rm;
    fs.rm = async (path, options) => {
      if (basename(path).startsWith('memobranch-demo-') && options?.recursive) {
        process.kill(process.pid, 'SIGINT');
        await new Promise(done => setTimeout(done, 50));
        process.stderr.write('forwarded');
      }
      return remove(path, options);
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, 'cli.js', 'demo'];
    await import('./dist/cli.js');
  `], { env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
  const exited = once(child, 'close');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  child.stdout.once('data', () => child.kill('SIGINT'));
  assert.deepEqual(await exited, [0, null]);
  assert.match(diagnostic, /forwarded/);
  assert.equal((await readdir(temp)).filter(name => name.startsWith('memobranch-demo-')).length, 0);
});

test('web: content uses core character limits within the HTTP byte budget', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const content = 'a'.repeat(100_001);
  assert.equal((await call(handle, 'capture', { content, scope: 'user', sensitivity: 'internal' })).status, 200);
  assert.equal((await call(handle, 'propose', { key: 'long source', statement: content, kind: 'fact', scope: 'user',
    sensitivity: 'internal', confidence: 0.9, explicit: false, evidence: [] })).status, 200);
  const settings = await vault.settings();
  settings.values.limits.maxContentCharacters = 1000;
  await vault.updateSettings(settings.values, settings.revision);
  for (const operation of ['capture', 'propose']) {
    const data = operation === 'capture' ? { content, scope: 'user', sensitivity: 'internal' }
      : { key: 'too long', statement: content, kind: 'fact', scope: 'user', sensitivity: 'internal', confidence: 0.9, explicit: false, evidence: [] };
    assert.equal((await call(handle, operation, data)).body.error?.code, 'CONTENT_TOO_LARGE');
  }
});

for (const rollback of [true, false]) {
  test(`web: readers wait for a ${rollback ? 'rolled-back' : 'committed'} external approval`, async t => {
    const { vault, start } = await fixture(t);
    const handle = await start();
    const candidate = await vault.propose({ key: 'concurrent', statement: 'settled canonical memory', kind: 'fact',
      scope: 'user', sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [] });
    const head = await vault.git.run(['rev-parse', 'HEAD']);
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    t.after(() => release());
    const write = VaultTransaction.prototype.write;
    t.mock.method(VaultTransaction.prototype, 'write', async function(this: VaultTransaction, ...args: Parameters<VaultTransaction['write']>) {
      await write.apply(this, args);
      if (args[0].startsWith('wiki/')) {
        reached();
        await resume;
        if (rollback) throw new Error('injected pre-commit failure');
      }
    });
    // This writer does not use the Web server: HTTP-only serialization is insufficient.
    const approval = vault.approve(candidate.id).then(value => ({ value }), error => ({ error }));
    await paused;
    let completed = false;
    const listing = call(handle, 'records', { collection: 'memories' }).then(result => { completed = true; return result; });
    try {
      await new Promise(resolve => setTimeout(resolve, 75));
      assert.equal(completed, false, 'must not return a pre-commit page');
    } finally { release(); }
    const outcome = await approval;
    assert.equal('error' in outcome, rollback);
    const result = await listing;
    assert.equal(result.status, 200);
    assert.equal(result.body.result.total, rollback ? 0 : 1);
    assert.equal((await vault.git.run(['rev-parse', 'HEAD'])) === head, rollback);
  });
}

test('web: unresolved recovery blocks content reads but diagnostics and recovery stay available', async t => {
  const { root, vault, start } = await fixture(t);
  const handle = await start();
  const transaction = await VaultTransaction.begin(root, vault.git, vault.principal, 'test: interrupted write');
  await transaction.write('MEMORY.md', 'incomplete projection');
  assert.equal((await call(handle, 'records', { collection: 'memories' })).body.error?.code, 'TRANSACTION_RECOVERY_FAILED');
  assert.equal((await call(handle, 'session')).status, 200);
  assert.equal((await call(handle, 'doctor')).status, 200);
  assert.equal((await call(handle, 'recover', { confirm: true })).status, 200);
  assert.equal((await call(handle, 'records', { collection: 'memories' })).status, 200);
});

test('web: diagnostic snapshot reports broken configuration without swallowing tenant refusal', async t => {
  const { root, vault, start } = await fixture(t);
  const config = await vault.config(), path = join(root, 'agent-memory.json');
  const handle = await start({ id: 'diagnostics', name: 'Diagnostics', permissions: ['read', 'maintain'],
    scopes: ['user', 'project', 'team', 'public'], maxSensitivity: 'secret', tenantId: config.tenantId });
  try {
    for (const [invalid, message] of [
      ['{broken', /^Invalid agent-memory\.json:/],
      [JSON.stringify({ ...config, version: 999 }), /version.*999|999.*version/i],
    ] as const) {
      await writeFile(path, invalid);
      const result = await call(handle, 'doctor');
      assert.equal(result.status, 200);
      assert.equal(result.body.result.healthy, false);
      assert.equal(result.body.result.configuration.healthy, false);
      assert.match(result.body.result.configuration.error, message);
    }
    await writeFile(path, JSON.stringify({ ...config, tenantId: 'different-tenant' }));
    assert.equal((await call(handle, 'doctor')).status, 403);
  } finally { await writeFile(path, JSON.stringify(config)); }
});

test('web: static assets are offline, bounded by CSP, and contain no token or vault data', async t => {
  const { start } = await fixture(t);
  const handle = await start();
  const html = await fetch(handle.url);
  assert.match(html.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.match(html.headers.get('content-security-policy')!, /script-src 'self'/);
  assert.equal(html.headers.get('cache-control'), 'no-store');
  const markup = await html.text();
  assert.doesNotMatch(markup, new RegExp(handle.token));
  assert.doesNotMatch(markup, /web-test/);
  assert.match(markup, /app.js/);
  assert.equal((await fetch(`${handle.url}/app.js`)).status, 200);
  assert.equal((await fetch(`${handle.url}/style.css`)).status, 200);
  assert.equal((await fetch(`${handle.url}/agent-memory.json`)).status, 404);
  assert.equal((await fetch(`${handle.url}/?token=${handle.token}`)).status, 404);
  new Script(webScript);
  assert.doesNotMatch(webScript, /innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|eval\(/);
});

test('web: missing/wrong token, cross-site and forged host are rejected without writes', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const before = await vault.git.run(['rev-parse', 'HEAD']);
  for (const headers of [{ Authorization: '' }, { Authorization: 'Bearer invalid' }, { Origin: 'https://evil.example' }, { Origin: '' }]) {
    assert.equal((await call(handle, 'capture', { content: 'blocked', scope: 'user', sensitivity: 'internal' }, headers)).status, 403);
  }
  // Node's fetch may normalize Host; use a real HTTP request to send a forged authority.
  const forged = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(`${handle.url}/api/session`, { method: 'POST', headers: { Host: 'evil.example', Origin: handle.url, Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(forged, 403);
  assert.equal((await call(handle, 'session', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await call(handle, '__proto__')).status, 404);
  assert.equal((await call(handle, 'constructor')).status, 404);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), before);
});

test('web: capture, paginated browse, detail, proposal, approval and revocation persist through core APIs', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const content = '<script>globalThis.exfiltrate()</script> 用中文简洁回答';
  const capture = await call(handle, 'capture', { content, scope: 'user', sensitivity: 'internal' });
  assert.equal(capture.status, 200);
  const { evidenceId, evidencePath } = capture.body.result;
  const listing = await call(handle, 'records', { collection: 'evidence', limit: 1 });
  assert.equal(listing.body.result.total, 1);
  assert.equal(listing.body.result.items[0].id, evidenceId);
  assert.match((await call(handle, 'get', { id: evidenceId })).body.result.body, /<script>/);
  assert.equal((await call(handle, 'records', { collection: 'evidence', offset: 1 })).body.result.items.length, 0);
  const proposed = await call(handle, 'propose', { key: '回答风格', statement: '用中文简洁回答', kind: 'preference', scope: 'user', sensitivity: 'internal', confidence: 0.95, explicit: true, evidence: [evidencePath] });
  assert.equal(proposed.status, 200);
  const candidate = proposed.body.result.id;
  assert.equal((await call(handle, 'approve', { id: candidate })).status, 400, 'confirmation is mandatory');
  const approved = await call(handle, 'approve', { id: candidate, confirm: true });
  assert.equal(approved.status, 200);
  assert.equal((await call(handle, 'records', { collection: 'memories', query: '中文', status: 'active' })).body.result.total, 1);
  assert.equal((await call(handle, 'forget', { id: approved.body.result.memoryId, reason: '偏好变更', confirm: true })).status, 200);
  assert.equal((await vault.get(approved.body.result.memoryId)).meta.status, 'revoked');
  assert.equal((await vault.get(evidenceId)).body.includes(content), true);
  assert.equal((await vault.doctor()).healthy, true);
});

test('web: scope and sensitivity filtered before disclosure; requests cannot impersonate or change tenant', async t => {
  const { vault, start } = await fixture(t);
  const allowed = await vault.capture({ content: 'allowed', scope: 'user', sensitivity: 'internal' });
  const hidden = await vault.capture({ content: 'hidden-team', scope: 'team', sensitivity: 'internal' });
  await vault.capture({ content: 'hidden-secret', scope: 'user', sensitivity: 'secret' });
  const principal: Principal = { id: 'reader', name: 'Reader', permissions: ['read'], scopes: ['user'], maxSensitivity: 'internal', tenantId: (await vault.config()).tenantId };
  const handle = await start(principal);
  const listing = await call(handle, 'records', { collection: 'evidence' });
  assert.equal(listing.body.result.total, 1);
  assert.equal(listing.body.result.items[0].id, allowed.evidenceId);
  assert.doesNotMatch(JSON.stringify(listing), /hidden-team|hidden-secret/);
  assert.notEqual((await call(handle, 'get', { id: hidden.evidenceId })).status, 200);
  for (const operation of ['capture', 'approve', 'recover', 'sync', 'settings-save', 'rules-save', 'apply', 'ingest', 'file']) {
    assert.equal((await call(handle, operation, {})).status, 403, operation);
  }
  assert.equal((await call(handle, 'records', { collection: 'evidence', principal: { permissions: ['admin'] } })).status, 400);
  await assert.rejects(start({ ...principal, tenantId: 'different-tenant' }), /not authorized/);
});

test('web: settings are allowlisted, transactional, optimistic and do not expose transport credentials', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const original = await vault.config();
  const current = (await call(handle, 'settings')).body.result;
  assert.equal(current.values.policy, undefined);
  assert.equal(current.values.tenantId, undefined);
  assert.equal(current.values.remote, undefined);
  const result = await call(handle, 'settings-save', { ...current, values: { ...current.values, name: 'Updated', minimumConfidence: 0.9 }, confirm: true });
  assert.equal(result.status, 200);
  assert.ok(result.body.result.commit);
  assert.equal((await vault.config()).name, 'Updated');
  const before = await vault.git.run(['rev-parse', 'HEAD']);
  assert.equal((await call(handle, 'settings-save', { ...current, confirm: true })).status, 400);
  assert.equal((await call(handle, 'settings-save', { values: { ...result.body.result.values, tenantId: 'injected' }, revision: result.body.result.revision, confirm: true })).status, 400);
  assert.equal((await call(handle, 'settings-save', { values: { ...result.body.result.values, minimumConfidence: 2 }, revision: result.body.result.revision, confirm: true })).status, 400);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), before);
  assert.deepEqual((await vault.config()).policy, original.policy);
  assert.equal((await vault.config()).tenantId, original.tenantId);
  assert.equal((await vault.doctor()).healthy, true);
});

test('web: concurrent setting saves cannot silently overwrite each other', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const current = (await call(handle, 'settings')).body.result;
  const responses = await Promise.all(['First', 'Second'].map(name => call(handle, 'settings-save', { ...current, values: { ...current.values, name }, confirm: true })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  assert.equal((await vault.config()).name, responses.find(r => r.status === 200)!.body.result.values.name);
});

class WikiFixture extends LlmClient {
  constructor() { super({ apiKey: 'fixture', model: 'web-test', embeddingModel: '' }); }
  override async wiki<T>(operation: 'navigate' | 'compile' | 'query' | 'lint', input: object): Promise<T> {
    const data = input as any;
    if (operation === 'navigate') return { keys: data.catalog.map((item: any) => item.key) } as T;
    if (operation === 'query') return { answer: 'A source-grounded answer', citations: data.pages.map((item: any) => item.key), uncertainty: [] } as T;
    if (operation === 'lint') return { suggestions: [] } as T;
    return { pages: data.sources.map((source: any) => ({ key: `source:${source.id}`, pageType: 'source', title: 'Source summary', summary: 'A documented source', body: '# Summary\n\nSource-grounded information.', evidenceIds: [source.id], links: [], status: 'active', conditions: [], uncertainty: [] })) } as T;
  }
}

test('web: generated multi-page Unicode plans above 1 MiB can be explicitly approved', async t => {
  class LargeFixture extends WikiFixture {
    override async wiki<T>(operation: 'navigate' | 'compile' | 'query' | 'lint', input: object): Promise<T> {
      if (operation !== 'compile') return super.wiki<T>(operation, input);
      const source = (input as { sources: Array<{ id: string }> }).sources[0]!;
      return { pages: Array.from({ length: 4 }, (_, i) => ({
        key: i === 0 ? `source:${source.id}` : `concept:large-${i}`,
        pageType: i === 0 ? 'source' : 'concept', title: `Large page ${i}`, summary: 'Grounded Unicode content',
        body: '知'.repeat(90_000), evidenceIds: [source.id], links: [], status: 'active', conditions: [], uncertainty: [],
      })) } as T;
    }
  }
  const { vault, start } = await fixture(t, new LargeFixture());
  const handle = await start();
  const source = await vault.capture({ content: 'Unicode evidence', scope: 'public', sensitivity: 'public' });
  const head = await vault.git.run(['rev-parse', 'HEAD']);
  const prepared = await call(handle, 'ingest', { evidenceIds: [source.evidenceId] });
  assert.equal(prepared.status, 200);
  const payload = { plan: prepared.body.result.plan, confirm: true };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 1_048_576);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), head);
  const applied = await call(handle, 'apply', payload);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.result.pageIds.length, 4);
});

test('web: Wiki plan/apply/query/file/lint/rules preserve explicit writes and evidence', async t => {
  const { vault, start, root } = await fixture(t, new WikiFixture());
  const handle = await start();
  const source = await vault.capture({ content: 'A source-grounded fact.', scope: 'public', sensitivity: 'public' });
  const raw = await readFile(join(root, source.evidencePath), 'utf8');
  const before = await vault.git.run(['rev-parse', 'HEAD']);
  const plan = (await call(handle, 'ingest', { evidenceIds: [source.evidenceId] })).body.result.plan;
  assert.ok(plan);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), before);
  assert.equal((await call(handle, 'apply', { plan, confirm: true })).status, 200);
  assert.equal((await call(handle, 'catalog')).body.result.length, 1);
  const committed = await vault.git.run(['rev-parse', 'HEAD']);
  const answer = await call(handle, 'query', { question: 'What is documented?' });
  assert.equal(answer.status, 200);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), committed);
  const filing = await call(handle, 'file', { result: answer.body.result, title: 'Saved answer', pageType: 'query' });
  assert.equal(filing.status, 200);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), committed);
  assert.equal((await call(handle, 'apply', { plan: filing.body.result.plan, confirm: true })).status, 200);
  assert.equal((await call(handle, 'catalog')).body.result.length, 2);
  const lint = await call(handle, 'lint', { semantic: false });
  assert.equal(lint.status, 200);
  assert.equal(lint.body.result.semantic, 'not-requested');
  const semanticLint = await call(handle, 'lint', { semantic: true });
  assert.equal(semanticLint.status, 200);
  assert.equal(semanticLint.body.result.semantic, 'available');
  const rule = { purpose: 'Maintain source-grounded knowledge', instructions: 'Keep uncertainty explicit.', scope: 'public', sensitivity: 'public', expectedRevision: 0, confirm: true };
  assert.equal((await call(handle, 'rules-save', rule)).status, 200);
  assert.equal((await call(handle, 'rules-save', rule)).status, 400);
  assert.equal(await readFile(join(root, source.evidencePath), 'utf8'), raw);
});

test('web: malformed/oversized payload and invalid fields do not mutate the vault', async t => {
  const { vault, start } = await fixture(t);
  const handle = await start();
  const before = await vault.git.run(['rev-parse', 'HEAD']);
  assert.equal((await call(handle, 'capture', { content: 'x'.repeat(1_048_577), scope: 'user', sensitivity: 'internal' })).status, 413);
  assert.equal((await call(handle, 'records', { collection: '../', limit: -1 })).status, 400);
  assert.equal((await call(handle, 'capture', { content: 'x', scope: 'user', sensitivity: 'internal', actor: { id: 'forged' } })).status, 400);
  const invalid = await fetch(`${handle.url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}`, Origin: handle.url }, body: '{' });
  assert.equal(invalid.status, 400);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), before);
});

test('web: shutdown handles an incomplete request body promptly and rotates tokens', async t => {
  const { start } = await fixture(t);
  const handle = await start();
  const req = request(`${handle.url}/api/capture`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}`, Origin: handle.url, 'Content-Length': '1000' } });
  req.on('error', () => {});
  const connected = new Promise<void>(resolve => req.on('socket', socket => socket.once('connect', resolve)));
  req.write('{');
  await connected;
  await handle.stop();
  req.destroy();
  await handle.stop();
  const next = await start();
  assert.notEqual(next.token, handle.token);
  assert.equal((await call(next, 'session', {}, { Authorization: `Bearer ${handle.token}` })).status, 403);
});

test('web: shutdown cancels provider work and awaits cleanup', async t => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let cancelled = false;
  class SlowFixture extends WikiFixture {
    override async wiki<T>(): Promise<T> {
      entered();
      return new Promise<T>((_resolve, reject) => {
        operationSignal()!.addEventListener('abort', () => { cancelled = true; reject(new Error('cancelled')); }, { once: true });
      });
    }
  }
  const { vault, start } = await fixture(t, new SlowFixture());
  const handle = await start();
  const source = await vault.capture({ content: 'Cancellation source.', scope: 'public', sensitivity: 'public' });
  const before = await vault.git.run(['rev-parse', 'HEAD']);
  const pending = call(handle, 'ingest', { evidenceIds: [source.evidenceId] }).catch(() => null);
  await enteredPromise;
  await handle.stop();
  await pending;
  assert.equal(cancelled, true);
  assert.equal(await vault.git.run(['rev-parse', 'HEAD']), before);
});

test('web: rejects invalid listening ports before binding', async t => {
  const { root } = await fixture(t);
  for (const port of [-1, 65536, 1.2, NaN]) await assert.rejects(startWebServer(root, { port }), /port/);
});

test('web UI: configured embedding model remains optional so it can be cleared to default', async () => {
  // Exercise the actual UI builder without network: native-browser rendering is checked separately.
  class Element {
    children: Element[] = [];
    name = '';
    required = false;
    value = '';
    classList = { add() {} };
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    addEventListener() {}
    setAttribute() {}
    focus() {}
  }
  const values = publicSettings(defaultVaultConfig('UI fixture', 'test'));
  values.index.embeddingModel = 'configured-embedding-model';
  const context = createContext({ document: {
    getElementById: () => new Element(), createElement: () => new Element(),
  }, setTimeout, clearTimeout, fixture: { values, revision: 'a'.repeat(64) } });
  runInContext(webScript, context);
  runInContext("principal = {permissions:['admin'],scopes:['user'],maxSensitivity:'internal'}; api = async op => op === 'settings' ? fixture : [];", context);
  const output = await runInContext('settings()', context) as Element;
  const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
  const input = nodes(output).find(node => node?.name === 'index.embeddingModel');
  assert.ok(input);
  assert.equal(input.value, 'configured-embedding-model');
  assert.equal(input.required, false);
});
