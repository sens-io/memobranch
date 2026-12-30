import { exchangeDirectory, type BundleDirectoryAction } from './wiki-bundle-directory.js';
import { wikiBundle } from './wiki-bundle.js';
import { activeNow, contextBlock, contextSummary, currentDetail, expansionSchema, recordOf, referenceFor, referenceId, unavailable as missingReference } from './context-layers.js';
import { projectImpact } from './project-impact.js';
import { checkMemory, type CheckCandidates } from './project-check.js';
import { handoff } from './handoff.js';
import { checkReferences, openProject, overlappingReferences, projectAction, projectChecks, projectError, projectNotice, sourceBody, type GitProject, type ProjectReport, type ProjectSnapshot, type ProjectPage } from './git-project.js';
import { memoryBranch } from './memory-branch.js';
import { inspectGraph, graphInput } from './wiki-graph.js';
import { inspectRecall, debugOptions, type RecallDecision } from './recall-debug.js';
import { rankingFactor } from './adaptive-recall.js';
import { existsSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { basename, join, posix, relative, resolve } from 'node:path';
import { z } from 'zod';
import { OperationsTelemetry } from './audit.js';
import { packContext, type ContextBlock, type ContextBudgetOptions, type ContextBudgetReport } from './context-budget.js';
import { defaultVaultConfig, migrateVaultConfig, readVaultConfig } from './config.js';
import { assertManagedDocument } from './document-schema.js';
import { EncryptionManager, isEncryptedEnvelope, type EncryptedEnvelopeMeta } from './encryption.js';
import { AgentMemoryError } from './errors.js';
import { asEvidenceDocument, evidenceDigest, evidenceDigestVersion, pdfEvidenceDigest, processedPdfEvidenceDigest, wikiImportEvidenceDigest } from './evidence.js';
import { assertPdfEvidence } from './pdf-evidence.js';
import { assertFactValidity, effectiveTimestamp, factEffectiveAt, factValidityConditions, type MemoriesAtOptions, type MemoryValidityUpdate } from './effective-time.js';
import { GitStore, validateRemote, type RemoteStatus } from './git-store.js';
import { LlmClient } from './llm.js';
import { extractMarkdownLinks, parseMarkdown, serializeMarkdown } from './markdown.js';
import { cancellationError, combineSignals, operationSignal, recordCommit, throwIfCancelled, withOperation, withoutCancellation } from './operation.js';
import { assertTenant, authorize, localAdminPrincipal, type Permission, type Principal } from './policy.js';
import { PersistentSearchIndex, type ReindexResult, type SearchOptions, type SearchResult } from './search.js';
import { publicSettings, settingsRevision, settingsSchema } from './settings.js';
import { sourceTimeline, type SourceTimelineOptions } from './source-timeline.js';
import { pendingTransactionCount, recoverTransactions, type RecoveryResult, VaultTransaction } from './transaction.js';
import type {
  Actor,
  CandidateMeta,
  DoctorReport,
  EvidenceMeta,
  MarkdownDocument,
  MemoryMeta,
  ProposedMemory,
  PdfOriginal,
  Scope,
  SearchHit,
  Sensitivity,
  VaultConfig,
} from './types.js';
import { scopes, sensitivities } from './types.js';
import { nowIso, resolveInside, sha256, shortId, slugify, unique, withFileLock, writeText } from './utils.js';
import { WikiJobs, invalidateWikiJobPlans, type WikiJobCeiling, type WikiJobInput, type WikiJobRunOptions } from './wiki-jobs.js';
import { defaultWikiInstructions, defaultWikiPurpose, generatedLinksMarker, WikiEngine, renderPublicWikiCatalog } from './wiki.js';
import { stableWikiJson, WikiProof } from './wiki-proof.js';
import { ExperienceEngine, type ExperienceTraceInput, type ExperiencePrepareOptions, type ExperiencePlan, type ExperienceSuite, type ExperienceRunner, type ExperienceSelection } from './experience.js';
import { AvailabilityEngine, type AvailabilityObserveOptions, type AvailabilityAtOptions, type AvailabilitySnapshot } from './knowledge-availability.js';
import type { WikiPageMeta } from './wiki-types.js';
import { assertSnapshotPath, snapshotOptions, snapshotReader, type WikiSnapshot, type WikiSnapshotOptions, type WikiDatedSnapshotOptions, type WikiSnapshotSupport } from './wiki-snapshot.js';
import { builtinWikiRuleId, sourcePageEvidence, wikiPlanSchema } from './wiki-schema.js';
import { assertMergeTime, mergeOptionsSchema, type WikiMergeOptions } from './wiki-merge.js';
import { assertWikiIntegrationTime, wikiIntegrationOptionsSchema, type WikiIntegrationOptions } from './wiki-integration.js';
import { reviewDiff } from './review-diff.js';
import { assertWikiImportTime, isWikiImportUri, readWikiImportArtifact, wikiImportRestrictions } from './wiki-import-artifact.js';

export interface MemoryVaultOptions {
  project?: GitProject;
  /** @internal Do not inherit Git paths or user configuration in a disposable demo. */
  isolatedGit?: boolean;
  llm?: LlmClient;
  principal?: Principal;
  masterKey?: string;
}

export interface CaptureOptions {
  content: string;
  actor?: Actor;
  sourceUri?: string;
  scope?: Scope;
  sensitivity?: Sensitivity;
  extract?: boolean;
  pdfOriginal?: PdfOriginal;
}

export interface CaptureResult {
  evidenceId: string;
  evidencePath: string;
  duplicate: boolean;
  candidates: Array<{ id: string; path: string }>;
  commit: string | null;
}

export interface ConsolidationResult {
  promoted: string[];
  merged: string[];
  conflicts: string[];
  deferred: string[];
  commit: string | null;
}

export interface RecallResult {
  diagnostic?: ReturnType<typeof contextSummary>;
  project?: ProjectReport;
  text: string;
  memories: SearchHit[];
  wikiPages: Array<{ key: string; id: string; path: string; revision: number; body: string; conditions: string[]; uncertainty: string[]; evidence: string[]; validFrom?: string; validUntil?: string; expiresAt?: string }>;
  truncated: boolean;
  budget?: ContextBudgetReport;
}

interface ErasureIntent {
  version: 1;
  id: string;
  path: string;
  scope: Scope;
  createdAt: string;
  requestedAt: string;
  actor: Actor;
  reasonSha256?: string;
}

export class MemoryVault {
  readonly project: GitProject | undefined;
  readonly root: string;
  readonly git: GitStore;
  readonly llm: LlmClient;
  readonly principal: Principal;
  readonly encryption: EncryptionManager;
  readonly telemetry: OperationsTelemetry;
  private readonly journalKey: string | undefined;
  private activeTransaction: VaultTransaction | null = null;
  private activePermission: Permission | null = null;
  private cachedSearchIndex: { signature: string; value: PersistentSearchIndex } | null = null;
  private readonly readSnapshots = new AsyncLocalStorage<{ active: boolean }>();

  private wikiEngine(readSnapshot = <T>(permission: Permission, action: () => Promise<T>) => this.settledRead(action, permission)): WikiEngine {
    return new WikiEngine({
      project: this.project,
      principal: this.principal,
      llm: this.llm,
      config: () => this.config(),
      readSnapshot,
      read: (directory, permission, selection) => this.readDirectory<Record<string, unknown>>(directory, permission, selection),
      scan: (directory, permission) => this.scanDirectory<Record<string, unknown>>(directory, permission),
      catalogMatches: () => this.wikiCatalogMatches(),
      sign: (value) => new WikiProof(this.root).sign(value),
      verify: (value, proof) => new WikiProof(this.root).verify(value, proof),
      write: (document, ordinaryOnly) => this.writeDocument(document, ordinaryOnly),
      log: async (operation, pageIds) => {
        const parentCommit = (await this.git.run(['rev-parse', 'HEAD'])).trim();
        // Opaque identities only: this globally visible journal must not expose logical keys.
        await this.appendManaged('log.md', `\n<!-- wiki-event ${JSON.stringify({ version: 1, at: nowIso(), operation, actor: safeLogToken(this.principal.id), pageIds, parentCommit })} -->\n`);
      },
      mutate: (permission, operation, action, validateBeforeCommit, noCommitIf, revalidateBeforeCommit) => this.withMutation(permission, this.principal, operation, `wiki: ${operation}`, action,
        undefined, { ...(revalidateBeforeCommit ? { revalidateBeforeCommit } : {}), ...(validateBeforeCommit ? { validateBeforeCommit } : {}), ...(noCommitIf ? { noCommitIf } : {}) }),
    });
  }

  async wikiBundleDirectory(input: BundleDirectoryAction) {
    return exchangeDirectory(this, input, (args, destination, publish) =>
      wikiBundle(this, this.wikiEngine(), args, (options,guard)=>this.captureGuarded(options,guard), destination, publish));
  }

  async wikiBundle(input: unknown, assertFits?: (value: unknown) => void) {
    return wikiBundle(this, this.wikiEngine(), input, (options,guard)=>this.captureGuarded(options,guard),
      'memory', undefined, assertFits);
  }

  async wikiCatalog() { return this.wikiEngine().catalog(); }
  async wikiGraph(options: z.input<typeof graphInput>) {
    const input = graphInput.safeParse(options);
    if (!input.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid Wiki graph request');
    const { key, at, commit } = input.data;
    if (at && commit) throw new AgentMemoryError('VALIDATION_FAILED', 'Choose one historical selector');
    if (at !== undefined || commit !== undefined) {
      const { snapshot, validate } = await this.wikiSnapshotWithValidation(at !== undefined ? { at, pageKeys: [key] } : { commit: commit!, pageKeys: [key] });
      const graph = inspectGraph(snapshot.pages, key);
      validate();
      return { ...graph, mode: 'historical-support' as const, commit: snapshot.commit, selection: snapshot.selection };
    }
    const identity = stableWikiJson(this.principal);
    const deadlines: number[] = [];
    const result = await this.settledRead(async () => {
      const pages = await this.wikiEngine().referencePages({});
      const focus = pages.find(p => (p.meta.type === 'memory' ? 'legacy:' + p.meta.id : p.meta.key) === key);
      if (!focus) throw new AgentMemoryError('NOT_FOUND', 'Wiki page unavailable');
      const log = await this.git.run(['log', '--first-parent', '-50', '--format=%H %cI', '--', focus.path]);
      const timeline: Array<{ commit: string; committedAt: string }> = [];
      for (const line of log.split('\n').filter(Boolean).reverse()) {
        const [hash, time] = line.split(' ');
        try {
          const { support } = await this.wikiSnapshotWithValidation({ commit: hash!, pageKeys: [key] });
          if (support.expiresAt) deadlines.push(Date.parse(support.expiresAt));
          timeline.push({ commit: hash!, committedAt: time! });
        } catch (error) {
          throwIfCancelled();
          if (!(error instanceof AgentMemoryError) || !['AUTHORIZATION_DENIED','NOT_FOUND','VALIDATION_FAILED','CONTENT_TOO_LARGE','ENCRYPTION_KEY_UNAVAILABLE'].includes(error.code)) throw error;
        }
      }
      const graph = inspectGraph(pages, key);
      const selected = new Set(graph.nodes.map(n => n.key));
      for (const { meta } of pages) {
        if (!selected.has(meta.type === 'memory' ? 'legacy:' + meta.id : meta.key)) continue;
        if (meta.expiresAt) deadlines.push(Date.parse(meta.expiresAt));
        if (meta.type === 'memory' && meta.validUntil) deadlines.push(Date.parse(meta.validUntil));
      }
      return { timeline, ...graph, mode: 'current' as const };
    });
    throwIfCancelled();
    if (identity !== stableWikiJson(this.principal) || deadlines.some(end => Date.now() >= end)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Graph authority or availability changed during inspection');
    }
    return result;
  }
  async wikiSnapshot(options: WikiSnapshotOptions | WikiDatedSnapshotOptions): Promise<WikiSnapshot> {
    const result = await this.readWikiSnapshot(options); result.validate(); return result.snapshot;
  }

  /** @internal Adapters with further asynchronous checks must validate again immediately before returning. */
  async wikiSnapshotWithValidation(options: WikiSnapshotOptions | WikiDatedSnapshotOptions) {
    const result = await this.readWikiSnapshot(options); result.validate();
    return { snapshot: result.snapshot, validate: result.validate, support: result.support };
  }

  private async readWikiSnapshot(options: WikiSnapshotOptions | WikiDatedSnapshotOptions): Promise<AvailabilitySnapshot & { support: WikiSnapshotSupport }> {
    authorize(this.principal, 'read');
    const input = snapshotOptions(options);
    let validateTime = () => {};
    let documentHashes: Array<{ path: string; hash: string }> = [];
    let builtinRulesHash: string | null = null;
    let support: WikiSnapshotSupport | undefined;
    const action = () => this.settledRead<WikiSnapshot>(async () => {
      const config = await this.config();
      const erasures = join(this.root, '.amem', 'erasures');
      if (existsSync(erasures)) {
        const state = await lstat(erasures);
        if (!state.isDirectory() || state.isSymbolicLink() || (await readdir(erasures)).some(name => name.endsWith('.json'))) {
          throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Recover pending erasure before reading a Wiki snapshot');
        }
      }
      const reader = await snapshotReader(this.git, input.at === undefined ? input.commit : { at: input.at }, config);
      const selection = { includeSensitive: input.includeSensitive === true, includeSecret: input.includeSecret === true };
      const available = (await this.wikiEngine().referencePages(selection)).filter(page => page.meta.type !== 'memory' || factEffectiveAt(page.meta));
      const keyOf = (page: MarkdownDocument<MemoryMeta | WikiPageMeta>) => page.meta.type === 'memory' ? `legacy:${page.meta.id}` : page.meta.key;
      const current = new Map(available.map(page => [keyOf(page), page]));
      const documents = new Map<string, MarkdownDocument<Record<string, unknown>>>();
      const unavailable = () => new AgentMemoryError('NOT_FOUND', 'Wiki snapshot or a required dependency is unavailable');
      const read = async (path: string) => {
        if (documents.has(path)) return documents.get(path)!;
        assertSnapshotPath(path);
        // Authorize the current envelope before reading/decrypting its old blob.
        const projection = parseMarkdown<Record<string, unknown>>(await readFile(resolveInside(this.root, path), 'utf8'));
        authorize(this.principal, 'read', { scope: scopeOf(projection.meta), sensitivity: sensitivityOf(projection.meta), tenantId: config.tenantId });
        if (projection.meta.sensitivity === 'sensitive' && !selection.includeSensitive || projection.meta.sensitivity === 'secret' && !selection.includeSecret) throw unavailable();
        const live = await this.readDocument<Record<string, unknown>>(path);
        const parsed = parseMarkdown<Record<string, unknown>>(await reader.read(path));
        authorize(this.principal, 'read', { scope: scopeOf(parsed.meta), sensitivity: sensitivityOf(parsed.meta), tenantId: config.tenantId });
        for (const meta of [live.meta, parsed.meta]) {
          if (meta.sensitivity === 'sensitive' && input.includeSensitive !== true || meta.sensitivity === 'secret' && input.includeSecret !== true) throw unavailable();
        }
        const old = await this.materializeDocument<Record<string, unknown>>(path, parsed, { config });
        authorize(this.principal, 'read', { scope: scopeOf(old.meta), sensitivity: sensitivityOf(old.meta), tenantId: config.tenantId });
        if (old.meta.id !== live.meta.id || old.meta.type !== live.meta.type) throw unavailable();
        if (old.meta.type === 'evidence' && (old.meta.sha256 !== live.meta.sha256 || old.body !== live.body)) throw unavailable();
        documents.set(path, old);
        return old;
      };
      const pending = [...input.pageKeys], visited = new Set<string>();
      while (pending.length) {
        throwIfCancelled();
        const key = pending.shift()!;
        if (visited.has(key)) continue;
        if (visited.size >= 50) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Wiki snapshot exceeds 50 dependent pages');
        visited.add(key);
        const live = current.get(key);
        if (!live) throw unavailable();
        const page = await read(live.path);
        if (keyOf(page as unknown as MarkdownDocument<MemoryMeta | WikiPageMeta>) !== key) throw unavailable();
        const meta = page.meta as unknown as MemoryMeta | WikiPageMeta;
        if (meta.type === 'memory' && !factEffectiveAt(meta)) throw unavailable();
        for (const path of meta.evidence) await read(path);
        if (meta.type === 'wiki-page') {
          pending.push(...meta.links, ...Object.keys(meta.dependencies));
          for (const id of Object.keys(meta.rules)) if (id !== builtinWikiRuleId) await read(`wiki/.meta/${id}.md`);
        }
      }
      const forbidden = async (): Promise<never> => { throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Wiki revision views are read-only'); };
      const historic = new WikiEngine({ principal: this.principal, llm: this.llm, config: async () => config,
        readSnapshot: (_permission, action) => action(),
        read: async directory => [...documents.values()].filter(document => document.path.startsWith(`${directory}/`)),
        scan: forbidden, catalogMatches: async () => true, sign: forbidden, verify: forbidden, write: forbidden, log: forbidden, mutate: forbidden });
      const pages = await historic.referencePages(selection);
      if (pages.length !== visited.size || pages.some(page => !visited.has(keyOf(page)))) throw unavailable();
      await reader.finish();
      const checkedPages = [...pages, ...[...visited].map(key => current.get(key)!)];
      const from = checkedPages.flatMap(page => page.meta.type === 'memory' && page.meta.validFrom ? [page.meta.validFrom] : []).sort((a,b) => Date.parse(b)-Date.parse(a))[0];
      const until = checkedPages.flatMap(page => [page.meta.expiresAt, ...(page.meta.type === 'memory' ? [page.meta.validUntil] : [])])
        .filter((value): value is string => Boolean(value)).sort((a,b) => Date.parse(a)-Date.parse(b))[0];
      support = { scope: scopes[Math.min(...checkedPages.map(page => scopes.indexOf(page.meta.scope)))]!,
        sensitivity: sensitivities[Math.max(...checkedPages.map(page => sensitivities.indexOf(page.meta.sensitivity)))]!,
        conditions: unique(checkedPages.flatMap(page => [...page.meta.conditions, ...(page.meta.type === 'memory' ? factValidityConditions(page.meta) : [])])),
        uncertainty: unique(checkedPages.flatMap(page => page.meta.type === 'wiki-page' ? page.meta.uncertainty : page.meta.status === 'conflicted' ? ['Current or historical ordinary memory has unresolved conflict.'] : [])),
        conflicted: checkedPages.some(page => page.meta.status === 'conflicted'), ...(from ? { validFrom: from } : {}), ...(until ? { expiresAt: until } : {}) };
      validateTime = () => {
        const now = Date.now();
        for (const page of checkedPages) {
          if ((page.meta.expiresAt && Date.parse(page.meta.expiresAt) <= now) || (page.meta.type === 'memory' && !factEffectiveAt(page.meta, now))) throw unavailable();
        }
      };
      validateTime();
      documentHashes = [...documents.values()].map(doc => ({ path: doc.path, hash: sha256(stableWikiJson({ meta: doc.meta, body: doc.body })) }));
      builtinRulesHash = pages.some(page => page.meta.type === 'wiki-page' && page.meta.rules[builtinWikiRuleId] === 1)
        ? sha256(stableWikiJson({ id: builtinWikiRuleId, revision: 1, purpose: defaultWikiPurpose, instructions: defaultWikiInstructions })) : null;
      return { version: 1, kind: 'wiki-revision-view', commit: reader.commit, authorityHead: reader.head, checkedAt: nowIso(), requestedKeys: [...input.pageKeys],
        ...(reader.selection ? { selection: reader.selection } : {}),
        pages: pages.sort((a, b) => a.path.localeCompare(b.path)).map(page => ({ ...page, currentRevision: current.get(keyOf(page))!.meta.revision })),
        sources: [...documents.values()].filter(document => document.meta.type === 'evidence').map(document => ({ id: String(document.meta.id), path: document.path, sha256: String(document.meta.sha256) })).sort((a, b) => a.path.localeCompare(b.path)),
        rules: [...documents.values()].filter(document => document.meta.type === 'wiki-rules').map(document => ({ id: String(document.meta.id), revision: Number(document.meta.revision) }))
          .concat(pages.some(page => page.meta.type === 'wiki-page' && page.meta.rules[builtinWikiRuleId] === 1) ? [{ id: builtinWikiRuleId, revision: 1 }] : []).sort((a, b) => a.id.localeCompare(b.id)),
        warnings: ['Historical committed content, not current advice or fact-effective history. Current access and lifecycle checks apply on every read.',
          'This result is a local read-only view, not a share token, revocable offline export, backup or approval. Previously copied content cannot be recalled.',
          ...(reader.selection ? ['Selected by mutable Git committer timestamps along current HEAD first-parent ancestry, not author time, page dates or what an agent actually knew. Backdated commits and non-monotonic clocks can change this selection.'] : [])] };
    });
    const finish = async () => {
      const result = await action();
      // Releasing the lock performs asynchronous cleanup after the inner checks.
      throwIfCancelled();
      validateTime();
      if (!support) throw new AgentMemoryError('VALIDATION_FAILED', 'Wiki snapshot support is unavailable');
      return { snapshot: result, documentHashes, builtinRulesHash, support, validate: () => {
        throwIfCancelled(); if (input.signal?.aborted) throw cancellationError(); validateTime();
      } };
    };
    if (!input.signal) return finish();
    const parent = operationSignal(), combined = combineSignals(parent ? [parent, input.signal] : [input.signal]);
    try { return await withOperation(combined.signal, finish); } finally { combined.dispose(); }
  }
  async wikiRules() { return this.wikiEngine().rules(); }
  async wikiMergePrepare(options: WikiMergeOptions) {
    authorize(this.principal, 'read'); authorize(this.principal, 'write');
    const parsed = mergeOptionsSchema.safeParse(options);
    if (!parsed.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid bounded manual Wiki merge input');
    const input = parsed.data;
    const action = () => this.settledRead(async () => {
      const base = await this.wikiSnapshot({ commit: input.fromCommit, pageKeys: [input.pageKey],
        includeSensitive: input.includeSensitive === true, includeSecret: input.includeSecret === true });
      const current = await this.wikiEngine().pageByKey(input.pageKey, { includeSensitive: input.includeSensitive === true, includeSecret: input.includeSecret === true });
      const plan = await this.wikiEngine().manualMerge(input, base);
      const preview = await this.wikiEngine().preview(plan);
      const original = base.pages.find(page => page.meta.type === 'wiki-page' && page.meta.key === input.pageKey)!;
      return { plan, preview, comparison: { base, current, diff: reviewDiff(original.body, current.body) } };
    });
    const finish = async () => {
      const result = await action();
      throwIfCancelled(); assertMergeTime(result.plan.merge!);
      return result;
    };
    if (!input.signal) return finish();
    const parent = operationSignal(), combined = combineSignals(parent ? [parent, input.signal] : [input.signal]);
    try { return await withOperation(combined.signal, finish); } finally { combined.dispose(); }
  }
  async wikiIntegrationPrepare(options: WikiIntegrationOptions) {
    authorize(this.principal, 'read'); authorize(this.principal, 'write');
    const parsed = wikiIntegrationOptionsSchema.safeParse(options);
    if (!parsed.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid bounded Wiki integration input');
    const input = parsed.data, identity = stableWikiJson(this.principal);
    const finish = async () => {
      const result = await this.settledRead(() => this.wikiEngine().manualIntegration(input));
      throwIfCancelled(); authorize(this.principal, 'read'); authorize(this.principal, 'write');
      if (stableWikiJson(this.principal) !== identity) throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Integration authority changed');
      assertWikiImportTime(wikiImportRestrictions(result.comparison.artifact));
      assertWikiIntegrationTime(result.plan.integration!);
      return result;
    };
    if (!input.signal) return finish();
    const parent = operationSignal(), combined = combineSignals(parent ? [parent, input.signal] : [input.signal]);
    try { return await withOperation(combined.signal, finish); } finally { combined.dispose(); }
  }
  async wikiSetRules(options: Parameters<WikiEngine['setRules']>[0]) { return this.wikiEngine().setRules(options); }
  async wikiMigrate() { return this.wikiEngine().migrate(); }
  async wikiIngest(options: Parameters<WikiEngine['ingest']>[0]) { return this.wikiEngine().ingest(options); }
  async wikiApply(plan: unknown, options: { signal?: AbortSignal } = {}) {
    const finish = async () => {
      const result = await this.wikiEngine().apply(plan);
      throwIfCancelled();
      return result;
    };
    if (!options.signal) return finish();
    const parent = operationSignal(), combined = combineSignals(parent ? [parent, options.signal] : [options.signal]);
    try { return await withOperation(combined.signal, finish); } finally { combined.dispose(); }
  }
  async wikiPreview(plan: unknown) {
    const parsed = wikiPlanSchema.safeParse(plan);
    if (!parsed.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid bounded Wiki data');
    const identity = stableWikiJson(this.principal);
    const result = await this.settledRead(() => this.wikiEngine().preview(parsed.data));
    throwIfCancelled();
    if (parsed.data.merge) assertMergeTime(parsed.data.merge);
    if (parsed.data.integration) {
      assertWikiIntegrationTime(parsed.data.integration); authorize(this.principal, 'read');
      if (stableWikiJson(this.principal) !== identity) throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Integration authority changed');
    }
    return result;
  }
  // A matching key in an unrelated, explicitly identified repository is
  // independent. Legacy, mixed or local evidence keeps global semantics.
  private async matchingMemories(candidate: Pick<CandidateMeta, 'scope' | 'kind' | 'key' | 'evidence'>, pages: ProjectPage[],
      evidence?: Map<string, MarkdownDocument<EvidenceMeta>>) {
    const matching: MarkdownDocument<MemoryMeta>[] = [];
    const project = async (paths: string[]) => {
      const repos = new Set<string>();
      for (const path of paths) {
        const doc = evidence ? evidence.get(path) : await this.readDocument<EvidenceMeta>(path, 'review');
        const uri = doc?.meta.sourceUri;
        if (!uri?.startsWith('git+file:') || !/\?project=[a-f0-9]{64}$/.test(uri)) return undefined;
        repos.add(uri.slice(-64));
      }
      return repos.size === 1 ? [...repos][0] : undefined;
    };
    const current = await project(candidate.evidence);
    for (const page of pages) {
      const m = page.meta;
      if (m.type !== 'memory' || !['active','conflicted'].includes(m.status) || m.scope !== candidate.scope ||
          m.kind !== candidate.kind || normalizeKey(m.key) !== normalizeKey(candidate.key)) continue;
      if (current) {
        const previous = m.projectReview?.projectId ?? await project(m.evidence);
        if (previous && current !== previous) continue;
      }
      matching.push(page as MarkdownDocument<MemoryMeta>);
    }
    return matching;
  }

  private async versionChoice(meta: CandidateMeta, pages: ProjectPage[], evidence: Map<string, MarkdownDocument<EvidenceMeta>>, snapshot: ProjectSnapshot) {
    const refs = (paths: string[]) => paths.map(p => evidence.get(p)).filter((s): s is MarkdownDocument<EvidenceMeta> =>
      !!s?.meta.sourceUri?.startsWith('git+file:'));
    const sources = refs(meta.evidence);
    if (meta.evidence.some(p => !evidence.has(p)) || sources.length !== 1 ||
        await snapshot.text(sources[0]!.meta.sourceUri!) !== sourceBody(sources[0]!)) return;
    const path = snapshot.path(sources[0]!.meta.sourceUri!);
    const previous = [];
    for (const old of await this.matchingMemories(meta, pages, evidence)) {
      const prior = refs(old.meta.evidence);
      const ended = intervalEnded(old.meta);
      if (ended && old.meta.projectReview) continue;
      if (old.meta.status !== 'active' || !prior.length || (!ended && prior.length !== 1 && !old.meta.projectReview) ||
          !path || prior.some(s => snapshot.path(s.meta.sourceUri!) !== path) ||
          (!ended && !['changed','historical'].includes((await checkReferences(old.meta, evidence, snapshot))?.status ?? ''))) return;
      previous.push({ old, id: prior[0]!.meta.id, ended });
    }
    return { id: sources[0]!.meta.id, previous };
  }

  private async hasCurrentAlternative(meta: MemoryMeta, pages: ProjectPage[], evidence: Map<string, MarkdownDocument<EvidenceMeta>>,
      project: ProjectSnapshot) {
    for (const { meta: other } of await this.matchingMemories(meta, pages, evidence)) {
      if (other.id === meta.id || intervalEnded(other)) continue;
      const status = (await checkReferences(other, evidence, project))?.status;
      if (!status || status === 'current' || overlappingReferences(meta, other, evidence, project)) return true;
    }
    return false;
  }

  /** An explicit review can extend one conclusion to one more version of
   * the same file. Neither an unsynced blob nor a second document qualifies. */
  private async alternateVersion(page: ProjectPage, pages: ProjectPage[], evidence: Map<string, MarkdownDocument<EvidenceMeta>>,
      byDigest: Map<string, MarkdownDocument<EvidenceMeta>>, project: ProjectSnapshot) {
    const m = page.meta;
    if (!activeNow(page) || m.projectReview?.historical || m.projectReview?.either ||
        m.evidence.some(p => !evidence.has(p))) return;
    const git = m.evidence.map(p => evidence.get(p)!).filter(s => s.meta.sourceUri?.startsWith('git+file:'));
    const prior = m.projectReview ? git.filter(s => m.projectReview!.sources.some(r => r.id === s.meta.id)) : git;
    const source = prior[0], uri = source?.meta.sourceUri;
    if (!source || prior.length !== 1 || !uri?.endsWith(project.tag) || git.some(s => s.meta.sourceUri !== uri) ||
        (await checkReferences(m, evidence, project))?.status !== 'changed') return;
    const current = await project.text(uri);
    if (!current) return;
    const next = byDigest.get(evidenceDigest(source.meta.scope, source.meta.sensitivity, uri, current));
    if (!next || next.meta.sourceUri !== uri || sourceBody(next) !== current || next.meta.id === source.meta.id ||
        (!m.evidence.includes(next.path) && m.evidence.length >= 100)) return;
    const projectReview = { projectId: project.projectId, commit: project.commit, historical: false, either: true as const,
      sources: [{ id: source.meta.id }, { id: next.meta.id }] };
    if (m.type === 'memory' && await this.hasCurrentAlternative({ ...m, projectReview, evidence: unique([...m.evidence, next.path]) }, pages, evidence, project)) return;
    return { from: source.meta.id, to: next.meta.id, next };
  }

  async projectStatus() {
    return this.settledRead(async () => {
      if (!this.project) return { configured: false as const };
      const snapshot = await openProject(this.project);
      const pages = await this.wikiEngine().referencePages({});
      const evidence = await this.readDirectory<EvidenceMeta>('evidence', 'read', {});
      const byPath = new Map(evidence.map(e => [e.path, e]));
      const { report } = await projectChecks(this.project, pages, byPath, snapshot);
      const candidates: string[] = [];
      const alternatives = new Map<string, { from: string; to: string }>();
      if (this.principal.permissions.some(p => p === 'admin' || p === 'review')) {
        const ordinary = await this.readDirectory<MemoryMeta>('wiki', 'read', {});
        const changed = new Set(report.checks.filter(c => c.status === 'changed').map(c => c.id));
        const byDigest = new Map(evidence.map(e => [e.meta.sha256, e]));
        for (const page of pages) if (changed.has(page.meta.id)) {
          const option = await this.alternateVersion(page, ordinary, byPath, byDigest, snapshot);
          if (option) alternatives.set(page.meta.id, { from: option.from, to: option.to });
        }
        for (const { meta } of await this.readDirectory<CandidateMeta>('candidates', 'read', {})) {
          if (meta.status !== 'pending') continue;
          if (await this.versionChoice(meta, ordinary, byPath, snapshot)) candidates.push(meta.id);
        }
      }
      await snapshot.validate();
      const titles = new Map(pages.map(({ meta }) => [meta.id, { title: meta.type === 'memory' ? meta.key : meta.title,
        ...(alternatives.has(meta.id) && { alternate: alternatives.get(meta.id)! }),
        ...(meta.projectReview?.either && { either: true }),
        reviewable: meta.status === 'active' && meta.evidence.every(path => {
          const uri = byPath.get(path)?.meta.sourceUri;
          return !uri?.startsWith('git+file:') || !!snapshot.path(uri);
        }) }]));
      return { configured: true as const, candidates, ...report, checks: report.checks.map(item => ({ ...item, ...titles.get(item.id) })) };
    });
  }

  /** Review is local and explicit. A new version must demonstrably differ from the
   * other live versions of the same key at the same source location. */
  async reviewProject(input: unknown) {
    const parsed = projectAction.safeParse(input);
    if (!parsed.success || !this.project) projectError();
    const action = parsed.data, identity = stableWikiJson(this.principal);
    authorize(this.principal, 'read');
    authorize(this.principal, 'review');
    const project = await openProject(this.project);
    if (action.commit !== project.commit) projectError();
    let reviewed: ProjectPage | undefined;
    const result = await this.withMutation('review', this.principal, 'project-review', 'memory: review project references', async () => {
      const evidence = new Map((await this.readDirectory<EvidenceMeta>('evidence', 'read', {})).map(e => [e.path, e]));
      const gitSources = (paths: string[]) => {
        const sources = paths.map(path => evidence.get(path) ?? projectError());
        for (const source of sources) authorize(this.principal, 'review', source.meta);
        return sources.filter(s => s.meta.sourceUri?.startsWith('git+file:'));
      };
      const base = { projectId: project.projectId, commit: project.commit, historical: false };
      const pages = (await this.readDirectory<MemoryMeta | WikiPageMeta>('wiki', 'read', {}))
        .filter(p => (p.meta.type === 'memory' || p.meta.type === 'wiki-page') && ['active','conflicted'].includes(p.meta.status));
      if (action.action === 'review' || action.action === 'both') {
        const page = pages.find(p => p.meta.id === action.id && p.meta.status === 'active') ?? projectError();
        const meta = page.meta;
        authorize(this.principal, 'review', meta);
        const git = gitSources(meta.evidence);
        if (meta.revision !== action.revision || git.some(s => !project.path(s.meta.sourceUri!))) projectError();
        if (action.action === 'both') {
          const eligible = await this.wikiEngine().referencePages({});
          if (!eligible.some(p => p.meta.id === meta.id)) projectError();
          const byDigest = new Map([...evidence.values()].map(e => [e.meta.sha256, e]));
          const choice = await this.alternateVersion(page, pages, evidence, byDigest, project) ?? projectError();
          if (action.from !== choice.from || action.to !== choice.to) projectError();
          authorize(this.principal, 'review', choice.next.meta);
          const path = choice.next.path;
          if (!meta.evidence.includes(path)) {
            meta.evidence = [...meta.evidence, path].sort();
            if (meta.type === 'memory') {
              page.body += '\n- [' + basename(path) + '](' + relativeLink(page.path, path) + ')';
            } else {
              const start = generatedLinksMarker + '\n\n## Source evidence\n\n';
              const at = page.body.indexOf(start);
              const end = page.body.indexOf('\n\n## Related pages\n\n', at + start.length);
              if (at < 0 || end < 0) projectError();
              const links = meta.evidence.map(p => '- [' + basename(p, '.md') + '](' + relativeLink(page.path, p) + ')');
              page.body = page.body.slice(0, at + start.length) + links.join('\n') + page.body.slice(end);
            }
            if (page.body.length > (await this.config()).limits.maxContentCharacters) projectError();
          }
          meta.projectReview = { ...base, either: true, sources: [{ id: action.from }, { id: action.to }] };
          reviewed = page;
        } else {
          if (action.sources.some(s => !git.some(g => g.meta.id === s.id))) projectError();
          meta.projectReview = { ...base, sources: action.sources, historical: action.historical };
          if (meta.type === 'memory' && !action.historical && await this.hasCurrentAlternative(meta, pages, evidence, project)) projectError();
        }
        const expected = meta.projectReview.historical ? 'historical' : 'current';
        if ((await checkReferences(meta, evidence, project))?.status !== expected) projectError();
        meta.revision++;
        meta.updatedAt = nowIso();
        assertManagedDocument(page as unknown as MarkdownDocument<Record<string, unknown>>);
        await this.writeDocument(page);
        await this.appendLog('project-review', this.principal, safeLogToken(meta.id));
        return { id: meta.id, revision: meta.revision };
      }
      const candidate = (await this.readDirectory<CandidateMeta>('candidates', 'read', {}))
        .find(c => c.meta.id === action.candidate && c.meta.status === 'pending') ?? projectError();
      authorize(this.principal, 'review', candidate.meta);
      gitSources(candidate.meta.evidence);
      const choice = await this.versionChoice(candidate.meta, pages, evidence, project) ?? projectError();
      const review = { ...base, sources: [{ id: choice.id }] };
      for (const { old, id, ended } of choice.previous) {
        const m = old.meta;
        authorize(this.principal, 'review', m);
        gitSources(m.evidence);
        if (!m.projectReview) {
          // Extending a retired, previously unversioned record must not
          // silently revive it alongside this newly approved version.
          m.projectReview = { ...base, historical: ended, sources: [{ id }] };
          m.revision++; m.updatedAt = nowIso();
          await this.writeDocument(old);
        }
      }
      const created = await this.promoteCandidate(candidate, [], true);
      created.meta.projectReview = review;
      await this.writeDocument(created);
      await this.appendLog('project-approve', this.principal, safeLogToken(created.meta.id));
      return { id: created.meta.id, revision: created.meta.revision };
    }, undefined, { revalidateBeforeCommit: project.validate, validateBeforeCommit: () => {
      if (identity !== stableWikiJson(this.principal) || (reviewed && !activeNow(reviewed))) projectError();
    } });
    return { ...result.value, commit: result.commit };
  }

  private async checkedProject(pages: ProjectPage[], options: SearchOptions, wiki = this.wikiEngine(), strict = false) {
    const targets = new Set(pages.map(p => p.meta.id));
    const checked = [...pages];
    if (pages.some(p => p.meta.type === 'wiki-page' && (p.meta.links.length || Object.keys(p.meta.dependencies).length))) {
      const byKey = new Map((await wiki.referencePages(options)).map(p =>
        [p.meta.type === 'memory' ? 'legacy:' + p.meta.id : p.meta.key, p]));
      const seen = new Set(targets);
      for (const { meta } of checked) if (meta.type === 'wiki-page') {
        for (const key of [...meta.links, ...Object.keys(meta.dependencies)]) {
          const page = byKey.get(key) ?? projectError();
          if (!seen.has(page.meta.id)) { seen.add(page.meta.id); checked.push(page); }
        }
      }
    }
    if (!this.project && !checked.some(p => p.meta.projectReview)) return undefined;
    const evidence = new Map<string, MarkdownDocument<EvidenceMeta>>();
    for (const path of unique(checked.flatMap(p => p.meta.evidence))) {
      evidence.set(path, await this.readDocument<EvidenceMeta>(path, 'read', options));
    }
    const project = strict && this.project ? { ...this.project, mode:'enforce' as const } : this.project;
    const result = await projectChecks(project, checked, evidence);
    result.report.checks = result.report.checks.filter(c => targets.has(c.id));
    return { ...result, evidence };
  }

  async handoff(input: unknown) {
    return handoff(this, input, id => this.experienceEngine().validationSummary(id));
  }

  async memoryBranch(input: unknown) {
    return memoryBranch(this, this.encryption, input, action => this.settledRead(action),
      (plan, check) => this.wikiEngine().apply(plan, check));
  }

  private wikiJobsEngine(): WikiJobs {
    const bound = async (ceiling: WikiJobCeiling, review = false) => {
      const config = await this.config();
      if (review) for (const scope of ceiling.scopes) authorize(this.principal, 'review', { tenantId: config.tenantId, scope, sensitivity: ceiling.maxSensitivity });
      return new MemoryVault(this.root, { ...(this.project ? { project: this.project } : {}), llm: this.llm, isolatedGit: this.git.isolated, ...(this.journalKey === undefined ? {} : { masterKey: this.journalKey }),
        principal: { id: this.principal.id, name: this.principal.name, tenantId: config.tenantId,
          ...(this.principal.email === undefined ? {} : { email: this.principal.email }),
          permissions: review ? ['read', 'review'] : ['read', 'write'], scopes: [...ceiling.scopes], maxSensitivity: ceiling.maxSensitivity } });
    };
    return new WikiJobs({ root: this.root, principal: this.principal, encryption: this.encryption, config: () => this.config(),
      // Queue/key state shares the writer lock, but never writes canonical knowledge.
      locked: action => this.settledRead(async () => {
        const erasures = join(this.root, '.amem', 'erasures');
        if (existsSync(erasures)) {
          const state = await lstat(erasures);
          if (!state.isDirectory() || state.isSymbolicLink() || (await readdir(erasures)).some(name => name.endsWith('.json'))) {
            throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Recover pending erasure before accessing Wiki jobs');
          }
        }
        return action();
      }),
      evidence: async (ids, ceiling) => {
        const records = await (await bound(ceiling)).readDirectory<Record<string, unknown>>('evidence');
        const available = new Set(records.filter(record => record.meta.type === 'evidence').map(record => record.meta.id));
        if (ids.some(id => !available.has(id))) throw new AgentMemoryError('NOT_FOUND', 'Wiki job source is unavailable');
      },
      compile: async (input, ceiling, maintenance) => {
        const restricted = await bound(ceiling);
        if (!maintenance) return restricted.wikiIngest({ ...input, apply: false });
        if (!restricted.project) projectError();
        const project = await openProject(restricted.project);
        if (project.projectId !== maintenance.projectId || project.commit !== maintenance.commit) projectError();
        const result = await restricted.wikiEngine().ingest(input, true);
        await project.validate();
        return result;
      },
      preview: async (plan, ceiling) => {
        const restricted = await bound(ceiling);
        // Jobs already hold this instance's settled read. Reuse that real
        // snapshot, but retain the restricted vault's own authority checks.
        return restricted.wikiEngine((permission, action) => this.settledRead(async () => {
          authorize(restricted.principal, permission);
          await restricted.config();
          return action();
        }, permission)).preview(plan);
      },
      apply: async (plan, ceiling) => (await bound(ceiling, true)).wikiApply(plan),
    });
  }
  async wikiEnqueue(input: WikiJobInput) { return this.wikiJobsEngine().enqueue(input); }
  async wikiJobs() { return this.wikiJobsEngine().list(); }
  async wikiJob(id: string) { return this.wikiJobsEngine().get(id); }
  async wikiRunJob(options: WikiJobRunOptions = {}) { return this.wikiJobsEngine().run(options); }
  async wikiCancelJob(id: string) { return this.wikiJobsEngine().cancel(id); }
  async wikiRetryJob(id: string) { return this.wikiJobsEngine().retry(id); }
  async wikiJobPlan(id: string) { return this.wikiJobsEngine().plan(id); }
  async wikiPreviewJob(id: string) { return this.wikiJobsEngine().preview(id); }
  async wikiReviewJob(id: string) { return this.wikiJobsEngine().review(id); }
  async wikiApplyJob(id: string, expectedProof?: string) { return this.wikiJobsEngine().apply(id, expectedProof); }
  async wikiRemoveJob(id: string) { return this.wikiJobsEngine().remove(id); }
  async wikiCorrect(key: string, instruction: string, options: { expectedRevision?: number } = {}) {
    authorize(this.principal, 'read');
    authorize(this.principal, 'write');
    const config = await this.config();
    if (typeof key !== 'string' || !key.trim() || key.length > 200 || key.startsWith('legacy:')
        || typeof instruction !== 'string' || !instruction.trim() || instruction.length > config.limits.maxContentCharacters) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'A current Wiki key and bounded correction instruction are required');
    }
    const target = await this.settledRead(() => this.wikiEngine().correctionTarget(key));
    if (options.expectedRevision !== undefined && (!Number.isSafeInteger(options.expectedRevision)
      || options.expectedRevision < 1 || target.meta.revision !== options.expectedRevision)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Wiki correction target changed; reload its current revision');
    }
    // Captured evidence intentionally survives a later planning failure; it is
    // not canonical knowledge and cannot be silently approved by this method.
    const captured = await this.capture({ content: instruction.trim(), extract: false,
      sourceUri: `memobranch:correction:${target.meta.id}:${target.meta.revision}`,
      scope: target.meta.scope, sensitivity: target.meta.sensitivity });
    const plan = await this.settledRead(() => this.wikiEngine().correct({ key, evidenceId: captured.evidenceId, expectedRevision: target.meta.revision }));
    return { evidenceId: captured.evidenceId, evidenceCommit: captured.commit, plan, commit: null };
  }
  async wikiQuery(question: string, options: Parameters<WikiEngine['query']>[1] = {}) { return this.wikiEngine().query(question, options); }
  async wikiFile(result: unknown, options: Parameters<WikiEngine['file']>[1]) { return this.wikiEngine().file(result, options); }
  async wikiLint(options: Parameters<WikiEngine['lint']>[0] = {}) { return this.wikiEngine().lint(options); }
  async wikiRevoke(key: string, reason: string) { return this.wikiEngine().revoke(key, reason); }

  constructor(root = process.cwd(), options: MemoryVaultOptions | LlmClient = {}) {
    this.root = resolve(root);
    const normalized = options instanceof LlmClient ? { llm: options } : options;
    this.project = normalized.project && Object.freeze({ ...normalized.project });
    this.llm = normalized.llm ?? new LlmClient();
    this.principal = normalized.principal ?? localAdminPrincipal();
    this.git = new GitStore(this.root, normalized.isolatedGit);
    this.journalKey = normalized.masterKey ?? process.env.AMEM_MASTER_KEY;
    this.encryption = new EncryptionManager(this.root, this.journalKey);
    this.telemetry = new OperationsTelemetry(this.root);
  }

  async initialize(name = basename(this.root)): Promise<{ created: boolean; commit: string | null }> {
    authorize(this.principal, 'maintain', { tenantId: this.principal.tenantId ?? 'local-admin' });
    await mkdir(this.root, { recursive: true });
    return withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      if (await this.git.pendingSyncSnapshot()) await this.recoverPendingLocked('maintain');
      const configPath = join(this.root, 'agent-memory.json');
      if (existsSync(configPath)) {
        await this.config();
        await this.git.initialize();
        return { created: false, commit: null };
      }
      const timestamp = nowIso();
      const config = defaultVaultConfig(name, `vault-${shortId()}`, timestamp);
      if (this.principal.tenantId) config.tenantId = this.principal.tenantId;
      await Promise.all(['.amem', 'evidence', 'candidates', 'wiki'].map((directory) => mkdir(join(this.root, directory), { recursive: true })));
      await this.git.initialize();
      const transaction = await VaultTransaction.begin(
        this.root,
        this.git,
        this.principal,
        'init: create agent memory vault',
        this.journalKey,
        config.policy.requireEncryptionFor,
      );
      this.activeTransaction = transaction;
      this.activePermission = 'maintain';
      let ready = false;
      let commit: string | null;
      try {
        await this.writeManaged('agent-memory.json', `${JSON.stringify(config, null, 2)}\n`);
        await this.installAgentInstructions();
        await this.installRuntimeIgnore();
        await this.writeManaged('log.md', '# Memory log\n\nAppend-only audit journal for memory operations.\n');
        await this.rebuildGenerated(config);
        await this.appendManaged('log.md', `\n- ${timestamp} \`init\` by \`${this.principal.id}\`: initialized vault ${config.vaultId}\n`);
        throwIfCancelled();
        ready = true;
        commit = await withoutCancellation(() => transaction.commit());
        recordCommit('init', commit);
        throwIfCancelled();
      } catch (error) {
        if (!ready) await withoutCancellation(() => transaction.rollback());
        throw error;
      } finally {
        this.activeTransaction = null;
        this.activePermission = null;
      }
      await this.reindex(false);
      return { created: true, commit };
    });
  }

  async config(): Promise<VaultConfig> {
    throwIfCancelled();
    this.assertInitialized();
    const config = await readVaultConfig(this.root);
    assertTenant(this.principal, config.tenantId);
    return config;
  }

  async settings() {
    authorize(this.principal, 'read');
    const config = await this.config();
    return { revision: settingsRevision(config), values: publicSettings(config) };
  }

  async updateSettings(values: unknown, expectedRevision: string) {
    authorize(this.principal, 'admin');
    const parsed = settingsSchema.safeParse(values);
    if (!parsed.success || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid settings or revision');
    }
    const result = await this.withMutation('admin', this.principal, 'settings', 'config: update operational settings', async () => {
      const current = await this.config();
      if (settingsRevision(current) !== expectedRevision) throw new AgentMemoryError('VALIDATION_FAILED', 'Settings changed; reload before saving');
      const next = { ...current, ...parsed.data,
        index: { ...current.index, ...parsed.data.index },
        maintenance: { ...current.maintenance, ...parsed.data.maintenance },
        limits: { ...current.limits, ...parsed.data.limits },
      };
      await this.writeManaged('agent-memory.json', `${JSON.stringify(next, null, 2)}\n`);
      await this.appendLog('settings', this.principal, 'updated operational settings');
      return { revision: settingsRevision(next), values: publicSettings(next) };
    });
    return { ...result.value, commit: result.commit };
  }

  async listRecords(options: { collection: 'evidence' | 'candidates' | 'memories'; offset?: number; limit?: number; query?: string; status?: string;
    selection?: ExperienceSelection }) {
    authorize(this.principal, 'read');
    const { collection, offset = 0, limit = 30, query = '', status = '' } = options;
    if (!['evidence', 'candidates', 'memories'].includes(collection) || !Number.isInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100 || query.length > 200 || status.length > 30) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid record listing options');
    }
    const kind = collection === 'memories' ? 'memory' : collection === 'candidates' ? 'memory-candidate' : 'evidence';
    if (options.selection && (Object.keys(options.selection).some(key => !['includeSensitive', 'includeSecret'].includes(key)) ||
        Object.values(options.selection).some(value => value !== undefined && typeof value !== 'boolean'))) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid confidential record selection');
    }
    const selection = options.selection ? { includeSensitive: options.selection.includeSensitive === true, includeSecret: options.selection.includeSecret === true } : undefined;
    const docs = (await this.readDirectory<Record<string, unknown>>(collection === 'memories' ? 'wiki' : collection, 'read', selection))
      .filter(doc => doc.meta.type === kind && (!status || doc.meta.status === status) &&
        (!query || `${String(doc.meta.key ?? '')}\n${doc.body}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())))
      .sort((a, b) => String(b.meta.createdAt).localeCompare(String(a.meta.createdAt)) || a.path.localeCompare(b.path));
    return { total: docs.length, offset, limit, items: docs.slice(offset, offset + limit).map(doc => ({
      id: String(doc.meta.id), title: String(doc.meta.key ?? doc.meta.id), type: kind,
      scope: doc.meta.scope, sensitivity: doc.meta.sensitivity, status: doc.meta.status ?? 'immutable',
      createdAt: doc.meta.createdAt, snippet: doc.body.slice(0, 500),
      ...(kind === 'memory' ? { revision: doc.meta.revision, validFrom: doc.meta.validFrom ?? null, validUntil: doc.meta.validUntil ?? null } : {}),
    })) };
  }

  async migrate(): Promise<{ migrated: boolean; encrypted: number; evidenceDigests: number; commit: string | null }> {
    this.assertInitialized();
    authorize(this.principal, 'maintain');
    const original = JSON.parse(await readFile(join(this.root, 'agent-memory.json'), 'utf8')) as { version?: unknown };
    await this.git.initialize();
    const initialIntegrity = await this.git.integrity();
    if (initialIntegrity.head && initialIntegrity.dirty) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Commit or discard managed changes before migration');
    }
    const result = await this.withMutation('maintain', this.principal, 'migrate', 'maintenance: migrate vault', async () => {
      const migration = await migrateVaultConfig(this.root, (path, content) => this.writeManaged(path, content));
      let encrypted = 0;
      let evidenceDigests = 0;
      for (const directory of ['evidence', 'candidates', 'wiki']) {
        for (const file of await listMarkdown(resolveInside(this.root, directory))) {
          const path = toPosix(relative(this.root, file));
          const raw = await readFile(file, 'utf8');
          const outer = parseMarkdown<Record<string, unknown>>(raw);
          const document = await this.materializeDocument<Record<string, unknown>>(path, outer, {
            allowLegacyEvidence: true,
            allowPlaintextRequiredEncryption: true,
            config: migration.config,
          });
          let changed = false;
          if (path.startsWith('evidence/') && evidenceDigestVersion(document, { allowLegacyEvidence: true }) === 1) {
            const id = String(document.meta.id);
            const prefix = `# Evidence ${id}\n\n`;
            const legacySha256 = String(document.meta.sha256);
            document.meta.sha256 = evidenceDigest(
              scopeOf(document.meta),
              sensitivityOf(document.meta),
              typeof document.meta.sourceUri === 'string' ? document.meta.sourceUri : '',
              document.body.slice(prefix.length),
            );
            document.meta.digestVersion = 2;
            document.meta.legacySha256 = legacySha256;
            evidenceDigests += 1;
            changed = true;
          }
          const sensitivity = sensitivityOf(document.meta);
          if (migration.config.policy.requireEncryptionFor.includes(sensitivity) && !isEncryptedEnvelope(outer.meta)) {
            await this.writeDocument(document);
            encrypted += 1;
            changed = false;
          }
          if (changed) await this.writeDocument(document);
        }
      }
      await this.appendLog('migrate', this.principal, `config=${migration.migrated}; encrypted=${encrypted}; evidence-digests=${evidenceDigests}`);
      return { migrated: migration.migrated || original.version === 1 || encrypted > 0 || evidenceDigests > 0, encrypted, evidenceDigests };
    }, undefined, { allowLegacyEvidence: true, allowPlaintextRequiredEncryption: true });
    return { ...result.value, commit: result.commit };
  }

  async capture(options: CaptureOptions): Promise<CaptureResult> {
    return this.captureGuarded(options);
  }

  /** @internal Trusted local PDF adapter only; guards never come from serialized requests. */
  async capturePdfImport(options: CaptureOptions, guard: { revalidate(): Promise<void>; validate(): void }): Promise<CaptureResult> {
    if (options.pdfOriginal?.version !== 2 || typeof guard?.revalidate !== 'function' || typeof guard?.validate !== 'function') {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Processed PDF import requires trusted runtime validation guards');
    }
    return this.captureGuarded({ ...options, extract: false }, { ...guard, reuseExistingWithoutCommit: true });
  }

  private async captureGuarded(options: CaptureOptions, guard?: { revalidate(): Promise<void>; validate(): void; reuseExistingWithoutCommit?: boolean; allowWikiImport?: boolean; committed?(id: string, commit: string | null): void }): Promise<CaptureResult> {
    this.assertInitialized();
    const config = await this.config();
    const content = options.content.trim();
    if (!content) throw new AgentMemoryError('VALIDATION_FAILED', 'Evidence content cannot be empty');
    if (content.length > config.limits.maxContentCharacters) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Evidence exceeds the configured content limit');
    const actor = options.actor ?? this.principal;
    const scope = options.scope ?? 'user';
    const sensitivity = options.sensitivity ?? 'internal';
    authorize(this.principal, 'write', { scope, sensitivity, tenantId: config.tenantId });
    const pdfOriginal = options.pdfOriginal === undefined ? undefined : structuredClone(options.pdfOriginal);
    const wikiImport = isWikiImportUri(options.sourceUri);
    if (wikiImport && guard?.allowWikiImport !== true) throw new AgentMemoryError('VALIDATION_FAILED', 'Reserved Wiki import sources require separate preparation and confirmed import');
    if (wikiImport && pdfOriginal !== undefined) throw new AgentMemoryError('VALIDATION_FAILED', 'Wiki imports cannot carry PDF attachments');
    if (pdfOriginal !== undefined) assertPdfEvidence(pdfOriginal, content);
    const digest = (wikiImport ? wikiImportEvidenceDigest : pdfOriginal === undefined ? evidenceDigest : pdfOriginal.version === 2 ? processedPdfEvidenceDigest : pdfEvidenceDigest)(scope, sensitivity, options.sourceUri ?? '', content);
    const evidenceId = `ev-${digest.slice(0, 12)}`;

    const mutation = await this.withMutation('write', actor, 'capture', `memory: capture ${evidenceId}`, async () => {
      const existing = await this.findById<EvidenceMeta>('evidence', evidenceId, 'write');
      if (existing) return { evidence: existing, duplicate: true };
      const timestamp = nowIso();
      const day = timestamp.slice(0, 10).replaceAll('-', '/');
      const path = `evidence/${day}/${timestamp.replaceAll(':', '').replaceAll('.', '')}-${evidenceId}.md`;
      const meta: EvidenceMeta = {
        id: evidenceId,
        type: 'evidence',
        createdAt: timestamp,
        actor: actor.id,
        ...(options.sourceUri ? { sourceUri: options.sourceUri } : {}),
        scope,
        sensitivity,
        sha256: digest,
        digestVersion: wikiImport ? 4 : pdfOriginal === undefined ? 2 : pdfOriginal.version === 2 ? 5 : 3,
        ...(pdfOriginal === undefined ? {} : { pdfOriginal }),
        immutable: true,
      };
      const evidence = { path, meta, body: `# Evidence ${evidenceId}\n\n${content}` };
      await this.writeDocument(evidence);
      await this.appendLog('capture', actor, `${evidenceId} (${scope}/${sensitivity})`);
      return { evidence, duplicate: false };
    }, undefined, guard ? { revalidateBeforeCommit: guard.revalidate, validateBeforeCommit: guard.validate,
      onCommitted: commit => guard.committed?.(evidenceId, commit),
      ...(guard.reuseExistingWithoutCommit ? { noCommitIf: value => value.duplicate } : {}) } : {});

    let candidates: Array<{ id: string; path: string }> = [];
    let commit = mutation.commit;
    throwIfCancelled();
    if (options.extract) {
      const extracted = await this.extract(mutation.value.evidence.meta.id, actor);
      candidates = extracted.candidates;
      commit = extracted.commit ?? commit;
    }
    return { evidenceId, evidencePath: mutation.value.evidence.path, duplicate: mutation.value.duplicate, candidates, commit };
  }

  /** @internal Trusted import adapter only; callbacks never come from a request. */
  async captureWikiImport(options: Pick<CaptureOptions, 'content' | 'sourceUri' | 'scope' | 'sensitivity'>,
    guard: { revalidate(): Promise<void>; validate(): void }) {
    const config = await this.config();
    for (const permission of ['read','write','review'] as const) authorize(this.principal, permission, {
      tenantId: config.tenantId, scope: options.scope ?? 'user', sensitivity: options.sensitivity ?? 'internal',
    });
    if (!isWikiImportUri(options.sourceUri) || typeof guard?.revalidate !== 'function' || typeof guard?.validate !== 'function') {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Wiki imports require trusted runtime validation guards');
    }
    return this.captureGuarded({ ...options, extract: false }, { ...guard, reuseExistingWithoutCommit: true, allowWikiImport: true });
  }

  private experienceEngine(): ExperienceEngine {
    const proof = new WikiProof(this.root);
    return new ExperienceEngine({
      project: this.project,
      principal: this.principal,
      config: () => this.config(),
      read: action => this.settledRead(action),
      evidence: (id, selection) => this.experienceEvidence(id, selection),
      sign: value => proof.sign(value), verify: (value, signature) => proof.verify(value, signature),
      capture: (options, guard) => this.captureGuarded(options, guard),
    });
  }

  private async experienceEvidence(id: string, selection: ExperienceSelection): Promise<MarkdownDocument<EvidenceMeta>> {
    const config = await this.config();
    authorize(this.principal, 'read', { tenantId: config.tenantId });
    let target: MarkdownDocument<Record<string, unknown>> | undefined;
    for (const file of await listMarkdown(resolveInside(this.root, 'evidence'))) {
      throwIfCancelled();
      const parsed = parseMarkdown<Record<string, unknown>>(await readFile(file, 'utf8'));
      if (parsed.meta.id !== id) continue;
      if (target) throw new AgentMemoryError('VALIDATION_FAILED', 'Experience evidence identity is ambiguous');
      target = { path: toPosix(relative(this.root, file)), ...parsed };
    }
    if (!target) throw new AgentMemoryError('NOT_FOUND', 'Experience evidence not found');
    const resource = { scope: scopeOf(target.meta), sensitivity: sensitivityOf(target.meta), tenantId: config.tenantId };
    try { authorize(this.principal, 'read', resource); }
    catch (error) {
      if (error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED') throw new AgentMemoryError('NOT_FOUND', 'Experience evidence not found');
      throw error;
    }
    if (resource.sensitivity === 'sensitive' && selection.includeSensitive !== true || resource.sensitivity === 'secret' && selection.includeSecret !== true) {
      throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Explicit confidential selection is required');
    }
    // Only the selected, authorized envelope reaches decryption. An unrelated
    // erased private record must not block a still-authorized experience read.
    const document = asEvidenceDocument(await this.materializeDocument<Record<string, unknown>>(target.path, target, { config }));
    authorize(this.principal, 'read', { scope: document.meta.scope, sensitivity: document.meta.sensitivity, tenantId: config.tenantId });
    return document;
  }

  async experienceCapture(input: ExperienceTraceInput, classification: { scope?: Scope; sensitivity?: Sensitivity } = {}) {
    return this.experienceEngine().capture(input, classification);
  }

  async experienceLearn(input: import('./experience.js').FailureLessonInput) {
    return this.experienceEngine().learn(input);
  }

  async experiencePrepare(options: ExperiencePrepareOptions) {
    return this.experienceEngine().prepare(options);
  }

  async experienceInspect(validationId: string, options: ExperienceSelection = {}) {
    return this.experienceEngine().inspect(validationId, options);
  }

  async experienceValidate(plan: ExperiencePlan, suite: ExperienceSuite, runner: ExperienceRunner,
    options: ExperienceSelection & { signal?: AbortSignal; timeoutMs?: number; previousValidationId?: string } = {}) {
    return this.experienceEngine().validate(plan, suite, runner, options);
  }

  async experienceExport(validationId: string, options: ExperienceSelection & { confirm: boolean }) {
    return this.experienceEngine().export(validationId, options);
  }

  private availabilityEngine() {
    return new AvailabilityEngine({
      principal: this.principal, config: () => this.config(), read: action => this.settledRead(action),
      snapshot: async (pageKeys, { includeSensitive, includeSecret }, commit) => this.readWikiSnapshot({ pageKeys, includeSensitive, includeSecret,
        commit: commit ?? await this.git.run(['rev-parse', 'HEAD']) }),
      document: (path, selection) => this.readDocument<Record<string, unknown>>(path, 'read', selection),
      records: async (selection, ids) => {
        if (ids) {
          const documents = [];
          for (const id of ids) documents.push(await this.experienceEvidence(id, selection) as unknown as MarkdownDocument<Record<string, unknown>>);
          return documents;
        }
        const documents: Array<MarkdownDocument<Record<string, unknown>>> = []; let bytes = 0;
        for (const file of await listMarkdown(resolveInside(this.root, 'evidence'))) {
          throwIfCancelled();
          let document;
          try { document = await this.readDocument<Record<string, unknown>>(toPosix(relative(this.root, file)), 'read', selection); }
          catch (error) { if (error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED') continue; throw error; }
          bytes += Buffer.byteLength(stableWikiJson(document), 'utf8');
          if (documents.length >= 2000 || bytes > 20_000_000) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Availability scan exceeds 2000 selected records or 20 MB; supply observationIds');
          documents.push(document);
        }
        return documents;
      },
      head: () => this.git.run(['rev-parse', 'HEAD']), sign: value => new WikiProof(this.root).sign(value),
      verify: (value, proof) => new WikiProof(this.root).verify(value, proof),
      capture: (options, guard) => this.captureGuarded(options, guard),
    });
  }

  async wikiObserveAvailability(options: AvailabilityObserveOptions) { return this.availabilityEngine().observe(options); }
  async wikiAsKnownAt(options: AvailabilityAtOptions) { return this.availabilityEngine().at(options); }

  async extract(evidenceId: string, actor: Actor = this.principal): Promise<{ candidates: Array<{ id: string; path: string }>; commit: string | null }> {
    this.assertInitialized();
    await this.config();
    authorize(this.principal, 'write');
    const evidence = await this.requireById<EvidenceMeta>('evidence', evidenceId, 'write');
    assertOrdinaryEvidence(evidence);
    const proposals = await this.llm.extractMemories(evidence.body, { scope: evidence.meta.scope, sensitivity: evidence.meta.sensitivity });
    throwIfCancelled();
    return this.proposeMany(proposals, [evidence.path], actor, `extract ${evidenceId}`);
  }

  async propose(proposal: ProposedMemory, evidence: string[] = [], actor: Actor = this.principal): Promise<{ id: string; path: string; duplicate: boolean; commit: string | null }> {
    const result = await this.proposeMany([proposal], evidence, actor, 'propose candidate');
    const first = result.candidates[0];
    if (!first) throw new AgentMemoryError('VALIDATION_FAILED', 'No candidate was created');
    return { ...first, duplicate: result.duplicates.includes(first.id), commit: result.commit };
  }

  private async proposeMany(
    proposals: ProposedMemory[],
    evidence: string[],
    actor: Actor,
    logDetail: string,
  ): Promise<{ candidates: Array<{ id: string; path: string }>; duplicates: string[]; commit: string | null }> {
    this.assertInitialized();
    const config = await this.config();
    const normalizedEvidence: string[] = [];
    const evidenceRestrictions: Array<{ scope: Scope; sensitivity: Sensitivity }> = [];
    for (const path of evidence) {
      const absolute = resolveInside(this.root, path);
      if (!existsSync(absolute)) throw new AgentMemoryError('NOT_FOUND', `Evidence path does not exist: ${path}`);
      const rootPath = toPosix(relative(this.root, absolute));
      if (!rootPath.startsWith('evidence/')) throw new AgentMemoryError('VALIDATION_FAILED', `Provenance must point into evidence/: ${path}`);
      const source = await this.readDocument<Record<string, unknown>>(rootPath, 'write');
      if (source.meta.type !== 'evidence' || source.meta.immutable !== true) throw new AgentMemoryError('VALIDATION_FAILED', `Provenance is not immutable evidence: ${path}`);
      assertOrdinaryEvidence(source as unknown as MarkdownDocument<EvidenceMeta>);
      normalizedEvidence.push(rootPath);
      evidenceRestrictions.push({ scope: scopeOf(source.meta), sensitivity: sensitivityOf(source.meta) });
    }
    const mutation = await this.withMutation('write', actor, 'propose', `memory: ${logDetail}`, async () => {
      const created: Array<{ id: string; path: string }> = [];
      const duplicates: string[] = [];
      // Legacy candidate IDs omitted derivation metadata. Compare full authorized
      // records as well, preserving exact retries without silently reusing a
      // differently classified/conditioned proposal or revealing hidden records.
      for (const proposal of proposals) {
        const constrained = constrainToEvidence(proposal, evidenceRestrictions);
        validateProposal(constrained, config.limits.maxContentCharacters);
        authorize(this.principal, 'write', { scope: constrained.scope, sensitivity: constrained.sensitivity, tenantId: config.tenantId });
        const signature = candidateIdentity(constrained, normalizedEvidence);
        const id = `cand-${shortId(signature)}`;
        const path = `candidates/${id}.md`;
        const legacyId = `cand-${shortId(`${constrained.scope}\0${constrained.kind}\0${constrained.key}\0${constrained.statement}\0${[...normalizedEvidence].sort().join('\0')}`)}`;
        let existing: MarkdownDocument<CandidateMeta> | undefined;
        for (const target of unique([path, `candidates/${legacyId}.md`])) {
          if (!existsSync(resolveInside(this.root, target))) continue;
          if (!(await lstat(resolveInside(this.root, target))).isFile()) {
            throw new AgentMemoryError('VALIDATION_FAILED', 'Candidate target must be a regular file');
          }
          const outer = parseMarkdown<Record<string, unknown>>(await readFile(resolveInside(this.root, target), 'utf8'));
          // Unrelated encrypted legacy records must neither require their key
          // nor disclose a duplicate hit for this differently classified input.
          if (scopeOf(outer.meta) !== constrained.scope || sensitivityOf(outer.meta) !== constrained.sensitivity) continue;
          const document = await this.readDocument<CandidateMeta>(target, 'write');
          if (candidateIdentity({ ...document.meta, statement: constrained.statement }, document.meta.evidence) === signature
              && document.body === candidateBody(document.meta, constrained.statement)) existing = document;
        }
        if (existing) {
          duplicates.push(existing.meta.id);
          created.push({ id: existing.meta.id, path: existing.path });
          continue;
        }
        if (existsSync(resolveInside(this.root, path))) {
          // A matching identifier alone is not sufficient proof of identity.
          throw new AgentMemoryError('VALIDATION_FAILED', 'Candidate identity is already occupied by a different record');
        }
        const timestamp = nowIso();
        const meta: CandidateMeta = {
          id,
          type: 'memory-candidate',
          createdAt: timestamp,
          updatedAt: timestamp,
          kind: constrained.kind,
          key: constrained.key.trim(),
          scope: constrained.scope,
          sensitivity: constrained.sensitivity,
          confidence: constrained.confidence,
          explicit: constrained.explicit,
          status: 'pending',
          evidence: unique(normalizedEvidence),
          conditions: unique(constrained.conditions),
          tags: unique(constrained.tags),
          ...(constrained.expiresAt ? { expiresAt: constrained.expiresAt } : {}),
          conflictsWith: [],
        };
        const document = { path, meta, body: candidateBody(meta, constrained.statement) };
        await this.writeDocument(document);
        created.push({ id, path });
      }
      if (created.length > duplicates.length) await this.appendLog('propose', actor, `source=${safeLogToken(logDetail)}; count=${created.length - duplicates.length}`);
      return { candidates: created, duplicates };
    });
    return { ...mutation.value, commit: mutation.commit };
  }

  async consolidate(actor: Actor = this.principal): Promise<ConsolidationResult> {
    this.assertInitialized();
    const mutation = await this.withMutation('review', actor, 'consolidate', 'memory: consolidate candidates', async () => {
      const config = await this.config();
      const candidates = (await this.readDirectory<CandidateMeta>('candidates', 'review')).filter((document) => document.meta.status === 'pending');
      const memories = (await this.readDirectory<MemoryMeta>('wiki', 'review')).filter((document) => document.meta.type === 'memory');
      const result: Omit<ConsolidationResult, 'commit'> = { promoted: [], merged: [], conflicts: [], deferred: [] };
      let changed = false;
      for (const candidate of candidates) {
        await this.assertEvidenceReferences(candidate.meta.evidence, 'review');
        const matching = await this.matchingMemories(candidate.meta, memories);
        if (matching.some(m => m.meta.projectReview)) {
          result.deferred.push(candidate.meta.id);
          continue;
        }
        const same = matching.find((memory) => normalizeStatement(memory.body) === normalizeStatement(candidate.body));
        if (same) {
          mergeDerivation(same, candidate);
          same.meta.confidence = Math.max(same.meta.confidence, candidate.meta.confidence);
          same.meta.updatedAt = nowIso();
          same.meta.validatedAt = same.meta.updatedAt;
          same.meta.revision += 1;
          candidate.meta.status = 'promoted';
          candidate.meta.updatedAt = same.meta.updatedAt;
          candidate.meta.promotedTo = same.path;
          await this.writeDocument(same);
          await this.writeDocument(candidate);
          result.merged.push(candidate.meta.id);
          changed = true;
          continue;
        }
        if (matching.length > 0) {
          const conflictIds = matching.map((memory) => memory.meta.id).sort();
          const alreadyMarked = [...candidate.meta.conflictsWith].sort().join('\0') === conflictIds.join('\0')
            && matching.every((memory) => memory.meta.status === 'conflicted');
          if (!alreadyMarked) {
            candidate.meta.conflictsWith = conflictIds;
            candidate.meta.updatedAt = nowIso();
            for (const memory of matching) {
              memory.meta.status = 'conflicted';
              memory.meta.updatedAt = candidate.meta.updatedAt;
              await this.writeDocument(memory);
            }
            await this.writeDocument(candidate);
            changed = true;
          }
          result.conflicts.push(candidate.meta.id);
          continue;
        }
        const enoughConfidence = candidate.meta.confidence >= config.minimumConfidence;
        const enoughEvidence = candidate.meta.kind !== 'procedure' || unique(candidate.meta.evidence).length >= config.minimumProcedureEvidence;
        if (!enoughEvidence || (!candidate.meta.explicit && !enoughConfidence)) {
          result.deferred.push(candidate.meta.id);
          continue;
        }
        const memory = await this.promoteCandidate(candidate, [], false);
        memories.push(memory);
        result.promoted.push(candidate.meta.id);
        changed = true;
      }
      if (changed) await this.appendLog('consolidate', actor, `promoted=${result.promoted.length}, merged=${result.merged.length}, conflicts=${result.conflicts.length}, deferred=${result.deferred.length}`);
      return result;
    });
    return { ...mutation.value, commit: mutation.commit };
  }

  async approve(candidateId: string, actor: Actor = this.principal): Promise<{ memoryId: string; memoryPath: string; commit: string | null }> {
    this.assertInitialized();
    const mutation = await this.withMutation('review', actor, 'approve', `memory: approve ${safeLogToken(candidateId)}`, async () => {
      const candidate = await this.requireById<CandidateMeta>('candidates', candidateId, 'review');
      await this.assertEvidenceReferences(candidate.meta.evidence, 'review');
      if (candidate.meta.status === 'rejected') throw new AgentMemoryError('VALIDATION_FAILED', `Candidate ${candidateId} was rejected`);
      if (candidate.meta.status === 'promoted' && candidate.meta.promotedTo) {
        const existing = await this.readDocument<MemoryMeta>(candidate.meta.promotedTo, 'review');
        return { memoryId: existing.meta.id, memoryPath: existing.path };
      }
      const memories = (await this.readDirectory<MemoryMeta>('wiki', 'review')).filter((document) => document.meta.type === 'memory');
      const conflicts = await this.matchingMemories(candidate.meta, memories);
      if (conflicts.some(m => m.meta.projectReview)) throw new AgentMemoryError('VALIDATION_FAILED', 'Use project review for a version-specific fact');
      const same = conflicts.find((memory) => normalizeStatement(memory.body) === normalizeStatement(candidate.body));
      if (same) {
        const timestamp = nowIso();
        mergeDerivation(same, candidate);
        same.meta.confidence = 1;
        same.meta.updatedAt = timestamp;
        same.meta.validatedAt = timestamp;
        same.meta.revision += 1;
        candidate.meta.status = 'promoted';
        candidate.meta.promotedTo = same.path;
        candidate.meta.updatedAt = timestamp;
        candidate.meta.conflictsWith = [];
        await this.writeDocument(same);
        await this.writeDocument(candidate);
        await this.appendLog('approve', actor, `${candidateId} -> ${same.meta.id}; merged=true`);
        return { memoryId: same.meta.id, memoryPath: same.path };
      }
      const memory = await this.promoteCandidate(candidate, conflicts, true);
      await this.appendLog('approve', actor, `${candidateId} -> ${memory.meta.id}; superseded=${conflicts.length}`);
      return { memoryId: memory.meta.id, memoryPath: memory.path };
    });
    return { ...mutation.value, commit: mutation.commit };
  }

  async reject(candidateId: string, reason: string, actor: Actor = this.principal): Promise<{ commit: string | null }> {
    this.assertInitialized();
    if (!reason.trim()) throw new AgentMemoryError('VALIDATION_FAILED', 'A rejection reason is required');
    const mutation = await this.withMutation('review', actor, 'reject', `memory: reject ${safeLogToken(candidateId)}`, async () => {
      const candidate = await this.requireById<CandidateMeta>('candidates', candidateId, 'review');
      if (candidate.meta.status === 'promoted') throw new AgentMemoryError('VALIDATION_FAILED', `Candidate ${candidateId} was already promoted`);
      if (candidate.meta.status === 'rejected' && candidate.meta.rejectionReason === reason.trim()) return;
      candidate.meta.status = 'rejected';
      candidate.meta.rejectionReason = reason.trim();
      candidate.meta.updatedAt = nowIso();
      await this.writeDocument(candidate);
      const memories = (await this.readDirectory<MemoryMeta>('wiki', 'review')).filter((memory) =>
        memory.meta.type === 'memory' && memory.meta.status === 'conflicted' &&
        memory.meta.scope === candidate.meta.scope && memory.meta.kind === candidate.meta.kind &&
        normalizeKey(memory.meta.key) === normalizeKey(candidate.meta.key));
      const remaining = (await this.readDirectory<CandidateMeta>('candidates', 'review')).filter((other) =>
        other.meta.id !== candidate.meta.id && other.meta.status === 'pending' &&
        other.meta.scope === candidate.meta.scope && other.meta.kind === candidate.meta.kind &&
        normalizeKey(other.meta.key) === normalizeKey(candidate.meta.key));
      const affected = await this.matchingMemories(candidate.meta, memories);
      const stillPending = new Set<string>();
      for (const other of remaining) {
        for (const page of await this.matchingMemories(other.meta, affected)) stillPending.add(page.meta.id);
      }
      for (const memory of affected) {
        if (!stillPending.has(memory.meta.id)) {
          memory.meta.status = 'active';
          memory.meta.updatedAt = candidate.meta.updatedAt;
          memory.meta.validatedAt = candidate.meta.updatedAt;
          memory.meta.revision += 1;
          await this.writeDocument(memory);
        }
      }
      await this.appendLog('reject', actor, `${candidateId}; reason-recorded=true`);
    });
    return { commit: mutation.commit };
  }

  async forget(selector: string, reason: string, actor: Actor = this.principal): Promise<{ memoryId: string; commit: string | null }> {
    this.assertInitialized();
    if (!reason.trim()) throw new AgentMemoryError('VALIDATION_FAILED', 'A revocation reason is required');
    const mutation = await this.withMutation('review', actor, 'forget', 'memory: revoke record', async () => {
      const memory = await this.findOneMemory(selector, 'review');
      const timestamp = nowIso();
      memory.meta.status = 'revoked';
      memory.meta.revokedAt = timestamp;
      memory.meta.revocationReason = reason.trim();
      memory.meta.updatedAt = timestamp;
      memory.meta.revision += 1;
      await this.writeDocument(memory);
      await this.appendLog('forget', actor, `${memory.meta.id}; reason-recorded=true`);
      return memory.meta.id;
    });
    return { memoryId: mutation.value, commit: mutation.commit };
  }

  async erase(selector: string, reason: string, actor: Actor = this.principal): Promise<{ memoryId: string; keyErased: boolean; commit: string | null }> {
    this.assertInitialized();
    const config = await this.config();
    authorize(this.principal, 'admin');
    if (!reason.trim()) throw new AgentMemoryError('VALIDATION_FAILED', 'An erasure reason is required');
    authorize(this.principal, 'admin', { tenantId: config.tenantId });
    return this.telemetry.operation('erase', this.principal, () => withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      await this.git.initialize();
      await this.recoverPendingLocked('admin');
      const memory = await this.findErasureTarget(selector);
      if (memory.meta.type === 'wiki-page') {
        // The authorized read authenticated the envelope before target selection.
        // Retained Wiki ciphertext remains erasable after policy relaxation.
        const stored = parseMarkdown<Record<string, unknown>>(await readFile(resolveInside(this.root, memory.path), 'utf8'));
        if (!isEncryptedEnvelope(stored.meta)) {
          throw new AgentMemoryError('VALIDATION_FAILED', 'Cryptographic erasure requires an encrypted Wiki page');
        }
        if (stored.meta.keyRef !== memory.meta.id) {
          throw new AgentMemoryError('ENCRYPTION_FAILED', 'Wiki erasure requires the canonical document data key');
        }
      } else if (!config.policy.requireEncryptionFor.includes(memory.meta.sensitivity)) {
        throw new AgentMemoryError('VALIDATION_FAILED', 'Cryptographic erasure only applies to memory covered by the encryption policy');
      }
      const intent: ErasureIntent = {
        version: 1,
        id: memory.meta.id,
        path: memory.path,
        scope: memory.meta.scope,
        createdAt: memory.meta.createdAt,
        requestedAt: nowIso(),
        actor,
        reasonSha256: sha256(reason.trim()),
      };
      throwIfCancelled();
      // Once durable intent is written, key destruction and tombstone must settle together.
      const commit = await withoutCancellation(async () => {
        await this.persistErasureIntent(intent);
        return this.completeErasureIntentLocked(intent);
      });
      throwIfCancelled();
      await this.telemetry.gauge('wrapped_keys_last_erasure', 1);
      return { memoryId: intent.id, keyErased: true, commit };
    }), [auditSelector(selector)]);
  }

  async get(id: string): Promise<MarkdownDocument<Record<string, unknown>>> {
    this.assertInitialized();
    const config = await this.config();
    authorize(this.principal, 'read', { tenantId: config.tenantId });
    // A canonical evidence ID is inspectable without first reading unrelated invalid derived records.
    const directories = /^ev-[a-f0-9]{12,64}$/.test(id) ? ['evidence', 'wiki', 'candidates'] : ['wiki', 'candidates', 'evidence'];
    for (const directory of directories) {
      const found = await this.findById<Record<string, unknown>>(directory, id);
      if (found?.meta.type === 'wiki-page') return this.wikiEngine().get(id);
      if (found && found.meta.type !== 'memory-erased') return found;
    }
    throw new AgentMemoryError('NOT_FOUND', `Document not found: ${id}`);
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    return (await this.searchDetailed(query, options)).hits;
  }

  async searchDetailed(query: string, options: SearchOptions = {}): Promise<SearchResult> {
    return this.rankedSearch(query, options, false);
  }

  private async rankedSearch(query: string, options: SearchOptions, beforeFilter: boolean, wiki?: WikiEngine): Promise<SearchResult> {
    this.assertInitialized();
    const config = await this.config();
    authorize(this.principal, 'read', { tenantId: config.tenantId });
    const normalized = query.trim();
    if (!normalized) throw new AgentMemoryError('VALIDATION_FAILED', 'A search query is required');
    if (normalized.length > config.limits.maxQueryCharacters) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Search query exceeds the configured limit');
    const index = this.searchIndex(config);
    const result = await index.search(normalized, { ...options, principal: this.principal }, beforeFilter);
    if (wiki || existsSync(join(this.root, 'wiki', 'pages'))) {
      const wikiHits = await (wiki ?? this.wikiEngine()).search(normalized, beforeFilter ? { ...options, limit: Number.MAX_SAFE_INTEGER } : options);
      const limit = beforeFilter ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(options.limit ?? 8, config.limits.maxResults));
      result.hits = [...result.hits, ...wikiHits].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
    }
    if (result.indexRebuilt) await this.telemetry.increment('index_rebuilds');
    return result;
  }

  async explain(query: string, options: SearchOptions = {}) {
    return this.settledRead(async () => {
      const result = await this.searchDetailed(query, options);
      return { ...result, explanation: {
        strategy: result.strategy,
        signals: result.hits.map(hit => ({ id: hit.id, path: hit.path, lexicalScore: hit.lexicalScore ?? null,
          semanticScore: hit.semanticApplied ? hit.semanticScore ?? null : null, score: hit.score })),
        notes: ['Scores are retrieval signals, not probabilities or a factual confidence assessment.',
          'Only authorized results are shown. Wiki matching uses lexical terms; semantic scores apply to indexed memories when available.'],
      } };
    });
  }

  async learningView(view: 'profile' | 'suggestions', options: { offset?: number; limit?: number; includeSensitive?: boolean; includeSecret?: boolean } = {}) {
    const parsed = z.object({ offset: z.number().int().nonnegative().safe().default(0),
      limit: z.number().int().min(1).max(100).default(30), includeSensitive: z.boolean().optional(),
      includeSecret: z.boolean().optional() }).strict().safeParse(options);
    if (!parsed.success || !['profile', 'suggestions'].includes(view)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid learning view or pagination');
    }
    return this.settledRead(async () => {
      const config = await this.config();
      const documents = await this.readDirectory<MemoryMeta>('wiki', 'read', {
        includeSensitive: parsed.data.includeSensitive === true, includeSecret: parsed.data.includeSecret === true,
      });
      const visible = documents.filter(doc => doc.meta.type === 'memory' &&
        (doc.meta.status === 'active' || doc.meta.status === 'conflicted'));
      // readDirectory validates evidence references while materializing each memory.
      const now = Date.now();
      const seen = new Map<string, string>();
      const items: Array<{ id: string; revision: number; key: string; reason: string; relatedId?: string;
        statement?: string; conditions?: string[]; evidence?: string[] }> = [];
      for (const doc of visible.sort((a, b) => a.meta.id.localeCompare(b.meta.id))) {
        throwIfCancelled();
        const m = doc.meta;
        const ref = { id: m.id, revision: m.revision, key: m.key };
        const expired = Boolean(m.expiresAt && Date.parse(m.expiresAt) <= now || m.validUntil && Date.parse(m.validUntil) <= now);
        if (view === 'profile') {
          if (m.scope === 'user' && m.kind === 'preference' && m.status === 'active' && !expired && factEffectiveAt(m, now)) {
            items.push({ ...ref, reason: 'preference', statement: candidateStatement(doc.body),
              conditions: [...m.conditions, ...factValidityConditions(m)], evidence: [...m.evidence] });
          }
          continue;
        }
        if (expired) { items.push({ ...ref, reason: 'expired' }); continue; }
        if (!factEffectiveAt(m, now)) continue;
        if (m.status === 'conflicted') { items.push({ ...ref, reason: 'conflict' }); continue; }
        if (m.feedback && m.feedback.harmful > m.feedback.helpful) items.push({ ...ref, reason: 'negative-feedback' });
        if (now - Date.parse(m.validatedAt) >= 90 * 86400000) items.push({ ...ref, reason: 'revalidate' });
        const identity = JSON.stringify([m.scope, m.kind, m.sensitivity, normalizeStatement(doc.body),
          m.conditions, m.validFrom, m.validUntil, m.expiresAt]);
        const relatedId = seen.get(identity);
        if (relatedId) items.push({ ...ref, reason: 'possible-duplicate', relatedId });
        else seen.set(identity, m.id);
      }
      const offset = parsed.data.offset, limit = Math.min(parsed.data.limit, config.limits.maxResults);
      return { view, items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null };
    });
  }

  async recordFeedback(id: string, expectedRevision: number, outcome: 'helpful' | 'harmful') {
    if (typeof id !== 'string' || !/^mem-[a-f0-9]{12}$/.test(id) || !Number.isSafeInteger(expectedRevision)
        || expectedRevision < 1 || !['helpful', 'harmful'].includes(outcome)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Expected a memory ID, revision and helpful or harmful outcome');
    }
    const changed = await this.withMutation('review', this.principal, 'feedback', 'memory: record feedback', async () => {
      const memory = await this.findOneMemory(id, 'review');
      const meta = memory.meta;
      if (meta.id !== id || meta.revision !== expectedRevision || meta.status !== 'active' || !factEffectiveAt(meta)
          || (meta.expiresAt && Date.parse(meta.expiresAt) <= Date.now())) {
        throw new AgentMemoryError('VALIDATION_FAILED', 'Review the current active memory revision before rating');
      }
      await this.assertEvidenceReferences(meta.evidence, 'review');
      const ratedAt = nowIso();
      const lastUsed = outcome === 'helpful' ? ratedAt : (meta.feedback?.lastUsed ?? meta.validatedAt);
      const feedback = { helpful: 0, harmful: 0, ...meta.feedback, lastUsed };
      feedback[outcome]++;
      if (!Number.isSafeInteger(feedback[outcome])) throw new AgentMemoryError('VALIDATION_FAILED', 'Feedback limit reached');
      meta.feedback = feedback;
      meta.updatedAt = ratedAt;
      meta.revision++;
      await this.writeDocument(memory);
      await this.appendLog('feedback', this.principal, id);
      return { memoryId: id, revision: meta.revision, feedback };
    });
    return { ...changed.value, commit: changed.commit };
  }

  async recall(query: string, options: SearchOptions & ContextBudgetOptions & { adaptive?: boolean; projectWarningCharacters?: number } = {}): Promise<RecallResult> {
    return this.executeRecall(query, options);
  }

  /** A compact reference never bypasses the live catalog, even under preview. */
  async expand(input: unknown, tokenCounter?:ContextBudgetOptions['tokenCounter']) {
    const parsed = expansionSchema.safeParse(input);
    if (!parsed.success) throw new AgentMemoryError('VALIDATION_FAILED','Invalid memory reference or budget');
    const { reference, includeSecret = false, includeSensitive = false, maxCharacters = 12_000, maxTokens } = parsed.data;
    const id = referenceId(reference), selection = { includeSensitive, includeSecret };
    const { result, doc } = await this.settledRead(async () => {
      const config = await this.config();
      // Ordinary explicit facts can be approved without external Wiki sources.
      // Resolve them through the same reader as resident memories.
      const doc = id.startsWith('mem-')
        ? (await this.readDirectory<MemoryMeta>('wiki', 'read', selection))
          .find(item => item.meta.type === 'memory' && item.meta.id === id && activeNow(item))
        : (await this.wikiEngine().recallPages([id], selection)).find(item => activeNow(item));
      if (!doc) missingReference();
      const checked = await this.checkedProject([doc],selection,undefined,true);
      const binding = { vaultId:config.vaultId,tenantId:config.tenantId,actor:this.principal.id,project:checked?.project,history:checked?.history };
      if (checked?.blocked.has(id) || referenceFor(doc,binding) !== reference) missingReference();
      const packed = packContext([contextBlock(doc,'retrieved',binding,'full')], {
        maxCharacters: Math.min(maxCharacters,config.limits.maxContextCharacters),maxTokens,tokenCounter });
      await checked?.project?.validate();
      if (!activeNow(doc)) missingReference();
      return { doc, result: { text: packed.text, budget:packed.budget, truncated:packed.truncated,
        status:packed.text ? 'full' as const : 'budget' as const } };
    });
    if (!activeNow(doc)) missingReference();
    return result;
  }

  async projectImpact(input: unknown) {
    return projectImpact(this, this.wikiEngine(), this.wikiJobsEngine(), input, async () => ({
      pages: await this.wikiEngine().referencePages({}),
      evidence: await this.readDirectory<EvidenceMeta>('evidence', 'read', {}),
    }));
  }

  async projectCheck(input: unknown) {
    return this.settledRead(() => checkMemory(this, input, async plan => {
      const wiki = plan && await this.wikiEngine().proposedReads(plan);
      return async (query, options) => {
        const candidates: CheckCandidates = [];
        const result = await this.executeRecall(query, options, undefined, wiki, candidates);
        return { result, candidates };
      };
    }));
  }

  async debugRecall(query: string, options: z.input<typeof debugOptions> = {}, previous?: unknown) {
    const parsed = debugOptions.safeParse(options);
    if (!parsed.success || typeof query !== 'string') throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid debug recall options');
    return this.settledRead(async () => {
      const config = await this.config();
      if (!query.trim() || query.length > config.limits.maxQueryCharacters) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid recall query');
      return inspectRecall(this.root, config, this.principal, query, previous, decisions =>
        this.executeRecall(query, parsed.data as SearchOptions & ContextBudgetOptions & { adaptive?: boolean }, decisions));
    });
  }

  private async executeRecall(query: string, options: SearchOptions & ContextBudgetOptions & { adaptive?: boolean; projectWarningCharacters?: number }, decisions?: RecallDecision[], wiki?: WikiEngine, candidates?: CheckCandidates): Promise<RecallResult> {
    const requested = options.maxCharacters ?? 12_000;
    if (!Number.isSafeInteger(requested) || requested < 1) throw new AgentMemoryError('VALIDATION_FAILED', 'Recall character budget must be a positive integer');
    return this.settledRead(async () => {
      const config = await this.config();
      const hits = await this.recallRecords(query, options.adaptive || this.project ? { ...options, limit: config.limits.maxResults } : options, wiki);
      const detail = currentDetail(options.detail);
      const checked = await this.checkedProject(hits.map(item => item.document), options, wiki, detail!=='full');
      const records = checked ? hits.filter(item => !checked.blocked.has(item.record.id)) : hits;
      const baseline = decisions ? new Map(records.map(item => [item.record.id, item.hit.score])) : undefined;
      let limited: typeof records = [];
      if (options.adaptive === true) {
        const now = Date.now();
        for (const record of records) {
          if (record.document.meta.type === 'memory') {
            record.hit = { ...record.hit, score: record.hit.score * rankingFactor(record.document.meta, now) };
          }
        }
        records.sort((a, b) => b.hit.score - a.hit.score);
        const limit = options.limit ?? 8;
        if (!Number.isSafeInteger(limit) || limit < 1) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid adaptive recall limit');
        limited = records.splice(Math.min(limit, config.limits.maxResults));
      } else if (this.project) limited = records.splice(Math.min(config.limits.maxResults, Math.max(1, options.limit ?? 8)));
      if (checked?.history.size) for (const item of records) item.record = recordOf(item.document, checked.history);
      if (candidates) for (const { record, document } of records) {
        const kind = document.meta.type === 'memory' ? 'memory' : document.meta.pageType;
        const id = kind === 'source' && sourcePageEvidence(record.key);
        const imported = !!id && record.evidence.some(path => {
          const source = checked?.evidence.get(path);
          return source?.meta.id === id && isWikiImportUri(source.meta.sourceUri);
        });
        candidates.push({ ...record, imported, kind });
      }
      const binding = { vaultId:config.vaultId,tenantId:config.tenantId,actor:this.principal.id,project:checked?.project,history:checked?.history };
      // Automatic clients add a warning only when this same snapshot has drift.
      const reserved = options.projectWarningCharacters ?? 0;
      if (!Number.isSafeInteger(reserved) || reserved < 0) throw new AgentMemoryError('VALIDATION_FAILED','Invalid project warning budget');
      const space = checked?.report.checks.some(c => c.status !== 'current') ? requested - reserved : requested;
      const packed = packContext(records.map(({ document }) => contextBlock(document,'retrieved',binding,detail)),
        { ...options, maxCharacters: Math.min(Math.max(space, 1), config.limits.maxContextCharacters) });
      const selected = new Set(packed.selected.filter(block => !block.level || block.level==='full').map(block => block.id));
      if (decisions && baseline) {
        const omitted = new Map(packed.budget.omitted.map(item => [item.id, item.reason]));
        for (const [index, { hit, record }] of [...records, ...limited].entries()) {
          decisions.push({ id: record.id, revision: record.revision, rank: index + 1, score: hit.score,
            baseline: baseline.get(record.id)!, semantic: hit.semanticApplied === true,
            reason: index >= records.length ? 'limit' : selected.has(record.id) ? 'selected' : omitted.get(record.id) ?? 'budget' });
        }
      }
      if (decisions && checked) for (const { record, hit } of hits) {
        if (checked.blocked.has(record.id)) decisions.push({ id: record.id, revision: record.revision, rank: decisions.length + 1,
          baseline: hit.score, score: hit.score, semantic: hit.semanticApplied === true, reason: 'project' });
      }
      await checked?.project?.validate();
      const returned = new Set(packed.selected.map(block => block.id));
      if (records.some(item => (candidates || returned.has(item.record.id)) && !activeNow(item.document))) missingReference();
      return { text: packed.text, truncated: packed.truncated, budget: packed.budget, ...(checked && { project: checked.report }),
        ...(packed.budget.levels && {diagnostic:contextSummary(packed.budget,checked?.report)}),
        memories: records.filter(item => selected.has(item.record.id) && item.ordinary).map(({ hit, record }) => ({
          ...hit, snippet: record.body, links: hit.links.filter(path => !checked?.history.get(record.id)?.has(path)) })),
        wikiPages: records.filter(item => selected.has(item.record.id) && !item.ordinary).map(item => item.record) };
    });
  }

  /** Caller owns a settled read, so every selected record uses the same canonical snapshot. */
  private async recallRecords(query: string, options: SearchOptions, wiki?: WikiEngine) {
      const hits = (await this.rankedSearch(query, { ...options, includeCandidates: false, includeEvidence: false, expandLinks: false }, !!this.project, wiki)).hits;
      const pages = new Map((await (wiki ?? this.wikiEngine()).recallPages(hits.filter(hit => hit.path.startsWith('wiki/pages/')).map(hit => hit.id), options)).map(page => [page.meta.id, page]));
      const memories = new Map((await Promise.all(hits.filter(hit => !hit.path.startsWith('wiki/pages/')).map(hit => this.readDocument<MemoryMeta>(hit.path))))
        .filter(page => page.meta.type === 'memory' && page.meta.status === 'active'
          && (!page.meta.expiresAt || Date.parse(page.meta.expiresAt) > Date.now()) && factEffectiveAt(page.meta))
        .map(page => [page.meta.id, page]));
      const records: Array<{ hit: SearchHit; ordinary: boolean; record: RecallResult['wikiPages'][number]; document: MarkdownDocument<MemoryMeta | WikiPageMeta> }> = [];
      for (const hit of hits) {
        throwIfCancelled();
        const page = memories.get(hit.id) ?? pages.get(hit.id);
        if (!page) continue;
        const ordinary = page.meta.type === 'memory';
        records.push({ hit, ordinary, record:recordOf(page), document: page });
      }
      return records;
  }

  async reindex(semantic = false): Promise<ReindexResult> {
    return this.refreshSearchIndex(semantic, 'maintain');
  }

  /** @internal Local sync compares immutable evidence under the current read policy. */
  async sourceInventory(prefix: string, scope: Scope, sensitivity: Sensitivity) {
    return this.settledRead(async () => {
      const config = await this.config();
      authorize(this.principal, 'read', { tenantId: config.tenantId, scope, sensitivity });
      const records = await this.readDirectory<EvidenceMeta>('evidence', 'read', {
        includeSensitive: sensitivity === 'sensitive', includeSecret: sensitivity === 'secret'
      });
      return records.flatMap(({ meta }) => meta.type === 'evidence' && meta.scope === scope && meta.sensitivity === sensitivity
        && meta.sourceUri?.startsWith(prefix) ? [{ uri: meta.sourceUri, digest: meta.sha256, id: meta.id }] : []);
    });
  }

  async sourceTimeline(sourceUri: string, options: SourceTimelineOptions = {}) {
    return this.settledRead(async () => sourceTimeline(sourceUri,
      await this.readDirectory<EvidenceMeta>('evidence', 'read', options),
      await this.wikiEngine().referencePages(options), options));
  }

  async setMemoryValidity(id: string, options: MemoryValidityUpdate) {
    const parsed = z.object({ validFrom: z.string().nullable(), validUntil: z.string().nullable(),
      expectedRevision: z.number().int().min(1) }).strict().safeParse(options);
    if (!parsed.success || typeof id !== 'string' || !/^mem-[a-f0-9]{12}$/.test(id)) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'A memory ID, both nullable time bounds and expectedRevision are required');
    }
    const bounds = { ...(parsed.data.validFrom === null ? {} : { validFrom: effectiveTimestamp(parsed.data.validFrom) }),
      ...(parsed.data.validUntil === null ? {} : { validUntil: effectiveTimestamp(parsed.data.validUntil) }) };
    assertFactValidity(bounds);
    const changed = await this.withMutation('review', this.principal, 'memory-validity', 'memory: annotate effective interval', async () => {
      const memory = await this.findOneMemory(id, 'review');
      if (memory.meta.status === 'revoked') throw new AgentMemoryError('VALIDATION_FAILED', 'Revoked memories cannot be reactivated by time annotation');
      if (memory.meta.revision !== parsed.data.expectedRevision) throw new AgentMemoryError('VALIDATION_FAILED', 'Memory revision changed; inspect it again before annotating');
      await this.assertEvidenceReferences(memory.meta.evidence, 'review');
      if (memory.meta.validFrom === bounds.validFrom && memory.meta.validUntil === bounds.validUntil) return memory.meta.revision;
      // A changed scope is a different assertion. A previously ineligible
      // version may also have been replaced while its validity had ended.
      if (memory.meta.projectReview && (memory.meta.projectReview.either ||
          (memory.meta.validUntil && Date.parse(memory.meta.validUntil) <= Date.now()))) {
        delete memory.meta.projectReview.either;
        memory.meta.projectReview.historical = true;
      }
      delete memory.meta.validFrom;
      delete memory.meta.validUntil;
      Object.assign(memory.meta, bounds);
      memory.meta.updatedAt = nowIso();
      memory.meta.revision += 1;
      await this.writeDocument(memory);
      await this.appendLog('memory-validity', this.principal, memory.meta.id);
      return memory.meta.revision;
    });
    return { memoryId: id, revision: changed.value, ...bounds, commit: changed.commit };
  }

  async memoriesAt(at: string, options: MemoriesAtOptions = {}) {
    const instant = effectiveTimestamp(at);
    const parsed = z.object({ key: z.string().trim().min(1).max(512).optional(), includeUnknown: z.boolean().default(false),
      includeSensitive: z.boolean().default(false), includeSecret: z.boolean().default(false),
      offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(30) }).strict().safeParse(options);
    if (!parsed.success) throw new AgentMemoryError('VALIDATION_FAILED', 'Invalid dated memory view options');
    return this.settledRead(async () => {
      const config = await this.config(), now = Date.now(), requested = Date.parse(instant);
      const eligible: Array<MarkdownDocument<MemoryMeta>> = [];
      for (const memory of await this.readDirectory<MemoryMeta>('wiki', 'read', parsed.data)) {
        if (memory.meta.type !== 'memory' || !['active', 'conflicted', 'superseded'].includes(memory.meta.status)
            || (memory.meta.expiresAt && Date.parse(memory.meta.expiresAt) <= now)) continue;
        if (parsed.data.key !== undefined && normalizeKey(memory.meta.key) !== normalizeKey(parsed.data.key)) continue;
        if (!parsed.data.includeUnknown && memory.meta.validFrom === undefined && memory.meta.validUntil === undefined) continue;
        if (!factEffectiveAt(memory.meta, requested)) continue;
        try { await this.assertEvidenceReferences(memory.meta.evidence, 'read'); }
        catch { throwIfCancelled(); continue; }
        eligible.push(memory);
      }
      eligible.sort((a, b) => (b.meta.validFrom === undefined ? -Infinity : Date.parse(b.meta.validFrom))
        - (a.meta.validFrom === undefined ? -Infinity : Date.parse(a.meta.validFrom)) || a.path.localeCompare(b.path));
      const limit = Math.min(parsed.data.limit, config.limits.maxResults);
      const items = eligible.slice(parsed.data.offset, parsed.data.offset + limit).map(memory => ({
        id: memory.meta.id, path: memory.path, key: memory.meta.key, kind: memory.meta.kind, revision: memory.meta.revision,
        recordedAt: memory.meta.createdAt, updatedAt: memory.meta.updatedAt, validatedAt: memory.meta.validatedAt,
        validFrom: memory.meta.validFrom ?? null, validUntil: memory.meta.validUntil ?? null,
        scope: memory.meta.scope, sensitivity: memory.meta.sensitivity, status: memory.meta.status, body: memory.body,
        evidence: [...memory.meta.evidence], conditions: [...memory.meta.conditions, ...factValidityConditions(memory.meta)],
        uncertainty: [ ...(memory.meta.validFrom === undefined ? ['Effective start is unknown.'] : []),
          ...(memory.meta.validUntil === undefined ? ['Effective end is unknown.'] : []),
          ...(memory.meta.status === 'conflicted' ? ['Current record has unresolved conflicts.'] : []),
          ...(memory.meta.status === 'superseded' ? ['Current record is superseded; this is retained context, not an active assertion.'] : []) ],
      }));
      return { at: instant, timeBasis: 'explicit-effective-interval' as const, reconstruction: false as const,
        offset: parsed.data.offset, limit, total: eligible.length, items,
        notes: ['Latest retained revisions and reviewer annotations, not what was known at the requested time.',
          'Current authority, evidence access, expiry, revocation and erasure apply. This is not historical Wiki answering.'] };
    });
  }

  private async refreshSearchIndex(semantic: boolean, permission: Permission): Promise<ReindexResult> {
    this.assertInitialized();
    const config = await this.config();
    authorize(this.principal, permission, { tenantId: config.tenantId });
    const result = await this.searchIndex(config).refresh({ semantic, principal: this.principal, permission });
    if (result.rebuilt) await this.telemetry.increment('index_rebuilds');
    await this.telemetry.gauge('index_documents', result.documents);
    return result;
  }

  async contextDetailed(query: string, options: SearchOptions & ContextBudgetOptions = {}) {
    return (await this.prepareContext(query, options)).result;
  }

  private async prepareContext(query: string, options: SearchOptions & ContextBudgetOptions = {}, explain = false) {
    authorize(this.principal, 'read');
    return this.settledRead(async () => {
    const config = await this.config();
    const matches = await this.recallRecords(query, this.project ? { ...options, limit: config.limits.maxResults } : options);
    const residents = (await this.readDirectory<MemoryMeta>('wiki', 'read', options))
      .filter((memory) => memory.meta.type === 'memory' && memory.meta.status === 'active')
      .filter((memory) => !memory.meta.expiresAt || Date.parse(memory.meta.expiresAt) > Date.now())
      .filter((memory) => factEffectiveAt(memory.meta))
      .filter((memory) => config.policy.residentSensitivities.includes(memory.meta.sensitivity))
      .filter((memory) => memory.meta.sensitivity !== 'sensitive' || options.includeSensitive === true)
      .filter((memory) => memory.meta.sensitivity !== 'secret' || options.includeSecret === true)
      .sort((a, b) => residentRank(a) - residentRank(b) || b.meta.confidence - a.meta.confidence || b.meta.updatedAt.localeCompare(a.meta.updatedAt));
    const docs = new Map([...residents, ...matches.map(item => item.document)].map(page => [page.meta.id, page]));
    const detail = currentDetail(options.detail);
    const checked = await this.checkedProject([...docs.values()], options, undefined, detail!=='full');
    const residentMemories = residents.filter(page => !checked?.blocked.has(page.meta.id)).slice(0, config.residentBudget);
    const recalled = matches.filter(item => !checked?.blocked.has(item.record.id)).slice(0, Math.min(config.limits.maxResults, Math.max(1, options.limit ?? 8)));
    const binding = { vaultId:config.vaultId,tenantId:config.tenantId,actor:this.principal.id,project:checked?.project,history:checked?.history };
    const blocks: ContextBlock[] = residentMemories.map(memory => contextBlock(memory,'resident',binding,detail));
    for (const { document } of recalled) blocks.push(contextBlock(document,'retrieved',binding,detail));
    const identity = stableWikiJson(this.principal);
    const notice = explain && projectNotice(checked?.report);
    if (notice) blocks.unshift({ id: '@project', section: 'retrieved',
      text: detail === 'full' ? notice : JSON.stringify({ type: 'project-notice', message: notice }) });
    const packed = packContext(blocks, { ...options, maxCharacters: Math.min(options.maxCharacters ?? 12_000, config.limits.maxContextCharacters) });
    const documents = new Map([...residentMemories, ...recalled.map(item => item.document)].map(document => [document.meta.id, document]));
    const expected = packed.selected.flatMap(({ id }) => documents.get(id) ?? []);
    const assertCurrentTime = () => {
      if (expected.some(page => (page.meta.expiresAt && Date.parse(page.meta.expiresAt) <= Date.now())
          || (page.meta.type === 'memory' && !factEffectiveAt(page.meta)))) {
        throw new AgentMemoryError('VALIDATION_FAILED', 'Memory context is no longer currently effective; ask again');
      }
    };
    const validate = async () => {
      await this.settledRead(async () => {
        const pages = new Map((await this.wikiEngine().recallPages(expected.filter(page => page.meta.type === 'wiki-page').map(page => page.meta.id), options))
          .map(page => [page.meta.id, page]));
        for (const before of expected) {
          const current = before.meta.type === 'memory' ? await this.readDocument<MemoryMeta>(before.path) : pages.get(before.meta.id);
          if (!current || current.meta.status !== 'active' || (current.meta.expiresAt && Date.parse(current.meta.expiresAt) <= Date.now())
              || (current.meta.type === 'memory' && !factEffectiveAt(current.meta))
              || sha256(JSON.stringify({ meta: current.meta, body: current.body })) !== sha256(JSON.stringify({ meta: before.meta, body: before.body }))) {
            throw new AgentMemoryError('VALIDATION_FAILED', 'Memory context changed or is no longer currently effective; ask again');
          }
        }
        const confirmed = await this.checkedProject(expected, options);
        if (expected.some(page => confirmed?.blocked.has(page.meta.id))) projectError();
        await checked?.project?.validate();
        if (identity !== stableWikiJson(this.principal)) throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Read authority changed');
        assertCurrentTime();
      });
      assertCurrentTime();
    };
    await checked?.project?.validate();
    assertCurrentTime();
    return { result: { ...(checked && { project: checked.report }), text: packed.text, budget: packed.budget, truncated: packed.truncated,
      ...(packed.budget.levels && {diagnostic:contextSummary(packed.budget,checked?.report)}),
      records: packed.selected.map(({ id, section }) => ({ id, section })) }, validate };
    });
  }

  async context(query: string, options: SearchOptions & ContextBudgetOptions = {}): Promise<string> {
    return (await this.prepareContext(query, options, true)).result.text;
  }

  async answer(question: string, options: SearchOptions & ContextBudgetOptions = {}): Promise<string> {
    if(currentDetail(options.detail)!=='full') throw new AgentMemoryError('VALIDATION_FAILED','Answer requires full approved records');
    const context = await this.prepareContext(question, options, true);
    const answer = await this.llm.answer(question, context.result.text, context.validate);
    await context.validate();
    return answer;
  }

  async recover(): Promise<RecoveryResult> {
    authorize(this.principal, 'maintain');
    return this.telemetry.operation('recover', this.principal, () => withFileLock(join(this.root, '.amem', 'write.lock'), () => withoutCancellation(async () => {
      const result = await this.recoverPendingLocked('maintain');
      if (result.rolledBack.length || result.replayed.length) {
        try { await this.reconcileAfterSync('maintain'); } catch (error) {
          if (!(error instanceof AgentMemoryError && error.code === 'CONFIG_VERSION_UNSUPPORTED')) throw error;
        }
      }
      return result;
    })));
  }

  async expireDue(actor: Actor = this.principal): Promise<{ expired: string[]; commit: string | null }> {
    this.assertInitialized();
    const mutation = await this.withMutation('maintain', actor, 'expire', 'maintenance: expire due memories', async () => {
      const expired: string[] = [];
      const timestamp = nowIso();
      for (const memory of await this.readDirectory<MemoryMeta>('wiki', 'maintain')) {
        if (memory.meta.type !== 'memory') continue;
        if (memory.meta.status !== 'active' || !memory.meta.expiresAt || Date.parse(memory.meta.expiresAt) > Date.now()) continue;
        memory.meta.status = 'revoked';
        memory.meta.revokedAt = timestamp;
        memory.meta.revocationReason = 'Automatically revoked at configured expiry';
        memory.meta.updatedAt = timestamp;
        memory.meta.revision += 1;
        await this.writeDocument(memory);
        expired.push(memory.meta.id);
      }
      if (expired.length) await this.appendLog('expire', actor, `count=${expired.length}`);
      return expired;
    });
    return { expired: mutation.value, commit: mutation.commit };
  }

  async configureRemote(remote: VaultConfig['remote']): Promise<{ configured: boolean; commit: string | null }> {
    this.assertInitialized();
    authorize(this.principal, 'sync');
    return this.telemetry.operation('remote_configure', this.principal, async () => {
      if (remote) validateRemote(remote.name, remote.url);
      const mutation = await this.withMutation('sync', this.principal, 'remote_config', 'config: update remote', async () => {
        const current = await this.config();
        const transaction = this.activeTransaction!;
        if (remote) await transaction.configureRemote(remote.name, remote.url);
        if (current.remote && (!remote || current.remote.name !== remote.name)) await transaction.configureRemote(current.remote.name, null);
        const next = { ...(await this.config()), remote };
        await this.writeManaged('agent-memory.json', `${JSON.stringify(next, null, 2)}\n`);
        await this.appendLog('remote-config', this.principal, remote ? `${remote.name}/${remote.branch}; push=${remote.push}` : 'removed=true');
        return Boolean(remote);
      }, undefined, {
        rollbackOnCommitFailure: true,
      });
      return { configured: mutation.value, commit: mutation.commit };
    });
  }

  async remoteStatus(fetch = true): Promise<RemoteStatus> {
    const config = await this.config();
    authorize(this.principal, 'sync', { tenantId: config.tenantId });
    if (!config.remote) return { configured: false, ahead: 0, behind: 0, diverged: false, conflicts: [], lastSuccessfulSync: null };
    return this.git.remoteStatus(config.remote.name, config.remote.branch, fetch);
  }

  async sync(options: { push?: boolean } = {}): Promise<RemoteStatus & { pushed: boolean; merged: boolean }> {
    authorize(this.principal, 'sync');
    return this.telemetry.operation('remote_sync', this.principal, () => withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      await this.recoverPendingLocked('sync');
      const config = await this.config();
      if (!config.remote) throw new AgentMemoryError('REMOTE_INVALID', 'No remote is configured');
      const integrity = await this.git.integrity();
      if (!integrity.healthy) throw new AgentMemoryError('REMOTE_CONFLICT', 'Shadow Git repository failed integrity validation', { error: integrity.error });
      if (integrity.dirty) throw new AgentMemoryError('REMOTE_CONFLICT', 'Managed vault files contain uncommitted changes');
      const result = await this.git.sync(config.remote!.name, config.remote!.branch, {
        push: options.push ?? config.remote!.push,
        actor: this.principal,
        reconcile: async () => {
          try {
            await this.reconcileAfterSync();
          } catch (error) {
            throwIfCancelled();
            throw new AgentMemoryError('REMOTE_CONFLICT', 'Synchronized vault failed canonical reconciliation', {
              causeCode: error instanceof AgentMemoryError ? error.code : 'VALIDATION_FAILED',
            });
          }
        },
        validate: () => this.validateManagedState(),
      });
      await this.refreshSearchIndex(false, 'sync');
      return result;
    }));
  }

  async doctor(): Promise<DoctorReport> {
    const report = await this.healthReport('maintain');
    // Public diagnostics must include the outer sync recovery boundary. The
    // internal sync validator intentionally checks only canonical health while
    // its own intent is active and the writer lock is still held.
    if (existsSync(join(this.root, '.amem', 'sync-intent.json'))) {
      report.healthy = false;
      report.recovery = { pending: (report.recovery?.pending ?? 0) + 1 };
    }
    return report;
  }

  private async healthReport(permission: 'maintain' | 'sync'): Promise<DoctorReport> {
    this.assertInitialized();
    authorize(this.principal, permission);
    let config: VaultConfig;
    try {
      config = await this.config();
    } catch (error) {
      if (!(error instanceof AgentMemoryError && ['CONFIG_VERSION_UNSUPPORTED', 'CONFIG_INVALID'].includes(error.code))) throw error;
      const [git, pending] = await Promise.all([this.git.integrity(), pendingTransactionCount(this.root)]);
      let version: number | undefined;
      try {
        const raw = JSON.parse(await readFile(join(this.root, 'agent-memory.json'), 'utf8')) as { version?: unknown };
        if (typeof raw.version === 'number') version = raw.version;
      } catch { /* The configuration error below is sufficient. */ }
      return {
        healthy: false,
        counts: { evidence: 0, candidates: 0, activeMemories: 0 },
        pendingCandidates: [], conflicts: [], expired: [], deadLinks: [], orphans: [],
        ...(version === undefined ? {} : { configVersion: version }),
        git,
        index: { healthy: false, documents: 0, error: 'Index validation skipped because configuration is invalid' },
        evidence: { healthy: false, errors: ['Evidence validation skipped because configuration is invalid'] },
        documents: { healthy: false, errors: ['Document validation skipped because configuration is invalid'] },
        recovery: { pending },
        configuration: { healthy: false, error: error.message },
      };
    }
    const [candidateScan, memoryScan, git, pending, evidenceIntegrity] = await Promise.all([
      this.scanDirectory<CandidateMeta>('candidates', permission),
      this.scanDirectory<MemoryMeta>('wiki', permission),
      this.git.integrity(),
      pendingTransactionCount(this.root),
      this.scanDirectory<EvidenceMeta>('evidence', permission),
    ]);
    const evidence = evidenceIntegrity.documents;
    const candidates = candidateScan.documents;
    const memories = memoryScan.documents.filter((document) => document.meta.type === 'memory');
    const documentErrors = [...candidateScan.errors, ...memoryScan.errors];
    if (existsSync(join(this.root, 'wiki', 'pages')) || existsSync(join(this.root, 'wiki', '.meta')) || existsSync(join(this.root, 'WIKI.md'))) {
      const wikiIssues = await this.wikiEngine().structuralIssues(permission);
      const fatal = new Set(['invalid-document', 'missing-source', 'unavailable-source', 'unavailable-link', 'unavailable-rules', 'invalid-restrictions', 'invalid-revision', 'catalog-mismatch']);
      documentErrors.push(...wikiIssues.filter((item) => fatal.has(item.kind)).map((item) => `Wiki ${item.kind}: ${item.message}`));
    }
    const managedDocuments: Array<MarkdownDocument<object>> = [...evidence, ...candidates, ...memoryScan.documents];
    documentErrors.push(...metadataReferenceErrors(managedDocuments));
    const documents = [...evidence, ...candidates, ...memories];
    const known = new Set(documents.map((document) => document.path));
    const backlinks = new Map<string, string[]>();
    const deadLinks: Array<{ source: string; target: string }> = [];
    for (const document of documents) {
      for (const link of extractMarkdownLinks(document.body)) {
        const target = resolveMarkdownLink(document.path, link);
        if (!target || !known.has(target)) deadLinks.push({ source: document.path, target: link });
        else backlinks.set(target, unique([...(backlinks.get(target) ?? []), document.path]));
      }
    }
    const now = Date.now();
    const pendingCandidates = candidates.filter((item) => item.meta.status === 'pending').map((item) => item.meta.id);
    const conflicts = memories.filter((item) => item.meta.status === 'conflicted').map((item) => item.meta.id);
    const expired = memories.filter((item) => item.meta.status === 'active' && item.meta.expiresAt && Date.parse(item.meta.expiresAt) <= now).map((item) => item.meta.id);
    const orphans = memories.filter((item) => !backlinks.has(item.path)).map((item) => item.path);
    let indexHealth: DoctorReport['index'];
    try {
      indexHealth = await this.searchIndex(config).health();
    } catch (error) {
      indexHealth = { healthy: false, documents: 0, error: error instanceof Error ? error.message : String(error) };
    }
    const healthy = conflicts.length === 0 && expired.length === 0 && deadLinks.length === 0 && git.healthy && pending === 0 && indexHealth.healthy && evidenceIntegrity.errors.length === 0 && documentErrors.length === 0;
    return {
      healthy,
      counts: { evidence: evidence.length, candidates: candidates.length, activeMemories: memories.filter((item) => item.meta.status === 'active').length },
      pendingCandidates,
      conflicts,
      expired,
      deadLinks,
      orphans,
      configVersion: config.version,
      git,
      index: indexHealth,
      evidence: { healthy: evidenceIntegrity.errors.length === 0, errors: evidenceIntegrity.errors },
      documents: { healthy: documentErrors.length === 0, errors: documentErrors },
      recovery: { pending },
      configuration: { healthy: true },
    };
  }

  async history(limit = 20, path?: string): Promise<Array<Record<string, string>>> {
    this.assertInitialized();
    const config = await this.config();
    authorize(this.principal, 'read', { tenantId: config.tenantId });
    const safePath = path ? toPosix(relative(this.root, resolveInside(this.root, path))) : undefined;
    const admin = this.principal.permissions.includes('admin');
    if (safePath && !admin && isCanonicalDocumentPath(safePath) && existsSync(resolveInside(this.root, safePath))) {
      await this.readDocument<Record<string, unknown>>(safePath);
    }
    const entries = await this.git.history(Math.max(1, Math.min(limit, 100)), safePath);
    return admin ? entries : entries.map((entry) => ({ ...entry, subject: '[redacted]' }));
  }

  private async withMutation<T>(
    permission: Permission,
    actor: Actor,
    operation: string,
    message: string,
    action: () => Promise<T>,
    resourceIds?: string[],
    options: { allowLegacyEvidence?: boolean; allowPlaintextRequiredEncryption?: boolean; rollbackOnCommitFailure?: boolean; revalidateBeforeCommit?: () => Promise<void>; validateBeforeCommit?: () => void; noCommitIf?: (value: T) => boolean; onCommitted?: (commit: string | null) => void } = {},
  ): Promise<{ value: T; commit: string | null }> {
    authorize(this.principal, permission);
    return this.telemetry.operation(operation, this.principal, async () => withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      await this.git.initialize();
      await this.recoverPendingLocked(permission);
      const config = await this.config();
      const evidenceIntegrity = await this.verifyEvidenceIntegrity(options);
      if (evidenceIntegrity.errors.length > 0) {
        throw new AgentMemoryError('VALIDATION_FAILED', 'Immutable evidence failed integrity validation', { errors: evidenceIntegrity.errors.slice(0, 20) });
      }
      throwIfCancelled();
      const transaction = await VaultTransaction.begin(
        this.root,
        this.git,
        actor,
        message,
        this.journalKey,
        config.policy.requireEncryptionFor,
      );
      this.activeTransaction = transaction;
      this.activePermission = permission;
      let ready = false, rolledBack = false;
      try {
        await migrateVaultConfig(this.root, (path, content) => this.writeManaged(path, content));
        await this.installRuntimeIgnore();
        const value = await action();
        if (options.noCommitIf?.(value)) {
          // A successful replay must not refresh unrelated time-dependent projections.
          if (options.revalidateBeforeCommit) await options.revalidateBeforeCommit();
          options.validateBeforeCommit?.(); throwIfCancelled();
          await withoutCancellation(() => transaction.rollback()); rolledBack = true;
          this.activeTransaction = null; this.activePermission = null;
          throwIfCancelled(); options.validateBeforeCommit?.();
          return { value, commit: null };
        }
        await this.rebuildGenerated(await this.config());
        if (options.revalidateBeforeCommit) await options.revalidateBeforeCommit();
        options.validateBeforeCommit?.();
        throwIfCancelled();
        ready = true;
        const commit = await withoutCancellation(() => transaction.commit(options.onCommitted));
        recordCommit(operation, commit);
        this.activeTransaction = null;
        this.activePermission = null;
        throwIfCancelled();
        try {
          if (this.principal.permissions.some((granted) => granted === 'maintain' || granted === 'admin')) await this.reindex(false);
          else await this.refreshSearchIndex(false, permission);
        } catch {
          this.cachedSearchIndex?.value.invalidate();
          this.cachedSearchIndex = null;
          throwIfCancelled();
          await this.telemetry.increment('index_refresh_errors');
        }
        return { value, commit };
      } catch (error) {
        this.activeTransaction = null;
        this.activePermission = null;
        if (!rolledBack && (!ready || (options.rollbackOnCommitFailure && !transaction.isCommitted && !transaction.hasUncertainCommit))) await withoutCancellation(() => transaction.rollback());
        throw error;
      }
    }), resourceIds);
  }

  private searchIndex(config: VaultConfig): PersistentSearchIndex {
    const signature = JSON.stringify({
      index: config.index,
      limits: config.limits,
      requireEncryptionFor: config.policy.requireEncryptionFor,
      tenantId: config.tenantId,
    });
    if (this.cachedSearchIndex?.signature === signature) return this.cachedSearchIndex.value;
    const value = new PersistentSearchIndex(this.root, config, this.llm, (path) => this.readDocument<Record<string, unknown>>(path),
      (permission, action) => this.settledRead(action, permission));
    this.cachedSearchIndex = { signature, value };
    return value;
  }

  private async reconcileAfterSync(permission: 'sync' | 'maintain' = 'sync'): Promise<void> {
    const config = await this.config();
    authorize(this.principal, permission, { tenantId: config.tenantId });
    const transaction = await VaultTransaction.begin(
      this.root,
      this.git,
      this.principal,
      'sync: rebuild derived memory',
      this.journalKey,
      config.policy.requireEncryptionFor,
    );
    this.activeTransaction = transaction;
    this.activePermission = permission;
    let ready = false;
    try {
      await migrateVaultConfig(this.root, (path, content) => this.writeManaged(path, content));
      await this.installRuntimeIgnore();
      await this.rebuildGenerated(config);
      throwIfCancelled();
      ready = true;
      const commit = await withoutCancellation(() => transaction.commit());
      // Sync may still roll this back; recovery reconciliation is already durable.
      if (permission === 'maintain') recordCommit('recover', commit);
    } catch (error) {
      // The outer sync intent must restore the original Git snapshot before
      // deleting this journal. Retain it if that restoration cannot finish.
      if (permission === 'maintain' && !ready) await withoutCancellation(() => transaction.rollback());
      throw error;
    } finally {
      this.activeTransaction = null;
      this.activePermission = null;
    }
    await this.refreshSearchIndex(false, permission);
  }

  private async persistErasureIntent(intent: ErasureIntent): Promise<void> {
    await writeText(this.erasureIntentPath(intent.id), `${JSON.stringify(intent, null, 2)}\n`);
  }

  private async recoverPendingLocked(permission: Permission): Promise<RecoveryResult> {
    throwIfCancelled();
    return withoutCancellation(async () => {
      const snapshot = await this.git.pendingSyncSnapshot();
      if (snapshot) {
        // A rejected merge can contain invalid JSON, a future schema, a missing
        // config, or another tenant. Authorize against the verified original
        // commit before performing any recovery mutation.
        let tenantId: string;
        try {
          const original = JSON.parse(await this.git.run(['show', `${snapshot.originalHead}:agent-memory.json`])) as Record<string, unknown>;
          const tenant = original.version === 1 ? original.vaultId : original.version === 2 ? original.tenantId : undefined;
          if (typeof tenant !== 'string' || !tenant) throw new Error('Original snapshot has no supported tenant identity');
          tenantId = tenant;
        } catch (error) {
          throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Cannot verify the original synchronization tenant');
        }
        authorize(this.principal, permission, { tenantId });
        await this.git.recoverSync({ confirmPush: async () => authorize(this.principal, 'sync', { tenantId }) });
        this.cachedSearchIndex?.value.invalidate();
        this.cachedSearchIndex = null;
      }
      const config = await this.config();
      authorize(this.principal, permission, { tenantId: config.tenantId });
      const result = await recoverTransactions(this.root, this.git, this.journalKey);
      for (const commit of result.commits) recordCommit('recover', commit);
      await this.recoverErasureIntentsLocked();
      return result;
    });
  }

  private async recoverErasureIntentsLocked(): Promise<string[]> {
    const directory = join(this.root, '.amem', 'erasures');
    if (!existsSync(directory)) return [];
    const completed: string[] = [];
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith('.json')).sort()) {
      let intent: ErasureIntent;
      try {
        intent = JSON.parse(await readFile(join(directory, name), 'utf8')) as ErasureIntent;
        if (intent.version !== 1 || !intent.id || !intent.path || !intent.scope || !intent.createdAt || !intent.actor?.id) throw new Error('Malformed erasure intent');
        if (intent.reasonSha256 !== undefined && !/^[a-f0-9]{64}$/.test(intent.reasonSha256)) throw new Error('Malformed erasure reason commitment');
        resolveInside(this.root, intent.path);
      } catch (error) {
        throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', `Invalid erasure intent: ${name}`, {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      await this.completeErasureIntentLocked(intent);
      completed.push(intent.id);
    }
    return completed;
  }

  private async completeErasureIntentLocked(intent: ErasureIntent): Promise<string | null> {
    await invalidateWikiJobPlans(this.root, this.encryption);
    await this.encryption.erase(intent.id);
    if (await this.encryption.hasKey(intent.id)) {
      throw new AgentMemoryError('ENCRYPTION_FAILED', `Unable to destroy the wrapped key for ${intent.id}`);
    }
    const config = await this.config();
    const transaction = await VaultTransaction.begin(
      this.root,
      this.git,
      intent.actor,
      `memory: cryptographically erase ${safeLogToken(intent.id)}`,
      this.journalKey,
      config.policy.requireEncryptionFor,
    );
    this.activeTransaction = transaction;
    this.activePermission = 'admin';
    let ready = false;
    try {
      const timestamp = nowIso();
      const tombstone = {
        id: intent.id,
        type: 'memory-erased',
        scope: intent.scope,
        sensitivity: 'internal' as const,
        status: 'revoked',
        createdAt: intent.createdAt,
        updatedAt: timestamp,
        erasedAt: timestamp,
        reasonRecorded: Boolean(intent.reasonSha256),
        ...(intent.reasonSha256 ? { reasonSha256: intent.reasonSha256 } : {}),
      };
      const tombstoneBody = `# Erased memory ${intent.id}\n\nThe encrypted payload and its wrapped data key were destroyed.`;
      const serializedTombstone = config.policy.requireEncryptionFor.includes(tombstone.sensitivity)
        ? serializeMarkdown(...encryptedParts(await this.encryption.encrypt(tombstone, tombstoneBody, `tombstone:${intent.id}`)))
        : serializeMarkdown(tombstone, tombstoneBody);
      await this.writeManaged(intent.path, serializedTombstone);
      await this.installRuntimeIgnore();
      await this.appendLog('erase', intent.actor, `${intent.id}; cryptographic-erasure=true`);
      await this.rebuildGenerated(config);
      ready = true;
      const commit = await transaction.commit();
      recordCommit('erase', commit);
      await rm(this.erasureIntentPath(intent.id), { force: true });
      return commit;
    } catch (error) {
      if (!ready) await transaction.rollback();
      throw error;
    } finally {
      this.activeTransaction = null;
      this.activePermission = null;
    }
  }

  private erasureIntentPath(id: string): string {
    return join(this.root, '.amem', 'erasures', `${safeLogToken(id)}.json`);
  }

  private async verifyEvidenceIntegrity(
    options: { allowLegacyEvidence?: boolean; allowPlaintextRequiredEncryption?: boolean } = {},
  ): Promise<{ errors: string[]; documents: Array<MarkdownDocument<EvidenceMeta>> }> {
    const errors: string[] = [];
    const documents: Array<MarkdownDocument<EvidenceMeta>> = [];
    for (const file of await listMarkdown(resolveInside(this.root, 'evidence'))) {
      const path = toPosix(relative(this.root, file));
      try {
        const parsed = parseMarkdown<Record<string, unknown>>(await readFile(file, 'utf8'));
        const document = await this.materializeDocument<Record<string, unknown>>(path, parsed, options);
        documents.push(asEvidenceDocument(document, options));
      } catch (error) {
        throwIfCancelled();
        errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { errors, documents };
  }

  private async assertEvidenceReferences(paths: readonly string[], permission: Permission = 'read'): Promise<void> {
    for (const path of unique(paths)) {
      if (!path.startsWith('evidence/')) {
        throw new AgentMemoryError('VALIDATION_FAILED', `Candidate evidence reference is outside evidence/: ${path}`);
      }
      try {
        const document = await this.readDocument<Record<string, unknown>>(path, permission);
        if (document.meta.type !== 'evidence' || document.meta.immutable !== true) throw new Error('not immutable evidence');
        assertOrdinaryEvidence(document as unknown as MarkdownDocument<EvidenceMeta>);
      } catch (error) {
        throwIfCancelled();
        if (error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED') throw error;
        throw new AgentMemoryError('VALIDATION_FAILED', `Candidate evidence reference is missing or invalid: ${path}`);
      }
    }
  }

  private async validateManagedState(): Promise<void> {
    try {
      const config = await readVaultConfig(this.root);
      assertTenant(this.principal, config.tenantId);
      for (const directory of ['evidence', 'candidates', 'wiki']) {
        for (const file of await listMarkdown(resolveInside(this.root, directory))) {
          await this.readDocument<Record<string, unknown>>(toPosix(relative(this.root, file)), 'sync');
        }
      }
      const report = await this.healthReport('sync');
      if (!report.healthy) throw new AgentMemoryError('REMOTE_CONFLICT', 'Synchronized vault failed health validation', {
        conflicts: report.conflicts.length,
        expired: report.expired.length,
        deadLinks: report.deadLinks.length,
      });
    } catch (error) {
      throwIfCancelled();
      if (error instanceof AgentMemoryError && error.code === 'REMOTE_CONFLICT') throw error;
      throw new AgentMemoryError('REMOTE_CONFLICT', 'Synchronized vault failed canonical validation', {
        causeCode: error instanceof AgentMemoryError ? error.code : 'VALIDATION_FAILED',
      });
    }
  }

  private async findOneMemory(selector: string, permission: Permission = 'read'): Promise<MarkdownDocument<MemoryMeta>> {
    const memories = (await this.readDirectory<MemoryMeta>('wiki', permission)).filter((document) => document.meta.type === 'memory');
    const matches = memories.filter((memory) => memory.meta.id === selector || normalizeKey(memory.meta.key) === normalizeKey(selector));
    if (matches.length === 0) throw new AgentMemoryError('NOT_FOUND', `Memory not found: ${selector}`);
    if (matches.length > 1) throw new AgentMemoryError('VALIDATION_FAILED', `Selector is ambiguous; use an id: ${matches.map((item) => item.meta.id).join(', ')}`);
    return matches[0]!;
  }

  private async findErasureTarget(selector: string): Promise<MarkdownDocument<MemoryMeta | WikiPageMeta>> {
    const records = (await this.readDirectory<MemoryMeta | WikiPageMeta>('wiki', 'admin'))
      .filter((document) => document.meta.type === 'memory' || document.meta.type === 'wiki-page');
    const matches = records.filter(({ meta }) => meta.id === selector || (meta.type === 'wiki-page'
      ? meta.key === selector
      : normalizeKey(meta.key) === normalizeKey(selector)));
    if (matches.length === 0) throw new AgentMemoryError('NOT_FOUND', 'Memory or Wiki page not found');
    if (matches.length > 1) throw new AgentMemoryError('VALIDATION_FAILED', 'Selector is ambiguous; use an id');
    return matches[0]!;
  }

  private async promoteCandidate(candidate: MarkdownDocument<CandidateMeta>, superseded: Array<MarkdownDocument<MemoryMeta>>, reviewed: boolean): Promise<MarkdownDocument<MemoryMeta>> {
    const statement = candidateStatement(candidate.body);
    // Independently classified derivations must not share a canonical identity
    // merely because their visible key/text matches. Authorized matches are
    // merged by approve/consolidate before this creation path.
    const id = `mem-${shortId(JSON.stringify(['memory:v2', candidate.meta.id, candidate.meta.sensitivity]))}`;
    const config = await this.config();
    const filename = config.policy.requireEncryptionFor.includes(candidate.meta.sensitivity) ? id : `${slugify(candidate.meta.key)}-${id.slice(-6)}`;
    const path = `wiki/${candidate.meta.scope}/${candidate.meta.kind}/${filename}.md`;
    const occupied = (await this.readProjectionDirectory<Record<string, unknown>>('wiki'))
      .find(document => document.path === path || document.meta.id === id);
    if (occupied) {
      authorize(this.principal, 'review', { scope: scopeOf(occupied.meta), sensitivity: sensitivityOf(occupied.meta), tenantId: config.tenantId });
      throw new AgentMemoryError('VALIDATION_FAILED', 'Canonical identity is already occupied');
    }
    const timestamp = nowIso();
    for (const old of superseded) {
      old.meta.status = 'superseded';
      old.meta.supersededBy = path;
      old.meta.updatedAt = timestamp;
      old.meta.revision += 1;
      await this.writeDocument(old);
    }
    const meta: MemoryMeta = {
      id,
      type: 'memory',
      createdAt: timestamp,
      updatedAt: timestamp,
      validatedAt: timestamp,
      kind: candidate.meta.kind,
      key: candidate.meta.key,
      scope: candidate.meta.scope,
      sensitivity: candidate.meta.sensitivity,
      confidence: reviewed ? 1 : candidate.meta.confidence,
      status: 'active',
      evidence: candidate.meta.evidence,
      conditions: candidate.meta.conditions,
      tags: candidate.meta.tags,
      ...(candidate.meta.expiresAt ? { expiresAt: candidate.meta.expiresAt } : {}),
      revision: 1,
      ...(superseded.length > 0 ? { supersedes: superseded.map((item) => item.path) } : {}),
    };
    const memory = { path, meta, body: memoryBody(meta, statement, path) };
    await this.writeDocument(memory);
    candidate.meta.status = 'promoted';
    candidate.meta.promotedTo = path;
    candidate.meta.updatedAt = timestamp;
    candidate.meta.conflictsWith = [];
    await this.writeDocument(candidate);
    return memory;
  }

  private async rebuildGenerated(config: VaultConfig): Promise<void> {
    const memories = existsSync(join(this.root, 'wiki')) ? (await this.readProjectionDirectory<MemoryMeta>('wiki')).filter((document) => document.meta.type === 'memory') : [];
    const candidates = existsSync(join(this.root, 'candidates')) ? await this.readProjectionDirectory<CandidateMeta>('candidates') : [];
    const now = Date.now();
    const staticEvidence = new Set((await this.readProjectionDirectory<EvidenceMeta>('evidence'))
      .filter(source => !isEncryptedEnvelope(source.meta) && !source.meta.sourceUri?.startsWith('git+file:')).map(e => e.path));
    const safeMemories = memories.filter((memory) =>
      !memory.meta.projectReview && memory.meta.evidence?.every(path => staticEvidence.has(path)) &&
      !isEncryptedEnvelope(memory.meta) && !config.policy.requireEncryptionFor.includes(memory.meta.sensitivity));
    const active = safeMemories.filter((memory) => memory.meta.status === 'active' && (!memory.meta.expiresAt || Date.parse(memory.meta.expiresAt) > now) && factEffectiveAt(memory.meta, now));
    const resident = active
      .filter((memory) => config.policy.residentSensitivities.includes(memory.meta.sensitivity))
      .sort((a, b) => residentRank(a) - residentRank(b) || b.meta.confidence - a.meta.confidence || b.meta.updatedAt.localeCompare(a.meta.updatedAt))
      .slice(0, config.residentBudget);
    const memoryLines = resident.map((memory) => `- [${memory.meta.key}](./${memory.path}): ${candidateStatement(memory.body)}${factValidityConditions(memory.meta).length ? ` — ${factValidityConditions(memory.meta).join(' ')}` : ''}`);
    await this.writeManaged('MEMORY.md', ['# Resident memory', '', '> Auto-generated. Stable, frequently useful facts only; confidential entries are excluded.', '', ...(memoryLines.length ? memoryLines : ['_No approved resident memories yet._']), ''].join('\n'));

    const rows = safeMemories
      .sort((a, b) => a.meta.scope.localeCompare(b.meta.scope) || a.meta.key.localeCompare(b.meta.key))
      .map((memory) => `| [${escapeTable(memory.meta.key)}](./${memory.path}) | ${memory.meta.scope} | ${memory.meta.kind} | ${memory.meta.status} | ${memory.meta.confidence.toFixed(2)} |`);
    const pending = candidates.filter((candidate) =>
      candidate.meta.status === 'pending' &&
      !isEncryptedEnvelope(candidate.meta) &&
      !config.policy.requireEncryptionFor.includes(candidate.meta.sensitivity));
    await this.writeManaged('INDEX.md', [
      '# Memory index', '', '> Auto-generated from canonical Markdown. Confidential records are intentionally omitted.', '',
      '| Memory | Scope | Kind | Status | Confidence |', '| --- | --- | --- | --- | ---: |',
      ...(rows.length ? rows : ['| _None_ |  |  |  |  |']), '', `Pending non-confidential candidates: ${pending.length}.`,
      ...(pending.length ? ['', ...pending.map((candidate) => `- [${candidate.meta.id}](./${candidate.path}): ${candidate.meta.key}`)] : []), '',
    ].join('\n'));
    // Global projection intentionally exposes public/public pages only. Authenticated
    // catalog calls provide the caller's complete authorized navigation instead.
    const wikiDocuments = await this.readProjectionDirectory<Record<string, unknown>>('wiki');
    if (wikiDocuments.some((document) => ['wiki-page', 'wiki-rules'].includes(String(document.meta.type)))) {
      const evidenceDocuments = await this.readProjectionDirectory<Record<string, unknown>>('evidence');
      await this.writeManaged('WIKI.md', renderPublicWikiCatalog([...wikiDocuments, ...evidenceDocuments]));
    }
  }

  private async wikiCatalogMatches(): Promise<boolean> {
    try {
      const wiki = await this.readProjectionDirectory<Record<string, unknown>>('wiki');
      const path = resolveInside(this.root, 'WIKI.md');
      const expected = wiki.some((document) => ['wiki-page', 'wiki-rules'].includes(String(document.meta.type)));
      if (!existsSync(path)) return !expected;
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) return false;
      const evidence = await this.readProjectionDirectory<Record<string, unknown>>('evidence');
      return await readFile(path, 'utf8') === renderPublicWikiCatalog([...wiki, ...evidence]);
    } catch {
      throwIfCancelled();
      // Diagnostics contain neither the stored catalog text nor private metadata.
      return false;
    }
  }

  private async appendLog(action: string, actor: Actor, detail: string): Promise<void> {
    await this.appendManaged('log.md', `\n- ${nowIso()} \`${safeLogToken(action)}\` by \`${safeLogToken(actor.id)}\`: ${detail.replaceAll('\n', ' ').slice(0, 500)}\n`);
  }

  private async installAgentInstructions(): Promise<void> {
    const path = join(this.root, 'AGENTS.md');
    const instructions = agentInstructions();
    if (!existsSync(path)) return this.writeManaged('AGENTS.md', instructions);
    const existing = await readFile(path, 'utf8');
    if (!existing.includes('<!-- AGENT_MEMORY_WIKI_START -->')) await this.writeManaged('AGENTS.md', `${existing.trimEnd()}\n\n${instructions}`);
  }

  private async installRuntimeIgnore(): Promise<void> {
    const path = join(this.root, '.gitignore');
    const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
    const ignoresRuntime = existing.split(/\r?\n/).some((line) => {
      const normalized = line.trim().replace(/^\//, '').replace(/\/$/, '');
      return normalized === '.amem';
    });
    if (ignoresRuntime) return;
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    await this.writeManaged('.gitignore', `${existing}${prefix}\n# MemoBranch local runtime state\n.amem/\n`);
  }

  private async writeManaged(path: string, content: string): Promise<void> {
    throwIfCancelled();
    if (this.activeTransaction) await this.activeTransaction.write(path, content);
    else await writeText(resolveInside(this.root, path), content);
  }

  private async appendManaged(path: string, content: string): Promise<void> {
    throwIfCancelled();
    if (this.activeTransaction) await this.activeTransaction.append(path, content);
    else {
      const absolute = resolveInside(this.root, path);
      const current = existsSync(absolute) ? await readFile(absolute, 'utf8') : '';
      await writeText(absolute, `${current}${content}`);
    }
  }

  private async writeDocument<T extends object>(document: MarkdownDocument<T>, ordinaryOnly = false): Promise<void> {
    throwIfCancelled();
    const sensitivity = sensitivityOf(document.meta as Record<string, unknown>);
    const scope = scopeOf(document.meta as Record<string, unknown>);
    authorize(this.principal, this.activePermission ?? 'write', { scope, sensitivity });
    const config = await readVaultConfig(this.root);
    const oldPath = resolveInside(this.root, document.path);
    const wikiWrite = String((document.meta as Record<string, unknown>).type).startsWith('wiki-');
    // Semantic Wiki identities are global even when the caller's catalog is
    // filtered. A hidden existing target is not a new writable page. Reauthorize
    // its current envelope and authenticated metadata under the writer lock.
    if (wikiWrite && existsSync(oldPath)) await this.readDocument(document.path, this.activePermission ?? 'write', ordinaryOnly ? {} : undefined);
    const retainWikiEncryption = wikiWrite && existsSync(oldPath)
      && isEncryptedEnvelope(parseMarkdown<Record<string, unknown>>(await readFile(oldPath, 'utf8')).meta);
    const serialized = config.policy.requireEncryptionFor.includes(sensitivity) || retainWikiEncryption
      ? serializeMarkdown(...encryptedParts(await this.encryption.encrypt(document.meta, document.body)))
      : serializeMarkdown(document.meta, document.body);
    await this.writeManaged(document.path, serialized);
  }

  private async readDocument<T extends object>(rootPath: string, permission: Permission = 'read', selection?: ExperienceSelection): Promise<MarkdownDocument<T>> {
    throwIfCancelled();
    const config = await readVaultConfig(this.root);
    authorize(this.principal, permission, { tenantId: config.tenantId });
    const normalized = toPosix(relative(this.root, resolveInside(this.root, rootPath)));
    const parsed = parseMarkdown<Record<string, unknown>>(await readFile(resolveInside(this.root, normalized), 'utf8'));
    const scope = scopeOf(parsed.meta);
    const sensitivity = sensitivityOf(parsed.meta);
    authorize(this.principal, permission, { scope, sensitivity, tenantId: config.tenantId });
    if (selection && (sensitivity === 'sensitive' && selection.includeSensitive !== true || sensitivity === 'secret' && selection.includeSecret !== true)) {
      throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Explicit confidential document selection is required');
    }
    const document = await this.materializeDocument<T>(normalized, parsed, { config });
    const logicalMeta = document.meta as Record<string, unknown>;
    authorize(this.principal, permission, { scope: scopeOf(logicalMeta), sensitivity: sensitivityOf(logicalMeta), tenantId: config.tenantId });
    if (logicalMeta.type === 'memory' || logicalMeta.type === 'memory-candidate') await this.assertEvidenceReferences(logicalMeta.evidence as string[], permission);
    return document;
  }

  private async materializeDocument<T extends object>(
    path: string,
    parsed: { meta: Record<string, unknown>; body: string },
    options: { allowLegacyEvidence?: boolean; allowPlaintextRequiredEncryption?: boolean; config?: VaultConfig } = {},
  ): Promise<MarkdownDocument<T>> {
    const config = options.config ?? await readVaultConfig(this.root);
    const sensitivity = sensitivityOf(parsed.meta);
    if (config.policy.requireEncryptionFor.includes(sensitivity) && !isEncryptedEnvelope(parsed.meta) && !options.allowPlaintextRequiredEncryption) {
      throw new AgentMemoryError('ENCRYPTION_FAILED', `Confidential document is not encrypted: ${path}`);
    }
    let document: MarkdownDocument<Record<string, unknown>>;
    if (isEncryptedEnvelope(parsed.meta)) {
      const logical = await this.encryption.decrypt<Record<string, unknown>>(parsed.meta as EncryptedEnvelopeMeta, parsed.body);
      const logicalMeta = logical.meta;
      if (logicalMeta.id !== parsed.meta.id || logicalMeta.type !== parsed.meta.type || logicalMeta.scope !== parsed.meta.scope || logicalMeta.sensitivity !== parsed.meta.sensitivity) {
        throw new AgentMemoryError('ENCRYPTION_FAILED', `Encrypted envelope metadata mismatch for ${String(parsed.meta.id ?? 'unknown')}`);
      }
      document = { path, meta: logicalMeta, body: logical.body };
    } else {
      document = { path, meta: parsed.meta, body: parsed.body };
    }
    assertManagedDocument(document, options);
    return document as unknown as MarkdownDocument<T>;
  }

  private async readProjectionDirectory<T extends object>(directory: string): Promise<Array<MarkdownDocument<T>>> {
    const documents: Array<MarkdownDocument<T>> = [];
    const sources = directory === 'wiki' || directory === 'candidates'
      ? new Map((await this.readProjectionDirectory<Record<string, unknown>>('evidence')).map(source => [source.path, source])) : undefined;
    for (const file of await listMarkdown(resolveInside(this.root, directory))) {
      const path = toPosix(relative(this.root, file));
      const parsed = parseMarkdown<Record<string, unknown>>(await readFile(file, 'utf8'));
      // Confidential documents are excluded before their body is used by generated
      // projections, so the minimal envelope is sufficient and needs no key.
      const document = { path, meta: parsed.meta, body: parsed.body };
      if (!isEncryptedEnvelope(parsed.meta)) assertManagedDocument(document);
      if (!isEncryptedEnvelope(parsed.meta) && (parsed.meta.type === 'memory' || parsed.meta.type === 'memory-candidate')) {
        // Global projections use only already-public outer metadata, never the
        // current operator's authority to decrypt unrelated source records.
        const references = (parsed.meta.evidence as string[]).flatMap(path => sources?.get(path) ?? []);
        if (references.some(source => isEncryptedEnvelope(source.meta))) continue;
        for (const source of references) assertOrdinaryEvidence(source as unknown as MarkdownDocument<EvidenceMeta>);
      }
      documents.push(document as unknown as MarkdownDocument<T>);
    }
    return documents;
  }

  private async readDirectory<T extends object>(directory: string, permission: Permission = 'read', selection?: Pick<SearchOptions, 'includeSensitive' | 'includeSecret'>): Promise<Array<MarkdownDocument<T>>> {
    const config = await this.config();
    authorize(this.principal, permission, { tenantId: config.tenantId });
    const documents: Array<MarkdownDocument<T>> = [];
    for (const file of await listMarkdown(resolveInside(this.root, directory))) {
      try {
        if (selection) {
          // Inspect the envelope classification before asking for a
          // key. Opting out of confidential recall must not decrypt it first.
          const projection = parseMarkdown<Record<string, unknown>>(await readFile(file, 'utf8'));
          const sensitivity = sensitivityOf(projection.meta);
          if (sensitivity === 'sensitive' && selection.includeSensitive !== true || sensitivity === 'secret' && selection.includeSecret !== true) continue;
        }
        documents.push(await this.readDocument<T>(toPosix(relative(this.root, file)), permission));
      } catch (error) {
        if (error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED') continue;
        throw error;
      }
    }
    return documents;
  }

  /** @internal Read-only adapter boundary; never wrap a canonical mutation. */
  async withReadSnapshot<T>(action: () => Promise<T>, permission: Permission, diagnostics = false): Promise<T> {
    return this.settledRead(action, permission, diagnostics);
  }

  private async settledRead<T>(action: () => Promise<T>, permission: Permission = 'read', diagnostics = false): Promise<T> {
    authorize(this.principal, permission);
    const identity = stableWikiJson(this.principal);
    // Diagnostic actions perform their own config/tenant checks and can report
    // malformed configuration instead of failing before healthReport runs.
    if (diagnostics) this.assertInitialized();
    else await this.config();
    const checked = async () => {
      throwIfCancelled();
      if (!diagnostics) await this.config();
      if (!diagnostics && (await pendingTransactionCount(this.root) > 0 || existsSync(join(this.root, '.amem', 'sync-intent.json')))) {
        throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Recover pending transactions before reading canonical data');
      }
      const result = await action();
      if (identity !== stableWikiJson(this.principal)) throw new AgentMemoryError('AUTHORIZATION_DENIED', 'Read authority changed');
      return result;
    };
    const existing = this.readSnapshots.getStore();
    if (existing?.active) {
      const result = await checked();
      if (!existing.active) throw new AgentMemoryError('VALIDATION_FAILED', 'The enclosing read snapshot ended; retry the operation');
      return result;
    }
    return withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      const lease = { active: true };
      try { return await this.readSnapshots.run(lease, checked); }
      finally { lease.active = false; }
    });
  }

  private async scanDirectory<T extends object>(directory: string, permission: Permission = 'read'): Promise<{ documents: Array<MarkdownDocument<T>>; errors: string[] }> {
    const config = await this.config();
    authorize(this.principal, permission, { tenantId: config.tenantId });
    const documents: Array<MarkdownDocument<T>> = [];
    const errors: string[] = [];
    for (const file of await listMarkdown(resolveInside(this.root, directory))) {
      const path = toPosix(relative(this.root, file));
      try {
        documents.push(await this.readDocument<T>(path, permission));
      } catch (error) {
        if (error instanceof AgentMemoryError && error.code === 'AUTHORIZATION_DENIED') continue;
        errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { documents, errors };
  }

  private async findById<T extends object>(directory: string, id: string, permission: Permission = 'read'): Promise<MarkdownDocument<T> | null> {
    return (await this.readDirectory<T>(directory, permission)).find((document) => (document.meta as { id?: unknown }).id === id) ?? null;
  }

  private async requireById<T extends object>(directory: string, id: string, permission: Permission = 'read'): Promise<MarkdownDocument<T>> {
    const document = await this.findById<T>(directory, id, permission);
    if (!document) throw new AgentMemoryError('NOT_FOUND', `${directory} document not found: ${id}`);
    return document;
  }

  private assertInitialized(): void {
    if (!existsSync(join(this.root, 'agent-memory.json'))) throw new AgentMemoryError('VAULT_NOT_INITIALIZED', `Not a MemoBranch vault: ${this.root}. Run "amem init" first.`);
  }
}

async function listMarkdown(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  if ((await lstat(root)).isSymbolicLink()) {
    throw new AgentMemoryError('VALIDATION_FAILED', `Symbolic links are not allowed in managed vault paths: ${root}`);
  }
  const entries = await readdir(root, { withFileTypes: true });
  const output: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new AgentMemoryError('VALIDATION_FAILED', `Symbolic links are not allowed in managed vault paths: ${path}`);
    }
    if (entry.isDirectory()) output.push(...(await listMarkdown(path)));
    else if (entry.isFile() && entry.name.endsWith('.md')) output.push(path);
  }
  return output;
}

function assertOrdinaryEvidence(document: MarkdownDocument<EvidenceMeta>): void {
  if (readWikiImportArtifact(document)) throw new AgentMemoryError('VALIDATION_FAILED', 'Compiled Wiki imports support the separate Wiki workflow, not ordinary memories');
}

function validateProposal(proposal: ProposedMemory, maximum: number): void {
  if (!proposal.statement.trim() || !proposal.key.trim()) throw new AgentMemoryError('VALIDATION_FAILED', 'Memory statement and key are required');
  if (proposal.statement.length > maximum) throw new AgentMemoryError('CONTENT_TOO_LARGE', 'Memory statement exceeds the configured limit');
  if (!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1) throw new AgentMemoryError('VALIDATION_FAILED', 'Confidence must be between 0 and 1');
  if (proposal.expiresAt && Number.isNaN(Date.parse(proposal.expiresAt))) throw new AgentMemoryError('VALIDATION_FAILED', 'expiresAt must be an ISO date');
}

function candidateIdentity(proposal: ProposedMemory, evidence: string[]): string {
  return JSON.stringify(['candidate:v2', proposal.scope, proposal.kind, proposal.key.trim(), proposal.statement.trim(),
    proposal.sensitivity, proposal.confidence, proposal.explicit, unique(evidence).sort(),
    unique(proposal.conditions).sort(), unique(proposal.tags).sort(), proposal.expiresAt ?? null]);
}

function metadataReferenceErrors(documents: Array<MarkdownDocument<object>>): string[] {
  const errors: string[] = [];
  const entries = documents.map((document) => ({ document, meta: document.meta as Record<string, unknown> }));
  const byId = new Map<string, string[]>();
  const evidencePaths = new Set(entries.filter(({ meta }) => meta.type === 'evidence').map(({ document }) => document.path));
  const memoryPaths = new Set(entries
    .filter(({ meta }) => meta.type === 'memory' || meta.type === 'memory-erased')
    .map(({ document }) => document.path));
  const memoryIds = new Set(entries.filter(({ meta }) => meta.type === 'memory').map(({ meta }) => String(meta.id)));
  for (const { document, meta } of entries) {
    const id = String(meta.id);
    byId.set(id, [...(byId.get(id) ?? []), document.path]);
    if (meta.type === 'memory-candidate' || meta.type === 'memory') {
      for (const reference of meta.evidence as string[]) {
        if (!evidencePaths.has(reference)) errors.push(`${document.path}: evidence reference is missing or invalid: ${reference}`);
      }
    }
    if (meta.type === 'memory-candidate') {
      if (typeof meta.promotedTo === 'string' && !memoryPaths.has(meta.promotedTo)) {
        errors.push(`${document.path}: promotedTo reference is missing: ${meta.promotedTo}`);
      }
      for (const reference of meta.conflictsWith as string[]) {
        if (!memoryIds.has(reference)) errors.push(`${document.path}: conflictsWith reference is missing: ${reference}`);
      }
    }
    if (meta.type === 'memory') {
      if (typeof meta.supersededBy === 'string' && !memoryPaths.has(meta.supersededBy)) {
        errors.push(`${document.path}: supersededBy reference is missing: ${meta.supersededBy}`);
      }
      for (const reference of (meta.supersedes as string[] | undefined) ?? []) {
        if (!memoryPaths.has(reference)) errors.push(`${document.path}: supersedes reference is missing: ${reference}`);
      }
    }
  }
  for (const [id, paths] of byId) {
    if (paths.length > 1) errors.push(`Duplicate managed document id ${id}: ${paths.join(', ')}`);
  }
  return errors;
}

function isCanonicalDocumentPath(path: string): boolean {
  return path.endsWith('.md') && ['evidence/', 'candidates/', 'wiki/'].some((prefix) => path.startsWith(prefix));
}

function auditSelector(selector: string): string {
  return /^mem-[a-f0-9]{12}$/.test(selector) ? selector : `selector-sha256:${sha256(selector).slice(0, 16)}`;
}

function constrainToEvidence(
  proposal: ProposedMemory,
  evidence: Array<{ scope: Scope; sensitivity: Sensitivity }>,
): ProposedMemory {
  if (evidence.length === 0) return proposal;
  const maximumScope = evidence.reduce((current, item) => Math.min(current, scopes.indexOf(item.scope)), scopes.length - 1);
  const minimumSensitivity = evidence.reduce((current, item) => Math.max(current, sensitivities.indexOf(item.sensitivity)), 0);
  const scope = scopes[Math.min(scopes.indexOf(proposal.scope), maximumScope)] ?? evidence[0]!.scope;
  const sensitivity = sensitivities[Math.max(sensitivities.indexOf(proposal.sensitivity), minimumSensitivity)] ?? evidence[0]!.sensitivity;
  return { ...proposal, scope, sensitivity };
}

function candidateBody(meta: CandidateMeta, statement: string): string {
  const evidence = meta.evidence.length ? meta.evidence.map((path) => `- [${basename(path)}](${relativeLink(`candidates/${meta.id}.md`, path)})`) : ['- _No evidence attached; manual review required._'];
  return [`# Candidate: ${meta.key}`, '', statement.trim(), '', '## Evidence', '', ...evidence].join('\n');
}

// Duplicate statements can have differently classified derivations. Preserve
// the strongest restrictions before serializing any newly attached provenance.
function mergeDerivation(memory: MarkdownDocument<MemoryMeta>, candidate: MarkdownDocument<CandidateMeta>): void {
  const statement = candidateStatement(memory.body);
  memory.meta.sensitivity = sensitivities[Math.max(
    sensitivities.indexOf(memory.meta.sensitivity), sensitivities.indexOf(candidate.meta.sensitivity),
  )]!;
  memory.meta.evidence = unique([...memory.meta.evidence, ...candidate.meta.evidence]);
  memory.meta.conditions = unique([...memory.meta.conditions, ...candidate.meta.conditions]);
  memory.meta.tags = unique([...memory.meta.tags, ...candidate.meta.tags]);
  const expirations = [memory.meta.expiresAt, candidate.meta.expiresAt].filter((value): value is string => Boolean(value));
  if (expirations.length) memory.meta.expiresAt = expirations.sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  memory.body = memoryBody(memory.meta, statement, memory.path);
}

// A future start still matters when checking if two versions can overlap.
function intervalEnded(meta: MemoryMeta) {
  const now = Date.now();
  return !!((meta.expiresAt && Date.parse(meta.expiresAt) <= now) ||
    (meta.validUntil && Date.parse(meta.validUntil) <= now));
}

function memoryBody(meta: MemoryMeta, statement: string, memoryPath: string): string {
  const conditions = meta.conditions.length ? meta.conditions.map((condition) => `- ${condition}`) : ['- Always, unless superseded or expired.'];
  const evidence = meta.evidence.length ? meta.evidence.map((path) => `- [${basename(path)}](${relativeLink(memoryPath, path)})`) : ['- _Approved explicitly without attached evidence._'];
  return [`# ${meta.key}`, '', statement.trim(), '', '## Applies when', '', ...conditions, '', '## Evidence', '', ...evidence].join('\n');
}

function relativeLink(from: string, to: string): string {
  const value = posix.relative(posix.dirname(from), to);
  return value.startsWith('.') ? value : `./${value}`;
}

function candidateStatement(body: string): string {
  return body.replace(/^#\s+[^\n]+\n+/, '').split(/\n##\s+/)[0]?.trim() ?? body.trim();
}

function normalizeStatement(body: string): string {
  return candidateStatement(body).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function residentRank(memory: MarkdownDocument<MemoryMeta>): number {
  return ({ preference: 0, fact: 1, decision: 2, procedure: 3, episode: 4 } as const)[memory.meta.kind];
}

function resolveMarkdownLink(source: string, target: string): string | null {
  const clean = target.split('#')[0];
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  const resolved = clean.startsWith('/') ? posix.normalize(clean.slice(1)) : posix.normalize(posix.join(posix.dirname(source), clean));
  return resolved.startsWith('../') ? null : resolved;
}

function escapeTable(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function toPosix(value: string): string {
  return value.split('\\').join('/');
}

function scopeOf(meta: Record<string, unknown>): Scope {
  return ['user', 'project', 'team', 'public'].includes(String(meta.scope)) ? (meta.scope as Scope) : 'project';
}

function sensitivityOf(meta: Record<string, unknown>): Sensitivity {
  return ['public', 'internal', 'sensitive', 'secret'].includes(String(meta.sensitivity)) ? (meta.sensitivity as Sensitivity) : 'internal';
}

function encryptedParts(value: { meta: EncryptedEnvelopeMeta; body: string }): [EncryptedEnvelopeMeta, string] {
  return [value.meta, value.body];
}

function safeLogToken(value: string): string {
  return value.replace(/[^\p{L}\p{N}._:/=-]+/gu, ' ').trim().slice(0, 160);
}

function agentInstructions(): string {
  return `<!-- AGENT_MEMORY_WIKI_START -->
# MemoBranch instructions

This folder is a durable, Git-versioned memory vault. Read \`MEMORY.md\` first, then use search for long-tail details.

## Invariants

- \`evidence/\` is immutable evidence. Never edit or delete captured files.
- \`candidates/\` is a review queue. Pending candidates are not truth.
- \`wiki/\` contains canonical memories. Respect scope, sensitivity, status, conditions, and expiry.
- Use the CLI or MCP tools for writes so transactions, Git attribution, policy, and indexes stay correct.
- Confidential records require the configured master key and are never written to resident or persistent search indexes.
- Conflicts stay visible until an authorized reviewer approves a replacement.
- A single anecdote must not become a general procedure.

## Retrieval

Call \`memory_context\` with the current question. Cite returned paths when using a memory.
<!-- AGENT_MEMORY_WIKI_END -->
`;
}
