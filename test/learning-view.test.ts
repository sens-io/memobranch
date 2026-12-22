import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MemoryVault } from '../src/vault.js';
import { principalFromEnv } from '../src/policy.js';

test('profile and cleanup views respect current access, validity, approval and read-only history', async () => {
  await mkdir('.scratch', { recursive: true });
  const root = await mkdtemp(resolve('.scratch/profile-'));
  try {
    const vault = new MemoryVault(root);
    await vault.initialize('profile');
    const make = async (key: string, scope: 'user' | 'project' = 'user') => vault.propose({
      key, scope, kind: 'preference', sensitivity: 'internal', confidence: 1, explicit: true,
      statement: 'Use brief answers', conditions: ['For status updates'], tags: [],
    });
    await make('pending');
    const a = await vault.approve((await make('format')).id);
    const b = await vault.approve((await make('style')).id);
    await vault.approve((await make('project', 'project')).id);
    const restricted = new MemoryVault(root, { principal: principalFromEnv({ AMEM_TENANT_ID: (await vault.config()).tenantId,
      AMEM_ALLOWED_SCOPES: 'project' }) });
    await vault.recordFeedback(a.memoryId, 1, 'harmful');
    const before = await vault.history();
    const first = await vault.learningView('profile', { limit: 1 });
    assert.equal(first.nextOffset, 1);
    const last = await vault.learningView('profile', { offset: first.nextOffset });
    assert.equal(last.nextOffset, null);
    assert.deepEqual([...first.items, ...last.items].map(i => i.key).sort(), ['format', 'style']);
    assert.deepEqual(first.items[0]?.conditions, ['For status updates']);
    assert.deepEqual((await restricted.learningView('profile')).items, []);
    assert.deepEqual((await restricted.learningView('suggestions')).items, []);
    assert.deepEqual((await vault.learningView('suggestions')).items.map(i => i.reason).sort(), ['negative-feedback', 'possible-duplicate']);
    assert.deepEqual(await vault.history(), before);
    await vault.forget(a.memoryId, 'withdrawn');
    await vault.setMemoryValidity(b.memoryId, { expectedRevision: 1, validFrom: null, validUntil: '2020-01-01T00:00:00.000Z' });
    assert.deepEqual((await vault.learningView('profile')).items, []);
    assert.deepEqual((await vault.learningView('suggestions')).items.map(i => i.reason), ['expired']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
