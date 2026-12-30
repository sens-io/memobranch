export const scopes = ['user', 'project', 'team', 'public'] as const;
export type Scope = (typeof scopes)[number];

export const sensitivities = ['public', 'internal', 'sensitive', 'secret'] as const;
export type Sensitivity = (typeof sensitivities)[number];

export const memoryKinds = ['preference', 'fact', 'episode', 'procedure', 'decision'] as const;
export type MemoryKind = (typeof memoryKinds)[number];

export type CandidateStatus = 'pending' | 'promoted' | 'rejected';
export type MemoryStatus = 'active' | 'conflicted' | 'superseded' | 'revoked';

export interface LegacyVaultConfig {
  version: 1;
  vaultId: string;
  name: string;
  createdAt: string;
  residentBudget: number;
  minimumConfidence: number;
  minimumProcedureEvidence: number;
}

export interface VaultConfig {
  version: 2;
  vaultId: string;
  tenantId: string;
  name: string;
  createdAt: string;
  residentBudget: number;
  minimumConfidence: number;
  minimumProcedureEvidence: number;
  policy: {
    residentSensitivities: Sensitivity[];
    requireEncryptionFor: Sensitivity[];
  };
  index: {
    maxDocuments: number;
    lexicalWeight: number;
    semanticWeight: number;
    embeddingModel: string | null;
  };
  remote: {
    name: string;
    url: string;
    branch: string;
    push: boolean;
  } | null;
  maintenance: {
    intervalMs: number;
    debounceMs: number;
    autoSync: boolean;
  };
  limits: {
    maxContentCharacters: number;
    maxQueryCharacters: number;
    maxResults: number;
    maxContextCharacters: number;
  };
}

export interface Actor {
  id: string;
  name: string;
  email?: string;
}

export interface EvidenceMeta {
  id: string;
  type: 'evidence';
  createdAt: string;
  actor: string;
  sourceUri?: string;
  scope: Scope;
  sensitivity: Sensitivity;
  sha256: string;
  digestVersion?: 2 | 3 | 4 | 5;
  legacySha256?: string;
  immutable: true;
  /** Exact PDF bytes, never part of a model source/context payload. */
  pdfOriginal?: PdfOriginal;
}

export interface PdfTextOriginal {
  version: 1;
  mediaType: 'application/pdf';
  encoding: 'base64';
  bytes: number;
  sha256: string;
  data: string;
  pages: number;
  parser: string;
  emptyPages: number[];
  extractionSha256: string;
}

/** Explicitly processed originals use a separate evidence identity domain. */
export interface PdfProcessedOriginal extends Omit<PdfTextOriginal, 'version'> {
  version: 2;
  processing: import('./pdf-processing-schema.js').PdfPageProcessing;
}
export type PdfOriginal = PdfTextOriginal | PdfProcessedOriginal;

export interface CandidateMeta {
  id: string;
  type: 'memory-candidate';
  createdAt: string;
  updatedAt: string;
  kind: MemoryKind;
  key: string;
  scope: Scope;
  sensitivity: Sensitivity;
  confidence: number;
  explicit: boolean;
  status: CandidateStatus;
  evidence: string[];
  conditions: string[];
  tags: string[];
  expiresAt?: string;
  conflictsWith: string[];
  rejectionReason?: string;
  promotedTo?: string;
}

export interface MemoryMeta {
  projectReview?: import('./git-project.js').ProjectReview;
  feedback?: { helpful: number; harmful: number; lastUsed: string };
  id: string;
  type: 'memory';
  createdAt: string;
  updatedAt: string;
  validatedAt: string;
  kind: MemoryKind;
  key: string;
  scope: Scope;
  sensitivity: Sensitivity;
  confidence: number;
  status: MemoryStatus;
  evidence: string[];
  conditions: string[];
  tags: string[];
  expiresAt?: string;
  validFrom?: string;
  validUntil?: string;
  revision: number;
  supersedes?: string[];
  supersededBy?: string;
  revokedAt?: string;
  revocationReason?: string;
}

export interface MarkdownDocument<T extends object> {
  path: string;
  meta: T;
  body: string;
}

export interface SearchHit {
  path: string;
  id: string;
  title: string;
  kind: string;
  scope?: Scope;
  sensitivity?: Sensitivity;
  status?: string;
  score: number;
  snippet: string;
  links: string[];
  backlinks: string[];
  lexicalScore?: number;
  semanticScore?: number;
  /** True only when this record actually participated in semantic scoring. */
  semanticApplied?: boolean;
  validFrom?: string;
  validUntil?: string;
}

export interface DoctorReport {
  healthy: boolean;
  counts: {
    evidence: number;
    candidates: number;
    activeMemories: number;
  };
  pendingCandidates: string[];
  conflicts: string[];
  expired: string[];
  deadLinks: Array<{ source: string; target: string }>;
  orphans: string[];
  configVersion?: number;
  git?: { healthy: boolean; head: string | null; dirty: boolean; error?: string };
  index?: { healthy: boolean; documents: number; error?: string };
  evidence?: { healthy: boolean; errors: string[] };
  documents?: { healthy: boolean; errors: string[] };
  recovery?: { pending: number };
  configuration?: { healthy: boolean; error?: string };
}

export interface ProposedMemory {
  kind: MemoryKind;
  key: string;
  statement: string;
  scope: Scope;
  sensitivity: Sensitivity;
  confidence: number;
  explicit: boolean;
  conditions: string[];
  tags: string[];
  expiresAt?: string;
}
