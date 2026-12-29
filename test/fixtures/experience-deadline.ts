import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

// The deadline covers the vault reads too. Fire the real deadline callback at
// evaluator entry without relying on the speed of the runner's filesystem.
export function experienceDeadline(t: TestContext) {
  const timeoutMs = 12_345;
  const schedule = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const timer = t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === timeoutMs) expire = () => callback(...args);
    return schedule(callback, ms, ...args);
  }) as typeof setTimeout);
  return { timeoutMs, fire() {
    timer.mock.restore();
    assert.ok(expire, 'expected the validation deadline to be scheduled');
    expire();
  } };
}
