import { existsSync } from 'node:fs';
import { readFile, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets } from './errors.js';
import { withoutCancellation } from './operation.js';
import type { Principal } from './policy.js';
import { appendText, nowIso, withFileLock, writeText } from './utils.js';

const MAX_AUDIT_BYTES = 10 * 1024 * 1024;
const MAX_METRICS = 64;

interface MetricsState {
  version: 1;
  counters: Record<string, number>;
  gauges: Record<string, number>;
}

export interface AuditEvent {
  operation: string;
  outcome: 'success' | 'denied' | 'error';
  principalId: string;
  tenantId?: string;
  resourceIds?: string[];
  errorCode?: string;
  durationMs?: number;
}

export class OperationsTelemetry {
  readonly auditPath: string;
  readonly metricsPath: string;
  private readonly auditLockPath: string;
  private readonly metricsLockPath: string;

  constructor(readonly root: string) {
    this.auditPath = join(root, '.amem', 'audit.jsonl');
    this.metricsPath = join(root, '.amem', 'metrics.json');
    this.auditLockPath = join(root, '.amem', 'audit.lock');
    this.metricsLockPath = join(root, '.amem', 'metrics.lock');
  }

  async record(event: AuditEvent): Promise<void> {
    const safe: AuditEvent & { timestamp: string } = {
      timestamp: nowIso(),
      operation: clean(event.operation, 64),
      outcome: event.outcome,
      principalId: clean(event.principalId, 128),
      ...(event.tenantId ? { tenantId: clean(event.tenantId, 128) } : {}),
      ...(event.resourceIds ? { resourceIds: event.resourceIds.slice(0, 50).map((id) => clean(id, 160)) } : {}),
      ...(event.errorCode ? { errorCode: clean(event.errorCode, 64) } : {}),
      ...(event.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(event.durationMs)) }),
    };
    await withFileLock(this.auditLockPath, async () => {
      await this.rotateAuditIfNeeded();
      await appendText(this.auditPath, `${JSON.stringify(safe)}\n`);
    }, 30_000);
    await this.increment(`operations_${event.operation}_${event.outcome}`);
  }

  async operation<T>(operation: string, principal: Principal, action: () => Promise<T>, resourceIds?: string[]): Promise<T> {
    const started = Date.now();
    let result: T;
    try {
      result = await action();
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? String((error as { code: unknown }).code) : 'INTERNAL_ERROR';
      await this.recordSafely({ operation, outcome: code === 'AUTHORIZATION_DENIED' ? 'denied' : 'error', principalId: principal.id, ...(principal.tenantId ? { tenantId: principal.tenantId } : {}), ...(resourceIds ? { resourceIds } : {}), errorCode: code, durationMs: Date.now() - started });
      throw error;
    }
    await this.recordSafely({ operation, outcome: 'success', principalId: principal.id, ...(principal.tenantId ? { tenantId: principal.tenantId } : {}), ...(resourceIds ? { resourceIds } : {}), durationMs: Date.now() - started });
    return result;
  }

  async increment(name: string, amount = 1): Promise<void> {
    await withFileLock(this.metricsLockPath, async () => {
      const state = await this.readMetrics();
      if (!state) return;
      const key = metricName(name);
      const exists = Object.hasOwn(state.counters, key);
      if (!exists && Object.keys(state.counters).length >= MAX_METRICS) return;
      const next = (exists ? state.counters[key]! : 0) + amount;
      if (!Number.isSafeInteger(next) || next < 0) return;
      state.counters[key] = next;
      await writeText(this.metricsPath, `${JSON.stringify(state, null, 2)}\n`);
    }, 30_000);
  }

  async gauge(name: string, value: number): Promise<void> {
    await withFileLock(this.metricsLockPath, async () => {
      const state = await this.readMetrics();
      if (!state) return;
      const key = metricName(name);
      if (!(key in state.gauges) && Object.keys(state.gauges).length >= MAX_METRICS) return;
      state.gauges[key] = Number.isFinite(value) ? value : 0;
      await writeText(this.metricsPath, `${JSON.stringify(state, null, 2)}\n`);
    }, 30_000);
  }

  async usage() {
    const names = ['capture','propose','approve','reject','forget','feedback','wiki_apply','remote_sync'];
    const state = await this.readMetrics();
    if (!state) throw new Error('Usage unavailable');
    const { counters } = state;
    const rows = names.map(operation => {
      const count = (outcome: string) => {
        const value = counters['operations_' + operation + '_' + outcome];
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
      };
      return { operation, success: count('success'), denied: count('denied'), error: count('error') };
    });
    return { rows, sampledAt: nowIso() };
  }

  async prometheus(): Promise<string> {
    const state = await this.readMetrics();
    if (!state) return '';
    return [
      ...Object.entries(state.counters).map(([name, value]) => `agent_memory_${name}_total ${value}`),
      ...Object.entries(state.gauges).map(([name, value]) => `agent_memory_${name} ${value}`),
      '',
    ].join('\n');
  }

  private async readMetrics(): Promise<MetricsState | null> {
    try {
      const bytes = await readFile(this.metricsPath);
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as MetricsState;
      if (value?.version !== 1 || !value.counters || typeof value.counters !== 'object' || Array.isArray(value.counters) ||
        !value.gauges || typeof value.gauges !== 'object' || Array.isArray(value.gauges) ||
        Object.values(value.counters).some(count => !Number.isSafeInteger(count) || count < 0) ||
        Object.values(value.gauges).some(gauge => !Number.isFinite(gauge))) return null;
      return value;
    } catch (error) {
      // A missing file can be initialized. Preserve unreadable state for operator recovery.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      return { version: 1, counters: {}, gauges: {} };
    }
  }

  private async recordSafely(event: AuditEvent): Promise<void> {
    try {
      await withoutCancellation(() => this.record(event));
    } catch {
      // Observability failures must not turn an already committed operation into a reported failure.
    }
  }

  private async rotateAuditIfNeeded(): Promise<void> {
    if (!existsSync(this.auditPath) || (await stat(this.auditPath)).size < MAX_AUDIT_BYTES) return;
    await truncate(this.auditPath, 0);
  }
}

function clean(value: string, max: number): string {
  return redactSecrets(value).replace(/[\r\n]/g, ' ').slice(0, max);
}

function metricName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'unknown';
}
