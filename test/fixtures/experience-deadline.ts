import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

// The deadline covers the vault reads too. Fire the real deadline callback at
// evaluator entry without relying on the speed of the runner's filesystem.
export function experienceDeadline(t: TestContext) {
  const timeoutMs = 12_345;
  const schedule = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const timer = t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = schedule(callback, ms, ...args);
    if (ms === timeoutMs) {
      clearTimeout(handle);
      expire = () => callback(...args);
    }
    return handle;
  }) as typeof setTimeout);
  return { timeoutMs, fire() {
    timer.mock.restore();
    assert.ok(expire, 'expected the validation deadline to be scheduled');
    expire();
  } };
}
