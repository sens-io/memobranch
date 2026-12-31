import { existsSync } from 'node:fs';
import { lstat, open, readdir, readFile, stat } from 'node:fs/promises';
import { join, posix, relative } from 'node:path';
import { assertManagedDocument } from './document-schema.js';
import { factEffectiveAt, factValidityFields } from './effective-time.js';
import { isEncryptedEnvelope } from './encryption.js';
import { AgentMemoryError } from './errors.js';
import { isEmbeddingVector, type LlmClient } from './llm.js';
import { extractMarkdownLinks, parseMarkdown, titleFromBody } from './markdown.js';
import { operationSignal, throwIfCancelled } from './operation.js';
import { assertTenant, authorize, canAccess, localAdminPrincipal, type Permission, type Principal } from './policy.js';
import type { MarkdownDocument, Scope, SearchHit, Sensitivity, VaultConfig } from './types.js';
import { pendingTransactionCount } from './transaction.js';
import { resolveInside, sha256, unique, withFileLock, writeText } from './utils.js';

const INDEX_VERSION = 7 as const;
const EMBEDDING_CACHE_VERSION = 1 as const;

export interface IndexedDocument {
  path: string;
  id: string;
  title: string;
  kind: string;
  scope: Scope;
  sensitivity: Sensitivity;
  body: string;
  terms: string[];
  links: string[];
  status?: string;
  expiresAt?: string;
  validFrom?: string;
  validUntil?: string;
  contentHash: string;
  sourceSize: number;
  sourceMtimeMs: number;
  sourceIdentity: string;
  cacheHash: string;
}

interface StoredIndex {
  version: typeof INDEX_VERSION;
  updatedAt: string;
  documents: IndexedDocument[];
}

interface EmbeddingCache {
  version: typeof EMBEDDING_CACHE_VERSION;
  model: string;
  vectors: Record<string, number[]>;
}

export interface SearchOptions {
  limit?: number;
  includeSensitive?: boolean;
  includeSecret?: boolean;
  includeEvidence?: boolean;
  includeCandidates?: boolean;
  expandLinks?: boolean;
  semantic?: boolean;
  principal?: Principal;
}

export interface ReindexResult {
  documents: number;
  updated: number;
  removed: number;
  confidentialSkipped: number;
  semanticStatus: 'disabled' | 'ready' | 'degraded';
  rebuilt: boolean;
}

export interface RefreshOptions {
  semantic?: boolean;
  principal?: Principal;
  permission?: Permission;
}

export interface SearchResult {
  hits: SearchHit[];
  strategy: 'lexical' | 'hybrid';
  semanticStatus: 'disabled' | 'ready' | 'degraded';
  indexRebuilt: boolean;
}

export interface SearchIndexHealth {
  healthy: boolean;
  documents: number;
  error?: string;
}

export type SecureDocumentReader = (relativePath: string) => Promise<MarkdownDocument<Record<string, unknown>>>;

export class PersistentSearchIndex {
  private readonly indexPath: string;
  private readonly embeddingPath: string;
  private trustedIndex: StoredIndex | null = null;
  private trustedFileIdentity: string | null = null;

  constructor(
    readonly root: string,
    readonly config: VaultConfig,
    readonly llm?: LlmClient,
    readonly secureReader?: SecureDocumentReader,
    private readonly readSnapshot?: <T>(permission: Permission, action: () => Promise<T>) => Promise<T>,
  ) {
    this.indexPath = join(root, '.amem', 'search-index.json');
    this.embeddingPath = join(root, '.amem', 'embeddings.json');
  }

  async refresh(options: RefreshOptions = {}): Promise<ReindexResult> {
    throwIfCancelled();
    const principal = options.principal ?? localAdminPrincipal();
    const permission = options.permission ?? 'maintain';
    assertTenant(principal, this.config.tenantId);
    authorize(principal, permission);
    let rebuilt = !(await this.indexIsValid());
    const files = await listMarkdown(join(this.root, 'wiki'));
    if (files.length > this.config.index.maxDocuments) {
      throw new Error(`Vault contains ${files.length} documents; configured index maximum is ${this.config.index.maxDocuments}`);
    }
    let previous = await this.readIndex();
    if (!rebuilt && !this.trustedIndex && !(await this.health()).healthy) {
      rebuilt = true;
      previous = { version: INDEX_VERSION, updatedAt: new Date(0).toISOString(), documents: [] };
    }
    const byPath = new Map(previous.documents.map((document) => [document.path, document]));
    const documents: IndexedDocument[] = [];
    let updated = 0;
    let confidentialSkipped = 0;
    for (const file of files) {
      throwIfCancelled();
      const relativePath = toPosix(relative(this.root, file));
      try {
        const source = await stat(file);
        const identity = statIdentity(source);
        const cached = byPath.get(relativePath);
        if (cached?.sourceIdentity === identity) {
          documents.push(cached);
          continue;
        }
        const outer = await readOuterMeta(file);
        if (String(outer.type).startsWith('wiki-')) continue;
        const sensitivity = sensitivityOf(outer);
        if (this.config.policy.requireEncryptionFor.includes(sensitivity) || isEncryptedEnvelope(outer)) {
          confidentialSkipped += 1;
          continue;
        }
        const raw = await readFile(file, 'utf8');
        const contentHash = sha256(raw);
        if (cached?.contentHash === contentHash) {
          documents.push(withSourceState(cached, source.size, source.mtimeMs, identity));
          updated += 1;
          continue;
        }
        documents.push(indexDocument(relativePath, raw, contentHash, source.size, source.mtimeMs, identity));
        updated += 1;
      } catch {
        // Malformed files are omitted here and reported by doctor.
      }
    }
    const currentPaths = new Set(documents.map((document) => document.path));
    const removed = previous.documents.filter((document) => !currentPaths.has(document.path)).length;
    const index: StoredIndex = { version: INDEX_VERSION, updatedAt: new Date().toISOString(), documents };
    throwIfCancelled();
    if (rebuilt || updated > 0 || removed > 0) await writeText(this.indexPath, `${JSON.stringify(index)}\n`);
    this.trustedIndex = index;
    this.trustedFileIdentity = await fileIdentity(this.indexPath);

    let semanticStatus: ReindexResult['semanticStatus'] = 'disabled';
    if (options.semantic && this.config.index.embeddingModel) {
      try {
        await this.refreshEmbeddings(documents, principal, permission);
        semanticStatus = 'ready';
      } catch {
        throwIfCancelled();
        semanticStatus = 'degraded';
      }
    }
    return { documents: documents.length, updated, removed, confidentialSkipped, semanticStatus, rebuilt };
  }

  async search(query: string, options: SearchOptions = {}, beforeFilter = false): Promise<SearchResult> {
    throwIfCancelled();
    const principal = options.principal ?? localAdminPrincipal();
    assertTenant(principal, this.config.tenantId);
    authorize(principal, 'read');
    let semanticStatus: SearchResult['semanticStatus'] = 'disabled';
    // Establish the shared lexical index before selecting the caller's documents.
    // Semantic provider calls happen only after that authorization boundary.
    const refreshed = await this.ensureTrusted(principal);
    semanticStatus = refreshed.semanticStatus;
    const index = this.trustedIndex!;
    const documents = index.documents.filter((document) =>
      isActive(document) && canAccess(principal, document.scope, document.sensitivity) && selectedArea(document.path, options));
    const ephemeral = await this.loadEphemeralSelected(principal, options);
    const ephemeralPaths = new Set(ephemeral.map((document) => document.path));
    documents.push(...ephemeral);

    const queryTerms = tokenize(query);
    if (queryTerms.length === 0) return { hits: [], strategy: 'lexical', semanticStatus, indexRebuilt: refreshed.rebuilt };
    let semantic = new Map<string, number>();
    if (options.semantic && this.config.index.embeddingModel) {
      try {
        semantic = await this.semanticScores(query, documents, ephemeralPaths, principal);
        semanticStatus = 'ready';
      } catch {
        throwIfCancelled();
        semanticStatus = 'degraded';
      }
    }

    // Provider waits can cross a fact/expiry boundary. Rank only what is current
    // now, before consuming the caller's result slots or expanding links.
    const currentDocuments = documents.filter(isActive);
    const documentFrequency = frequencies(currentDocuments, queryTerms);
    const lexical = new Map(currentDocuments.map((document) => [document.path, scoreDocument(document, queryTerms, documentFrequency, currentDocuments.length)]));
    const lexicalWeight = semantic.size > 0 ? this.config.index.lexicalWeight : 1;
    const semanticWeight = semantic.size > 0 ? this.config.index.semanticWeight : 0;
    const maximumLexical = Math.max(1, ...lexical.values());
    const scored = currentDocuments
      .map((document) => {
        const lexicalScore = (lexical.get(document.path) ?? 0) / maximumLexical;
        const semanticScore = semantic.get(document.path) ?? 0;
        return { document, lexicalScore, semanticScore, score: lexicalScore * lexicalWeight + semanticScore * semanticWeight };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.document.path.localeCompare(b.document.path));

    const requestedLimit = options.limit ?? 8;
    const limit = beforeFilter ? scored.length : Math.max(1, Math.min(requestedLimit, this.config.limits.maxResults));
    const selected = [...scored];
    const backlinkMap = buildBacklinks(currentDocuments);
    if (options.expandLinks !== false) {
      const selectedPaths = new Set(selected.map((entry) => entry.document.path));
      for (const entry of [...selected]) {
        for (const neighbor of unique([...entry.document.links, ...(backlinkMap.get(entry.document.path) ?? [])])) {
          if (selected.length >= limit || selectedPaths.has(neighbor)) continue;
          const document = currentDocuments.find((candidate) => candidate.path === neighbor);
          if (!document) continue;
          selected.push({ document, score: entry.score * 0.35, lexicalScore: 0, semanticScore: 0 });
          selectedPaths.add(neighbor);
        }
      }
    }

    const verify = async ({ document, score, lexicalScore, semanticScore }: (typeof selected)[number]): Promise<SearchHit | null> => {
      throwIfCancelled();
      try {
        if (!isActive(document)) return null;
        if (!this.secureReader) throw new Error('Canonical reader is unavailable');
        const canonical = await this.secureReader(document.path);
        const current = await stat(join(this.root, document.path));
        if (document.sourceIdentity && document.sourceIdentity !== statIdentity(current)) return null;
        const meta = canonical.meta;
        const scope = scopeOf(meta);
        const sensitivity = sensitivityOf(meta);
        const status = typeof meta.status === 'string' ? meta.status : undefined;
        const expiresAt = typeof meta.expiresAt === 'string' ? meta.expiresAt : undefined;
        if (!isActive({ ...document, scope, sensitivity, ...(status ? { status } : {}), ...(expiresAt ? { expiresAt } : {}),
          ...factValidityFields(meta) })) return null;
        if (!canAccess(principal, scope, sensitivity)) return null;
        const links = extractMarkdownLinks(canonical.body)
          .map((target) => resolveLink(document.path, target))
          .filter((target): target is string => target !== null);
        return {
          path: document.path,
          id: typeof meta.id === 'string' ? meta.id : document.id,
          title: titleFromBody(canonical.body, document.path),
          kind: typeof meta.kind === 'string' ? meta.kind : String(meta.type ?? 'document'),
          scope,
          sensitivity,
          ...(status ? { status } : {}),
          ...factValidityFields(meta),
          score: Number(score.toFixed(4)),
          lexicalScore: Number(lexicalScore.toFixed(4)),
          semanticScore: Number(semanticScore.toFixed(4)),
          ...(semantic.has(document.path) ? { semanticApplied: true } : {}),
          snippet: makeSnippet(canonical.body, queryTerms),
          links,
          backlinks: backlinkMap.get(document.path) ?? [],
        } satisfies SearchHit;
      } catch {
        throwIfCancelled();
        return null;
      }
    };
    const verified: SearchHit[] = [];
    let cursor = 0;
    while (verified.length < limit && cursor < selected.length) {
      const batch = selected.slice(cursor, cursor + Math.min(32, limit - verified.length));
      cursor += batch.length;
      const hits = await Promise.all(batch.map(verify));
      verified.push(...hits.filter((hit): hit is SearchHit => hit !== null));
    }
    return { hits: verified, strategy: semantic.size > 0 ? 'hybrid' : 'lexical', semanticStatus, indexRebuilt: refreshed.rebuilt };
  }

  async health(): Promise<SearchIndexHealth> {
    throwIfCancelled();
    if (!(await this.indexIsValid())) return { healthy: false, documents: 0, error: 'Search index is missing, corrupt, or unsupported' };
    const index = await this.readIndex();
    const expected = new Map<string, string>();
    for (const file of await listMarkdown(join(this.root, 'wiki'))) {
      try {
        const outer = await readOuterMeta(file);
        if (String(outer.type).startsWith('wiki-')) continue;
        if (this.config.policy.requireEncryptionFor.includes(sensitivityOf(outer)) || isEncryptedEnvelope(outer)) continue;
        const raw = await readFile(file, 'utf8');
        const source = await stat(file);
        const path = toPosix(relative(this.root, file));
        expected.set(path, JSON.stringify(indexDocument(path, raw, sha256(raw), source.size, source.mtimeMs, statIdentity(source))));
      } catch {
        return { healthy: false, documents: index.documents.length, error: 'A canonical Wiki document is malformed' };
      }
    }
    if (expected.size !== index.documents.length || index.documents.some((document) => expected.get(document.path) !== JSON.stringify(document))) {
      return { healthy: false, documents: index.documents.length, error: 'Search index is stale' };
    }
    return { healthy: true, documents: index.documents.length };
  }

  private async ensureTrusted(principal: Principal): Promise<ReindexResult> {
    if (this.trustedIndex) {
      if (
        this.trustedFileIdentity === await fileIdentity(this.indexPath) &&
        await this.canonicalSourceStateMatches(this.trustedIndex)
      ) {
        return { documents: this.trustedIndex.documents.length, updated: 0, removed: 0, confidentialSkipped: 0, semanticStatus: 'disabled', rebuilt: false };
      }
      this.trustedIndex = null;
      this.trustedFileIdentity = null;
    }
    if (!this.trustedIndex && await this.indexIsValid()) {
      const health = await this.health();
      if (health.healthy) {
        this.trustedIndex = await this.readIndex();
        this.trustedFileIdentity = await fileIdentity(this.indexPath);
      }
    }
    if (!this.trustedIndex) return this.refresh({ principal, permission: 'read' });
    return { documents: this.trustedIndex.documents.length, updated: 0, removed: 0, confidentialSkipped: 0, semanticStatus: 'disabled', rebuilt: false };
  }

  invalidate(): void {
    this.trustedIndex = null;
    this.trustedFileIdentity = null;
  }

  private async canonicalSourceStateMatches(index: StoredIndex): Promise<boolean> {
    const expected = new Map(index.documents.map((document) => [document.path, document.sourceIdentity]));
    let visible = 0;
    for (const file of await listMarkdown(join(this.root, 'wiki'))) {
      try {
        const outer = await readOuterMeta(file);
        if (String(outer.type).startsWith('wiki-')) continue;
        const sensitivity = sensitivityOf(outer);
        if (this.config.policy.requireEncryptionFor.includes(sensitivity) || isEncryptedEnvelope(outer)) continue;
        visible += 1;
        const path = toPosix(relative(this.root, file));
        if (expected.get(path) !== statIdentity(await stat(file))) return false;
      } catch {
        return false;
      }
    }
    return visible === expected.size;
  }

  private async loadEphemeralSelected(principal: Principal, options: SearchOptions): Promise<IndexedDocument[]> {
    if (!this.secureReader) return [];
    const documents: IndexedDocument[] = [];
    for (const file of await allManagedMarkdown(this.root)) {
      throwIfCancelled();
      const relativePath = toPosix(relative(this.root, file));
      if (!selectedArea(relativePath, options)) continue;
      try {
        const outer = await readOuterMeta(file);
        if (String(outer.type).startsWith('wiki-')) continue;
        const scope = scopeOf(outer);
        const sensitivity = sensitivityOf(outer);
        if (!this.config.policy.requireEncryptionFor.includes(sensitivity) && !isEncryptedEnvelope(outer) && relativePath.startsWith('wiki/')) continue;
        if (sensitivity === 'sensitive' && !options.includeSensitive) continue;
        if (sensitivity === 'secret' && !options.includeSecret) continue;
        if (!canAccess(principal, scope, sensitivity)) continue;
        const logical = await this.secureReader(relativePath);
        const raw = `---\nplaceholder: true\n---\n${logical.body}`;
        const source = await stat(file);
        const document = indexParts(relativePath, logical.meta, logical.body, sha256(raw), source.size, source.mtimeMs, statIdentity(source));
        if (isActive(document)) documents.push(document);
      } catch {
        throwIfCancelled();
        // Authorization and key failures do not reveal the document through search.
      }
    }
    return documents;
  }

  private async refreshEmbeddings(documents: IndexedDocument[], principal: Principal, permission: Permission): Promise<void> {
    if (!this.llm?.canEmbed(this.config.index.embeddingModel) || !this.config.index.embeddingModel) throw new Error('Embeddings are not configured');
    const cache = await this.readEmbeddingCache();
    const vectors: Record<string, number[]> = {};
    const missing: IndexedDocument[] = [];
    let dimensions: number | undefined;
    for (const document of documents) {
      if (!isActive(document) || this.config.policy.requireEncryptionFor.includes(document.sensitivity)) continue;
      try {
        authorize(principal, permission, { scope: document.scope, sensitivity: document.sensitivity, tenantId: this.config.tenantId });
      } catch {
        continue;
      }
      const cached = cache.model === this.config.index.embeddingModel ? cache.vectors[document.contentHash] : undefined;
      if (cached) { vectors[document.contentHash] = cached; dimensions = cached.length; }
      else missing.push(document);
    }
    for (let offset = 0; offset < missing.length; offset += 32) {
      throwIfCancelled();
      const batch = missing.slice(offset, offset + 32).filter(isActive);
      if (!batch.length) continue;
      const results = await this.llm.embed(batch.map(embeddingText), this.config.index.embeddingModel, async () => {
        await this.embeddingSnapshot(permission, async () => {
          for (const document of batch) {
            throwIfCancelled();
            const path = resolveInside(this.root, document.path);
            let component = this.root;
            const parts = document.path.split('/');
            for (let index = 0; index < parts.length; index += 1) {
              component = join(component, parts[index]!);
              const entry = await lstat(component);
              if (entry.isSymbolicLink() || (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory())) {
                throw new AgentMemoryError('VALIDATION_FAILED', 'Embedding context is no longer a regular managed file');
              }
            }
            // All embedding inputs are unencrypted canonical records. Reading
            // plaintext directly preserves maintain-only reindex authorization;
            // using the read-bound secureReader here would require extra grants.
            const raw = await readFile(path, { encoding: 'utf8', signal: operationSignal() });
            const parsed = parseMarkdown<Record<string, unknown>>(raw);
            if (isEncryptedEnvelope(parsed.meta)) throw new AgentMemoryError('VALIDATION_FAILED', 'Embedding context is no longer available');
            const source = await stat(path);
            const current = indexDocument(document.path, raw, sha256(raw), source.size, source.mtimeMs, statIdentity(source));
            authorize(principal, permission, { scope: current.scope, sensitivity: current.sensitivity, tenantId: this.config.tenantId });
            if (!isActive(current) || this.config.policy.requireEncryptionFor.includes(current.sensitivity)
                || current.contentHash !== document.contentHash || current.sourceIdentity !== document.sourceIdentity) {
              throw new AgentMemoryError('VALIDATION_FAILED', 'Embedding context changed or is no longer currently effective');
            }
          }
          if (batch.some(document => !isActive(document))) throw new AgentMemoryError('VALIDATION_FAILED', 'Embedding context is no longer currently effective');
        });
        // Releasing the file lock is asynchronous too; no I/O follows this check.
        if (batch.some(document => !isActive(document))) throw new AgentMemoryError('VALIDATION_FAILED', 'Embedding context is no longer currently effective');
      });
      if (results.length !== batch.length || results.some(vector => !isEmbeddingVector(vector)
          || vector.length !== results[0]?.length)) {
        throw new Error('Invalid embedding batch');
      }
      if (dimensions !== undefined && results[0]?.length !== dimensions) {
        // A partial old cache must not prevent every future refresh from
        // reaching query-side validation after a model changes dimensions.
        await writeText(this.embeddingPath, `${JSON.stringify({ version: EMBEDDING_CACHE_VERSION, model: '', vectors: {} })}\n`);
        throw new Error('Embedding dimensions changed within the index');
      }
      dimensions ??= results[0]?.length;
      for (let index = 0; index < batch.length; index += 1) {
        const document = batch[index];
        const vector = results[index];
        if (document && vector) vectors[document.contentHash] = vector;
      }
    }
    throwIfCancelled();
    await writeText(this.embeddingPath, `${JSON.stringify({ version: EMBEDDING_CACHE_VERSION, model: this.config.index.embeddingModel, vectors })}\n`);
  }

  private async embeddingSnapshot<T>(permission: Permission, action: () => Promise<T>): Promise<T> {
    if (this.readSnapshot) return this.readSnapshot(permission, action);
    return withFileLock(join(this.root, '.amem', 'write.lock'), async () => {
      throwIfCancelled();
      if (await pendingTransactionCount(this.root) > 0 || existsSync(join(this.root, '.amem', 'sync-intent.json'))) {
        throw new AgentMemoryError('TRANSACTION_RECOVERY_FAILED', 'Recover pending transactions before checking embedding context');
      }
      return action();
    });
  }

  private async semanticScores(query: string, documents: IndexedDocument[], excludedPaths: ReadonlySet<string>, principal: Principal): Promise<Map<string, number>> {
    const safeDocuments = documents.filter((document) =>
      !excludedPaths.has(document.path) && !this.config.policy.requireEncryptionFor.includes(document.sensitivity));
    await this.refreshEmbeddings(safeDocuments, principal, 'read');
    const cache = await this.readEmbeddingCache();
    const [queryVector] = await this.llm!.embed([query], this.config.index.embeddingModel!);
    if (!isEmbeddingVector(queryVector)) throw new Error('Invalid query embedding');
    const currentDocuments = safeDocuments.filter(isActive);
    if (currentDocuments.some(document => cache.vectors[document.contentHash]?.length !== queryVector.length)) {
      // A provider can change dimensions behind the same model name. Refuse
      // mixed-space scoring now; rebuild the derived cache on the next call.
      await writeText(this.embeddingPath, `${JSON.stringify({ version: EMBEDDING_CACHE_VERSION, model: '', vectors: {} })}\n`);
      throw new Error('Query and document embedding dimensions differ');
    }
    return new Map(
      currentDocuments
        .map((document) => {
          const vector = cache.vectors[document.contentHash];
          return vector ? ([document.path, Math.max(0, cosine(queryVector, vector))] as const) : null;
        })
        .filter((entry): entry is readonly [string, number] => entry !== null),
    );
  }

  private async readIndex(): Promise<StoredIndex> {
    if (!existsSync(this.indexPath)) return { version: INDEX_VERSION, updatedAt: new Date(0).toISOString(), documents: [] };
    try {
      const value = JSON.parse(await readFile(this.indexPath, 'utf8')) as unknown;
      return isStoredIndex(value) ? value : { version: INDEX_VERSION, updatedAt: new Date(0).toISOString(), documents: [] };
    } catch {
      return { version: INDEX_VERSION, updatedAt: new Date(0).toISOString(), documents: [] };
    }
  }

  private async indexIsValid(): Promise<boolean> {
    if (!existsSync(this.indexPath)) return false;
    try {
      return isStoredIndex(JSON.parse(await readFile(this.indexPath, 'utf8')) as unknown);
    } catch {
      return false;
    }
  }

  private async readEmbeddingCache(): Promise<EmbeddingCache> {
    if (!existsSync(this.embeddingPath)) return { version: EMBEDDING_CACHE_VERSION, model: '', vectors: {} };
    try {
      const value = JSON.parse(await readFile(this.embeddingPath, 'utf8')) as EmbeddingCache;
      const vectors = value?.vectors;
      const entries = vectors && typeof vectors === 'object' && !Array.isArray(vectors) ? Object.values(vectors) : null;
      return value?.version === EMBEDDING_CACHE_VERSION && typeof value.model === 'string' && entries
        && entries.every(vector => isEmbeddingVector(vector) && vector.length === entries[0]?.length)
        ? value : { version: EMBEDDING_CACHE_VERSION, model: '', vectors: {} };
    } catch {
      return { version: EMBEDDING_CACHE_VERSION, model: '', vectors: {} };
    }
  }
}

export async function searchVault(root: string, query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
  // Use the same authenticated canonical reader and Wiki lifecycle checks as the
  // public vault API. Lazy import avoids the vault/index module dependency cycle.
  const { MemoryVault } = await import('./vault.js');
  return new MemoryVault(root, { principal: options.principal ?? localAdminPrincipal() }).search(query, options);
}

function indexDocument(relativePath: string, raw: string, contentHash: string, sourceSize: number, sourceMtimeMs: number, sourceIdentity: string): IndexedDocument {
  const parsed = parseMarkdown<Record<string, unknown>>(raw);
  assertManagedDocument({ path: relativePath, meta: parsed.meta, body: parsed.body });
  return indexParts(relativePath, parsed.meta, parsed.body, contentHash, sourceSize, sourceMtimeMs, sourceIdentity);
}

function indexParts(relativePath: string, meta: Record<string, unknown>, body: string, contentHash: string, sourceSize: number, sourceMtimeMs: number, sourceIdentity: string): IndexedDocument {
  const title = titleFromBody(body, relativePath);
  const links = extractMarkdownLinks(body)
    .map((target) => resolveLink(relativePath, target))
    .filter((target): target is string => target !== null);
  const tags = Array.isArray(meta.tags) ? meta.tags.filter((value): value is string => typeof value === 'string') : [];
  const document: Omit<IndexedDocument, 'cacheHash'> = {
    path: relativePath,
    id: typeof meta.id === 'string' ? meta.id : relativePath,
    title,
    kind: typeof meta.kind === 'string' ? meta.kind : String(meta.type ?? 'document'),
    scope: scopeOf(meta),
    sensitivity: sensitivityOf(meta),
    body,
    terms: tokenize(`${title}\n${String(meta.key ?? '')}\n${tags.join(' ')}\n${body}`),
    links,
    ...(typeof meta.status === 'string' ? { status: meta.status } : {}),
    ...(typeof meta.expiresAt === 'string' ? { expiresAt: meta.expiresAt } : {}),
    ...factValidityFields(meta),
    contentHash,
    sourceSize,
    sourceMtimeMs,
    sourceIdentity,
  };
  return { ...document, cacheHash: sha256(JSON.stringify(document)) };
}

function withSourceState(document: IndexedDocument, sourceSize: number, sourceMtimeMs: number, sourceIdentity: string): IndexedDocument {
  const { cacheHash: _cacheHash, ...rest } = document;
  const updated = { ...rest, sourceSize, sourceMtimeMs, sourceIdentity };
  return { ...updated, cacheHash: sha256(JSON.stringify(updated)) };
}

function isStoredIndex(value: unknown): value is StoredIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const index = value as Partial<StoredIndex>;
  if (index.version !== INDEX_VERSION || typeof index.updatedAt !== 'string' || !Array.isArray(index.documents)) return false;
  return index.documents.every((document) => {
    if (!document || typeof document !== 'object') return false;
    const candidate = document as Partial<IndexedDocument>;
    if (
      typeof candidate.path !== 'string' || !candidate.path.startsWith('wiki/') ||
      typeof candidate.id !== 'string' || typeof candidate.title !== 'string' || typeof candidate.kind !== 'string' ||
      !['user', 'project', 'team', 'public'].includes(String(candidate.scope)) ||
      !['public', 'internal', 'sensitive', 'secret'].includes(String(candidate.sensitivity)) ||
      typeof candidate.body !== 'string' || !Array.isArray(candidate.terms) || candidate.terms.some((term) => typeof term !== 'string') ||
      !Array.isArray(candidate.links) || candidate.links.some((link) => typeof link !== 'string') ||
      typeof candidate.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.contentHash) ||
      typeof candidate.sourceSize !== 'number' || !Number.isFinite(candidate.sourceSize) || candidate.sourceSize < 0 ||
      typeof candidate.sourceMtimeMs !== 'number' || !Number.isFinite(candidate.sourceMtimeMs) ||
      typeof candidate.sourceIdentity !== 'string' || !candidate.sourceIdentity ||
      typeof candidate.cacheHash !== 'string'
    ) return false;
    const { cacheHash, ...payload } = candidate as IndexedDocument;
    return cacheHash === sha256(JSON.stringify(payload));
  });
}

async function readOuterMeta(file: string): Promise<Record<string, unknown>> {
  const handle = await open(file, 'r');
  try {
    let content = '';
    for (let size = 1_024; size <= 65_536; size *= 2) {
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      content = buffer.subarray(0, bytesRead).toString('utf8');
      const ending = content.indexOf('\n---', 4);
      if (ending >= 0) return parseMarkdown<Record<string, unknown>>(`${content.slice(0, ending + 4)}\n`).meta;
      if (bytesRead < size) break;
    }
    throw new Error('Frontmatter exceeds 64 KiB or is malformed');
  } finally {
    await handle.close();
  }
}

async function allManagedMarkdown(root: string): Promise<string[]> {
  return (await Promise.all(['wiki', 'evidence', 'candidates'].map((name) => listMarkdown(join(root, name))))).flat().sort();
}

async function listMarkdown(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  if ((await lstat(root)).isSymbolicLink()) throw new Error(`Symbolic links are not allowed in managed vault paths: ${root}`);
  const entries = await readdir(root, { withFileTypes: true });
  const output: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in managed vault paths: ${path}`);
    if (entry.isDirectory()) output.push(...(await listMarkdown(path)));
    else if (entry.isFile() && entry.name.endsWith('.md')) output.push(path);
  }
  return output;
}

function tokenize(value: string): string[] {
  const normalized = value.normalize('NFKC').toLowerCase();
  // Keep dots inside names and versions, but exclude sentence-ending dots and ellipses.
  const words = normalized.match(/[a-z0-9][a-z0-9._-]*(?<!\.)/g) ?? [];
  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [];
  const cjk: string[] = [];
  for (const run of runs) {
    const chars = [...run];
    cjk.push(...chars);
    for (let index = 0; index < chars.length - 1; index += 1) cjk.push(`${chars[index]}${chars[index + 1]}`);
  }
  return [...words, ...cjk];
}

function frequencies(documents: IndexedDocument[], query: string[]): Map<string, number> {
  return new Map(unique(query).map((term) => [term, documents.filter((document) => document.terms.includes(term)).length]));
}

function scoreDocument(document: IndexedDocument, query: string[], termFrequency: Map<string, number>, total: number): number {
  const counts = new Map<string, number>();
  for (const term of document.terms) counts.set(term, (counts.get(term) ?? 0) + 1);
  const normalizedTitle = document.title.normalize('NFKC').toLowerCase();
  let score = 0;
  for (const term of query) {
    const count = counts.get(term) ?? 0;
    if (!count) continue;
    const idf = Math.log(1 + (total + 1) / ((termFrequency.get(term) ?? 0) + 1));
    score += (1 + Math.log(count)) * idf;
    if (normalizedTitle.includes(term)) score += 2.5;
  }
  return score;
}

function makeSnippet(body: string, queryTerms: string[]): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  const lower = compact.normalize('NFKC').toLowerCase();
  const indices = queryTerms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const center = indices.length > 0 ? Math.min(...indices) : 0;
  const start = Math.max(0, center - 100);
  const end = Math.min(compact.length, start + 360);
  return `${start > 0 ? '…' : ''}${compact.slice(start, end)}${end < compact.length ? '…' : ''}`;
}

function resolveLink(sourcePath: string, target: string): string | null {
  const clean = target.split('#')[0];
  if (!clean) return null;
  const resolved = clean.startsWith('/') ? posix.normalize(clean.slice(1)) : posix.normalize(posix.join(posix.dirname(sourcePath), clean));
  return resolved.startsWith('../') ? null : resolved;
}

function buildBacklinks(documents: IndexedDocument[]): Map<string, string[]> {
  const known = new Set(documents.map((document) => document.path));
  const backlinks = new Map<string, string[]>();
  for (const document of documents) {
    for (const target of document.links) {
      if (known.has(target)) backlinks.set(target, unique([...(backlinks.get(target) ?? []), document.path]));
    }
  }
  return backlinks;
}

function scopeOf(meta: Record<string, unknown>): Scope {
  return ['user', 'project', 'team', 'public'].includes(String(meta.scope)) ? (meta.scope as Scope) : 'project';
}

function sensitivityOf(meta: Record<string, unknown>): Sensitivity {
  return ['public', 'internal', 'sensitive', 'secret'].includes(String(meta.sensitivity))
    ? (meta.sensitivity as Sensitivity)
    : 'internal';
}

function isActive(document: IndexedDocument): boolean {
  if (['revoked', 'superseded', 'rejected', 'conflicted', 'promoted'].includes(document.status ?? '')) return false;
  return (!document.expiresAt || Date.parse(document.expiresAt) > Date.now()) && factEffectiveAt(document);
}

function selectedArea(path: string, options: SearchOptions): boolean {
  if (path.startsWith('evidence/')) return options.includeEvidence === true;
  if (path.startsWith('candidates/')) return options.includeCandidates === true;
  return path.startsWith('wiki/');
}

function embeddingText(document: IndexedDocument): string {
  return `${document.title}\n${document.body}`.slice(0, 16_000);
}

function cosine(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  // Scaling leaves cosine unchanged while preventing finite provider values
  // from overflowing or underflowing the products below.
  const leftScale = Math.max(...left.map(Math.abs));
  const rightScale = Math.max(...right.map(Math.abs));
  if (!leftScale || !rightScale) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = (left[index] ?? 0) / leftScale;
    const b = (right[index] ?? 0) / rightScale;
    dot += a * b;
    leftMagnitude += a * a;
    rightMagnitude += b * b;
  }
  return leftMagnitude && rightMagnitude ? Math.max(-1, Math.min(1, dot / Math.sqrt(leftMagnitude * rightMagnitude))) : 0;
}

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

async function fileIdentity(path: string): Promise<string | null> {
  try {
    const value = await stat(path);
    return `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function statIdentity(value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
}
