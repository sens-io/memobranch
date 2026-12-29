import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import type { MarkdownDocument, MemoryMeta } from './types.js';
import type { WikiPageMeta } from './wiki-types.js';

export const graphInput = z.object({
  key: z.string().min(1).max(200), at: z.string().min(1).max(64).optional(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
}).strict();

export function inspectGraph(pages: MarkdownDocument<MemoryMeta | WikiPageMeta>[], key: string) {
  const nodes = new Map(pages.map(({ meta }) => {
    const name = meta.type === 'memory' ? 'legacy:' + meta.id : meta.key;
    return [name, { key: name, title: meta.type === 'memory' ? meta.key : meta.title,
      revision: meta.revision, status: meta.status, evidenceCount: meta.evidence.length }];
  }));
  if (!nodes.has(key)) throw new AgentMemoryError('NOT_FOUND', 'Wiki page unavailable');
  const edges: { from: string; to: string; required: number | null; stale: boolean }[] = [];
  const incoming = new Map<string, string[]>(), outgoing = new Map<string, string[]>();
  for (const { meta } of pages) {
    if (meta.type !== 'wiki-page') continue;
    for (const to of new Set([...meta.links, ...Object.keys(meta.dependencies)])) {
      const target = nodes.get(to);
      if (!target) continue;
      const required = Object.hasOwn(meta.dependencies, to) ? meta.dependencies[to]! : null;
      edges.push({ from: meta.key, to, required, stale: required !== null && required !== target.revision });
      if (!incoming.has(to)) incoming.set(to, []);
      incoming.get(to)!.push(meta.key);
      if (!outgoing.has(meta.key)) outgoing.set(meta.key, []);
      outgoing.get(meta.key)!.push(to);
    }
  }
  function walk(index: Map<string,string[]>) {
    const queue = [key], distances = new Map([[key, 0]]);
    for (const source of queue) {
      for (const target of index.get(source) ?? []) {
        if (distances.has(target)) continue;
        distances.set(target, distances.get(source)! + 1);
        queue.push(target);
        if (queue.length > 500) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Graph exceeds 500 pages');
      }
    }
    distances.delete(key);
    return distances;
  }
  const impact = walk(incoming), support = walk(outgoing);
  const selected = new Set([key, ...impact.keys(), ...support.keys()]);
  const visible = edges.filter(e => selected.has(e.from) && selected.has(e.to));
  if (selected.size > 500 || visible.length > 2000) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Graph exceeds 500 pages or 2000 edges');
  return { key, nodes: [...selected].map(id => ({ ...nodes.get(id)!, impact: impact.get(id) ?? null,
    support: support.get(id) ?? null })), edges: visible };
}
