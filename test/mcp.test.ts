import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { MemoryVault } from '../src/vault.js';

test('MCP server negotiates, lists tools, and calls the vault', async () => {
  const root = await mkdtemp(join(tmpdir(), 'amem-mcp-test-'));
  const vault = new MemoryVault(root);
  await vault.initialize('mcp-test');
  const tenantId = (await vault.config()).tenantId;
  const client = new Client({ name: 'memobranch-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    // Exercise the shipped entrypoint on every supported runtime, without a dev loader.
    args: [join(process.cwd(), 'dist', 'mcp.js'), root],
    env: { ...process.env, AMEM_PERMISSIONS: 'read,write,maintain', AMEM_MAX_SENSITIVITY: 'internal', AMEM_TENANT_ID: tenantId, AMEM_ACTOR_ID: 'server-test', AMEM_ACTOR_NAME: 'Server Test' },
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.ok(names.includes('memory_context'));
    assert.ok(names.includes('memory_capture'));
    assert.ok(names.includes('memory_review'));
    const captureTool = listed.tools.find((tool) => tool.name === 'memory_capture');
    assert.doesNotMatch(JSON.stringify(captureTool?.inputSchema), /actorId|actorName|permissions/);
    const searchTool = listed.tools.find((tool) => tool.name === 'memory_search');
    const contextTool = listed.tools.find((tool) => tool.name === 'memory_context');
    const recoverTool = listed.tools.find((tool) => tool.name === 'memory_recover');
    const maintenanceTool = listed.tools.find((tool) => tool.name === 'memory_maintenance');
    const forgetTool = listed.tools.find((tool) => tool.name === 'memory_forget');
    const remoteStatusTool = listed.tools.find((tool) => tool.name === 'memory_remote_status');
    assert.equal(captureTool?.annotations?.idempotentHint, false);
    assert.equal(searchTool?.annotations?.readOnlyHint, false);
    assert.equal(contextTool?.annotations?.readOnlyHint, false);
    assert.equal(forgetTool?.annotations?.destructiveHint, true);
    assert.equal(forgetTool?.annotations?.idempotentHint, false);
    assert.equal(remoteStatusTool?.annotations?.readOnlyHint, false);
    assert.equal(recoverTool?.annotations?.destructiveHint, true);
    assert.equal(maintenanceTool?.annotations?.destructiveHint, true);
    const denied = await client.callTool({ name: 'memory_review', arguments: { action: 'approve', candidateId: 'not-present' } });
    assert.equal(denied.isError, true);
    const deniedText = denied.content?.[0];
    if (deniedText?.type === 'text') assert.match(deniedText.text, /AUTHORIZATION_DENIED/);
    const result = await client.callTool({ name: 'memory_doctor', arguments: {} });
    assert.equal(result.isError, undefined);
    const first = result.content?.[0];
    assert.equal(first?.type, 'text');
    if (first?.type === 'text') assert.match(first.text, /"healthy": true/);
    const captured = await client.callTool({ name: 'memory_capture', arguments: { content: 'server-owned identity evidence' } });
    assert.equal(captured.isError, undefined);
    const history = await vault.history();
    assert.equal(history[0]?.author, 'Server Test');
    assert.match(await readFile(join(root, '.amem', 'audit.jsonl'), 'utf8'), /"principalId":"server-test"/);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Registry npm invocation uses the configured vault with read-only access', async () => {
  const registry = JSON.parse(await readFile('server.json', 'utf8'));
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const [entry] = registry.packages;
  assert.equal(registry.name, pkg.mcpName);
  assert.equal(registry.version, pkg.version);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.identifier, pkg.name);
  assert.equal(entry.transport.type, 'stdio');
  const root = await mkdtemp(join(tmpdir(), 'memobranch-registry-'));
  const client = new Client({ name: 'registry-test', version: '1.0.0' });
  try {
    const vault = new MemoryVault(root);
    await vault.initialize('registry');
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(pkg.bin[entry.identifier]), ...entry.packageArguments.map((arg: {value: string}) => arg.value)],
      env: { AMEM_VAULT: root, AMEM_TENANT_ID: (await vault.config()).tenantId },
    }));
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
      ['memory_capture', 'memory_expand', 'memory_history', 'memory_recall']);
    const result = await client.callTool({ name: 'memory_recall', arguments: { query: 'test' } });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.deepEqual(result.structuredContent, JSON.parse((result.content as {text:string}[])[0]!.text));
    const denied = await client.callTool({ name: 'memory_capture', arguments: { content: 'must not write' } });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /permission|denied/i);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('inspection exposes only documented reads even with write permission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'memobranch-inspect-'));
  const client = new Client({ name: 'inspect-test', version: '1' });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const vault = new MemoryVault(root);
  await vault.initialize('inspect');
  const before = await vault.history();
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve('dist/mcp.js'), root],
    env: { AMEM_MCP_PROFILE: 'inspect', AMEM_TENANT_ID: (await vault.config()).tenantId, AMEM_PERMISSIONS: 'read,write' },
    stderr: 'pipe',
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['memory_expand', 'memory_history', 'memory_recall']);
  for (const tool of tools) {
    assert.ok(tool.outputSchema);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const field of Object.values(tool.inputSchema.properties ?? {})) {
      assert.ok((field as { description?: string }).description, tool.name);
    }
  }
  const history = await client.callTool({ name: 'memory_history', arguments: { limit: 1 } });
  assert.deepEqual(history.structuredContent, { commits: JSON.parse((history.content as {text:string}[])[0]!.text) });
  const denied = await client.callTool({ name: 'memory_capture', arguments: { content: 'should never run' } })
    .catch((error: Error) => ({ isError: true, content: error.message }));
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied.content), /not found|unknown tool|not registered/i);
  assert.deepEqual(await vault.history(), before);
});
