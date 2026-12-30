import type { ProjectHistory, ProjectPage, ProjectReport } from './git-project.js';
import { olderExternalReferences } from './source-timeline.js';
import type { EvidenceMeta, MarkdownDocument } from './types.js';

type Evidence = MarkdownDocument<EvidenceMeta>;
const series = (source: Evidence) =>
  JSON.stringify([source.meta.sourceUri, source.meta.scope, source.meta.sensitivity]);

/** The inbox and Wiki must agree on which pages can support a NEW claim.
 * Existing approved claims keep their separate read-time paragraph checks.
 * Inputs are full texts checked by the compiler against the selected commit.
 */
export function maintenanceSupport(
  pages: ProjectPage[],
  evidence: Map<string, Evidence>,
  checked: { report: ProjectReport; history: ProjectHistory; blocked: Set<string> },
  inputs?: string[]
) {
  const { report, history } = checked;
  const blocked = new Set(checked.blocked);
  const old = olderExternalReferences(evidence.values());
  const superseded = new Set<string>();
  const keys = new Map<string, string>();
  for (const { meta } of pages) {
    keys.set(meta.type === 'memory' ? 'legacy:' + meta.id : meta.key, meta.id);
    if (meta.evidence.some((path) => old.has(path))) {
      blocked.add(meta.id);
      superseded.add(meta.id);
    }
  }
  const dependencies = new Map<string, string[]>();
  for (const { meta } of pages) {
    if (meta.type === 'wiki-page') {
      const related = new Set([...meta.links, ...Object.keys(meta.dependencies)]);
      dependencies.set(
        meta.id,
        [...related].flatMap((key) => keys.get(key) ?? [])
      );
    }
  }
  const supplied = new Set(
    inputs
      ?.map((id) => evidence.get(id))
      .filter((s): s is Evidence => !!s)
      .map(series)
  );
  const partial = inputs
    ? report.checks.filter((c) => c.status === 'current' && c.sources.some((s) => s.match === 'paragraph'))
    : [];
  // A redirect to another paragraph is not a replacement document. Only
  // exact current files on still-eligible pages can cover prior paths.
  const exact = new Set<string>();
  for (const check of report.checks) {
    if (!partial.length) break;
    for (const source of check.sources) {
      if (source.match !== 'file') continue;
      const item = evidence.get(source.id);
      if (item) exact.add(item.path);
    }
  }
  const missing = new Set<string>();
  let more = true;
  while (more) {
    more = false;
    if (partial.length) {
      const covered = new Set<string>();
      for (const [id, paths] of history)
        if (!blocked.has(id)) {
          for (const [path, next] of paths) if (next && exact.has(next)) covered.add(path);
        }
      for (const check of partial) {
        if (blocked.has(check.id)) continue;
        if (
          check.sources.some((s) => {
            if (s.match !== 'paragraph') return false;
            const prior = evidence.get(s.id);
            return !prior || (!covered.has(prior.path) && !supplied.has(series(prior)));
          })
        ) {
          missing.add(check.id);
          blocked.add(check.id);
          more = true;
        }
      }
    }
    for (const [id, parents] of dependencies) {
      if (blocked.has(id)) continue;
      if (parents.some((parent) => blocked.has(parent))) {
        blocked.add(id);
        more = true;
      }
    }
  }
  // Use the same dependency edges when explaining a missing input as when
  // excluding its consumers. A cycle need only be visited once per request.
  function missingSupport(id: string) {
    const visited = new Set([id]);
    for (const page of visited)
      for (const parent of dependencies.get(page) ?? []) {
        if (blocked.has(parent)) visited.add(parent);
      }
    return [...visited].filter((page) => missing.has(page));
  }
  return { blocked, superseded, old, missingSupport };
}
