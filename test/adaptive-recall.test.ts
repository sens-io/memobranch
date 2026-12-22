import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MaintenanceService, type SuggestionNotice } from '../src/maintenance.js';
import { MemoryVault } from '../src/vault.js';
import { principalFromEnv } from '../src/policy.js';
import { rankingFactor } from '../src/adaptive-recall.js';
import type { MemoryMeta } from '../src/types.js';

test('review feedback serializes competing writes and reranks before limiting without deleting content', async () => {
  await mkdir('.scratch', { recursive: true });
  const root = await mkdtemp(resolve('.scratch/feedback-'));
  try {
    const vault = new MemoryVault(root);
    await vault.initialize('feedback');
    for (const label of ['blue', 'pink']) {
      const candidate = await vault.propose({ key: label, kind: 'fact', statement: 'Atlas color ' + label,
        scope: 'project', sensitivity: 'internal', confidence: 1, explicit: true, conditions: [], tags: [] });
      await vault.approve(candidate.id);
    }
    const original = (await vault.recall('Atlas')).memories.map(m => m.id);
    assert.equal(original.length, 2);
    const target = original[1]!;
    const before = await vault.get(target);
    const revision = Number(before.meta.revision);
    const reader = new MemoryVault(root, { principal: principalFromEnv({ AMEM_TENANT_ID: (await vault.config()).tenantId }) });
    await assert.rejects(reader.recordFeedback(target, revision, 'helpful'));
    const outcomes = await Promise.allSettled([vault, new MemoryVault(root)].map(v => v.recordFeedback(target, revision, 'helpful')));
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
    const after = await vault.get(target);
    assert.equal(after.body, before.body);
    const meta = after.meta as unknown as MemoryMeta;
    assert.equal(meta.feedback?.helpful, 1);
    assert.equal(meta.revision, revision + 1);
    const now = Date.parse(meta.feedback!.lastUsed);
    assert.ok(rankingFactor(meta, now) > rankingFactor(meta, now + 86400000 * 365));
    assert.equal((await reader.recall('Atlas', { adaptive: true, limit: 1 })).memories[0]?.id, target);
    assert.deepEqual((await vault.recall('Atlas')).memories.map(m => m.id), original);
    const negative = await vault.recordFeedback(target, revision + 1, 'harmful');
    assert.equal(negative.feedback.lastUsed, meta.feedback!.lastUsed);
    const yearLater = now + 365 * 86400000;
    assert.ok(rankingFactor({ ...meta, feedback: negative.feedback }, yearLater) < rankingFactor(meta, yearLater));
    const other = original[0]!;
    const old = (await vault.get(other)).meta as unknown as MemoryMeta;
    const firstNegative = await vault.recordFeedback(other, old.revision, 'harmful');
    assert.equal(firstNegative.feedback.lastUsed, old.validatedAt);
    assert.ok(rankingFactor({ ...old, feedback: firstNegative.feedback }, yearLater) < rankingFactor(old, yearLater));
    const notices: SuggestionNotice[] = [];
    const service = new MaintenanceService(vault, notice => {
      notices.push(notice);
      if (notices.length === 1) throw new Error('offline');
      return Promise.reject(new Error('offline'));
    });
    await Promise.all([service.runOnce(), service.runOnce()]);
    assert.deepEqual(notices, [{ counts: { 'negative-feedback': 1 }, hasMore: false }]);
    await vault.recordFeedback(other, old.revision + 1, 'helpful');
    await service.runOnce();
    assert.deepEqual(notices[1], { counts: {}, hasMore: false });
    const broken = new MemoryVault(root);
    broken.learningView = async () => { throw new Error('private evidence path'); };
    await assert.rejects(new MaintenanceService(broken, () => assert.fail()).runOnce(),
      { message: 'Unable to compute maintenance suggestions' });
    await vault.recordFeedback(target, revision + 2, 'harmful');
    assert.equal((await reader.recall('Atlas', { adaptive: true, limit: 1 })).memories[0]?.id, original[0]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
