import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "./pavraAssistant.ts";

export const PAVRA_MEMORY_VERSIONS_MAX = 24;
export const PAVRA_MEMORY_CLAIMS_MAX = 200;
export const PAVRA_MEMORY_CONFLICTS_MAX = 32;
export const PAVRA_MEMORY_FORGET_TARGETS_MAX = 128;

const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());

export const PavraMemoryActor = Schema.Literals([
  "user",
  "dreaming",
  "forget",
  "rollback",
  "import",
]);
export type PavraMemoryActor = typeof PavraMemoryActor.Type;

export const PavraMemoryVersionSummary = Schema.Struct({
  versionId: uuid,
  revision: hex64,
  createdAt: IsoDateTime,
  actor: PavraMemoryActor,
  operator: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  restoredFromVersionId: Schema.optionalKey(uuid),
  summary: Schema.String.check(Schema.isMaxLength(240)),
  lineCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PAVRA_MEMORY_LINES })),
  charCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PAVRA_MEMORY_CHARS })),
});
export type PavraMemoryVersionSummary = typeof PavraMemoryVersionSummary.Type;

export const PavraMemoryVersionDetail = Schema.Struct({
  ...PavraMemoryVersionSummary.fields,
  content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
});
export type PavraMemoryVersionDetail = typeof PavraMemoryVersionDetail.Type;

export const PavraMemoryClaimKind = Schema.Literals([
  "fact",
  "event",
  "correction",
  "preference",
  "boundary",
]);
export type PavraMemoryClaimKind = typeof PavraMemoryClaimKind.Type;

export const PavraMemoryClaimSalience = Schema.Literals(["high", "medium", "low"]);
export type PavraMemoryClaimSalience = typeof PavraMemoryClaimSalience.Type;

export const PavraMemoryClaimConfidence = Schema.Literals([0.9, 0.7, 0.5]);
export type PavraMemoryClaimConfidence = typeof PavraMemoryClaimConfidence.Type;

export const PavraMemoryClaimSpeaker = Schema.Literals(["user", "observed"]);
export type PavraMemoryClaimSpeaker = typeof PavraMemoryClaimSpeaker.Type;

export const PavraMemoryClaimStatus = Schema.Literals([
  "active",
  "superseded",
  "expired",
  "forgotten",
]);
export type PavraMemoryClaimStatus = typeof PavraMemoryClaimStatus.Type;

export const PavraMemoryEvidenceSourceKind = Schema.Literals([
  "message",
  "note",
  "task",
  "memory",
  "summary",
]);
export type PavraMemoryEvidenceSourceKind = typeof PavraMemoryEvidenceSourceKind.Type;

export const PavraMemoryEvidenceHandle = Schema.Struct({
  sourceKind: PavraMemoryEvidenceSourceKind,
  threadId: Schema.optionalKey(ThreadId),
  messageId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  noteId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  taskId: Schema.optionalKey(hex64),
  observedAt: IsoDateTime,
});
export type PavraMemoryEvidenceHandle = typeof PavraMemoryEvidenceHandle.Type;

export const PavraMemoryClaim = Schema.Struct({
  claimId: uuid,
  kind: PavraMemoryClaimKind,
  salience: PavraMemoryClaimSalience,
  confidence: PavraMemoryClaimConfidence,
  speaker: PavraMemoryClaimSpeaker,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  quote: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(280))),
  memoryLine: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  evidenceHandles: Schema.Array(PavraMemoryEvidenceHandle).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16),
  ),
  sourcePath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  sourceLine: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  status: PavraMemoryClaimStatus,
  supersedesClaimId: Schema.optionalKey(uuid),
  validUntil: Schema.optionalKey(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PavraMemoryClaim = typeof PavraMemoryClaim.Type;

export const PavraMemoryConflictReason = Schema.Literals(["concurrent_edit", "contradiction"]);
export type PavraMemoryConflictReason = typeof PavraMemoryConflictReason.Type;

export const PavraMemoryConflict = Schema.Struct({
  conflictId: uuid,
  reason: PavraMemoryConflictReason,
  createdAt: IsoDateTime,
  baseRevision: hex64,
  currentText: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  candidateText: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  summary: Schema.String.check(Schema.isMaxLength(240)),
  observedAt: IsoDateTime,
  evidenceHandles: Schema.Array(PavraMemoryEvidenceHandle).check(Schema.isMaxLength(16)),
  claimKind: Schema.optionalKey(PavraMemoryClaimKind),
  speaker: Schema.optionalKey(PavraMemoryClaimSpeaker),
  sourceFingerprint: hex64,
  existingClaimId: Schema.optionalKey(uuid),
  /** Full candidate MEMORY.md content when the conflict is a concurrent MEMORY.md edit. */
  candidateMemoryContent: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  ),
});
export type PavraMemoryConflict = typeof PavraMemoryConflict.Type;

export const PavraDreamOutcome = Schema.Literals([
  "committed",
  "conflict_queued",
  "no_signal",
  "paused",
  "model_unavailable",
  "failed",
]);
export type PavraDreamOutcome = typeof PavraDreamOutcome.Type;

export const PavraDreamRunSummary = Schema.Struct({
  jobId: uuid,
  startedAt: IsoDateTime,
  finishedAt: IsoDateTime,
  outcome: PavraDreamOutcome,
  processedSignals: NonNegativeInt,
  claimsAdded: NonNegativeInt,
  claimsSuperseded: NonNegativeInt,
  conflictsQueued: NonNegativeInt,
  summary: Schema.String.check(Schema.isMaxLength(240)),
});
export type PavraDreamRunSummary = typeof PavraDreamRunSummary.Type;

export const PavraRetrievalEndpointPublic = Schema.Struct({
  enabled: Schema.Boolean,
  baseUrl: Schema.String.check(Schema.isMaxLength(512)),
  model: Schema.String.check(Schema.isMaxLength(160)),
  hasApiKey: Schema.Boolean,
});
export type PavraRetrievalEndpointPublic = typeof PavraRetrievalEndpointPublic.Type;

export const PavraRetrievalEndpointInput = Schema.Struct({
  enabled: Schema.Boolean,
  baseUrl: Schema.String.check(Schema.isMaxLength(512)),
  model: Schema.String.check(Schema.isMaxLength(160)),
  apiKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  clearApiKey: Schema.optionalKey(Schema.Boolean),
});
export type PavraRetrievalEndpointInput = typeof PavraRetrievalEndpointInput.Type;

export const PavraRetrievalHealthStatus = Schema.Literals([
  "lexical",
  "hybrid",
  "partial_degraded",
  "lexical_fallback",
]);
export type PavraRetrievalHealthStatus = typeof PavraRetrievalHealthStatus.Type;

export const PavraRetrievalIndexStats = Schema.Struct({
  indexedEntries: NonNegativeInt,
  totalEntries: NonNegativeInt,
  embeddingModel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  embeddingDim: Schema.optionalKey(NonNegativeInt),
  lastReindexedAt: Schema.optionalKey(IsoDateTime),
});
export type PavraRetrievalIndexStats = typeof PavraRetrievalIndexStats.Type;

export const PavraRetrievalConfigPublic = Schema.Struct({
  embedding: PavraRetrievalEndpointPublic,
  rerank: PavraRetrievalEndpointPublic,
  activeMode: Schema.Literals(["lexical", "hybrid"]),
  degradedToLexical: Schema.Boolean,
  healthStatus: Schema.optionalKey(PavraRetrievalHealthStatus),
  lastErrorCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  lastError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  indexStats: Schema.optionalKey(PavraRetrievalIndexStats),
});
export type PavraRetrievalConfigPublic = typeof PavraRetrievalConfigPublic.Type;

export const PavraRetrievalConfigInput = Schema.Struct({
  embedding: PavraRetrievalEndpointInput,
  rerank: PavraRetrievalEndpointInput,
});
export type PavraRetrievalConfigInput = typeof PavraRetrievalConfigInput.Type;

export const PavraRetrievalEndpointTestResult = Schema.Struct({
  ok: Schema.Boolean,
  latencyMs: NonNegativeInt,
  message: Schema.String.check(Schema.isMaxLength(240)),
  errorCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type PavraRetrievalEndpointTestResult = typeof PavraRetrievalEndpointTestResult.Type;

export const PavraRetrievalTestResult = Schema.Struct({
  embedding: Schema.optionalKey(PavraRetrievalEndpointTestResult),
  rerank: Schema.optionalKey(PavraRetrievalEndpointTestResult),
});
export type PavraRetrievalTestResult = typeof PavraRetrievalTestResult.Type;

export const PavraMemoryForgetLocationKind = Schema.Literals([
  "memory_line",
  "claim",
  "private_note",
  "home_note",
  "shared_summary",
  "pending_conflict",
]);
export type PavraMemoryForgetLocationKind = typeof PavraMemoryForgetLocationKind.Type;

export const PavraMemoryForgetTarget = Schema.Struct({
  targetId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  locationKind: PavraMemoryForgetLocationKind,
  label: Schema.String.check(Schema.isMaxLength(160)),
  excerpt: Schema.String.check(Schema.isMaxLength(400)),
  sourceHandle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  contentHash: hex64,
});
export type PavraMemoryForgetTarget = typeof PavraMemoryForgetTarget.Type;

export const PavraMemoryForgetPlan = Schema.Struct({
  planId: uuid,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  targets: Schema.Array(PavraMemoryForgetTarget).check(
    Schema.isMaxLength(PAVRA_MEMORY_FORGET_TARGETS_MAX),
  ),
  truncated: Schema.optionalKey(Schema.Boolean),
  totalMatched: Schema.optionalKey(NonNegativeInt),
});
export type PavraMemoryForgetPlan = typeof PavraMemoryForgetPlan.Type;

export const PAVRA_IDENTITY_FILE_MAX_CHARS = 16_000;
export const PavraIdentityFileName = Schema.Literals([
  "SOUL.md",
  "USER.md",
  "IDENTITY.md",
  "AGENTS.md",
  "PROACTIVE_PREFERENCES.md",
  "HEARTBEAT.md",
  "MEMORY.md",
]);
export type PavraIdentityFileName = typeof PavraIdentityFileName.Type;

export const PavraIdentityFileSummary = Schema.Struct({
  fileName: PavraIdentityFileName,
  exists: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
  lineCount: NonNegativeInt,
  charCount: NonNegativeInt,
});
export type PavraIdentityFileSummary = typeof PavraIdentityFileSummary.Type;

export const PavraIdentityFileDetail = Schema.Struct({
  fileName: PavraIdentityFileName,
  exists: Schema.Boolean,
  content: Schema.String.check(Schema.isMaxLength(PAVRA_IDENTITY_FILE_MAX_CHARS)),
  revision: hex64,
  updatedAt: Schema.NullOr(IsoDateTime),
  lineCount: NonNegativeInt,
  charCount: NonNegativeInt,
  versionId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  truncated: Schema.optionalKey(Schema.Boolean),
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type PavraIdentityFileDetail = typeof PavraIdentityFileDetail.Type;

export const PavraLibraryFileEntry = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  kind: Schema.Literals(["file", "directory"]),
  sizeBytes: NonNegativeInt,
  updatedAt: IsoDateTime,
  extension: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type PavraLibraryFileEntry = typeof PavraLibraryFileEntry.Type;

export const PavraChatSearchHit = Schema.Struct({
  threadId: ThreadId,
  threadTitle: Schema.String.check(Schema.isMaxLength(160)),
  isMain: Schema.Boolean,
  archived: Schema.Boolean,
  messageId: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  role: Schema.Literals(["user", "assistant"]),
  excerpt: Schema.String.check(Schema.isMaxLength(400)),
  updatedAt: IsoDateTime,
});
export type PavraChatSearchHit = typeof PavraChatSearchHit.Type;

export const PavraMemoryForgetReceipt = Schema.Struct({
  planId: uuid,
  executedAt: IsoDateTime,
  removedMemoryLines: NonNegativeInt,
  removedClaims: NonNegativeInt,
  removedPrivateNotes: NonNegativeInt,
  removedHomeNotes: NonNegativeInt,
  removedSharedSummaries: NonNegativeInt,
  removedConflicts: NonNegativeInt,
  exclusionsRecorded: NonNegativeInt,
  providerRetentionNotice: Schema.Boolean,
});
export type PavraMemoryForgetReceipt = typeof PavraMemoryForgetReceipt.Type;

export const PavraMemorySnapshot = Schema.Struct({
  bindingId: uuid,
  threadId: ThreadId,
  scope: Schema.Literals(["main", "side"]),
  paused: Schema.Boolean,
  revision: hex64,
  content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  contentTruncated: Schema.optionalKey(Schema.Boolean),
  contentReadOnly: Schema.optionalKey(Schema.Boolean),
  activeVersionId: Schema.NullOr(uuid),
  versions: Schema.Array(PavraMemoryVersionSummary).check(
    Schema.isMaxLength(PAVRA_MEMORY_VERSIONS_MAX),
  ),
  claims: Schema.Array(PavraMemoryClaim).check(Schema.isMaxLength(PAVRA_MEMORY_CLAIMS_MAX)),
  conflicts: Schema.Array(PavraMemoryConflict).check(
    Schema.isMaxLength(PAVRA_MEMORY_CONFLICTS_MAX),
  ),
  dreaming: Schema.Struct({
    running: Schema.Boolean,
    lastRunAt: Schema.NullOr(IsoDateTime),
    lastRunSummary: Schema.NullOr(PavraDreamRunSummary),
  }),
  retrieval: PavraRetrievalConfigPublic,
  exclusionCount: NonNegativeInt,
  expiredMetaCount: Schema.optionalKey(NonNegativeInt),
  searchInvalidationEpoch: Schema.optionalKey(NonNegativeInt),
  totalClaimsCount: Schema.optionalKey(NonNegativeInt),
  reflectiveCounts: Schema.optionalKey(
    Schema.Struct({
      dreams: NonNegativeInt,
      relationships: NonNegativeInt,
      playbooks: NonNegativeInt,
    }),
  ),
});
export type PavraMemorySnapshot = typeof PavraMemorySnapshot.Type;

export const PavraMemoryCommandInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("setPaused"),
    threadId: ThreadId,
    paused: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("saveMemory"),
    threadId: ThreadId,
    baseRevision: hex64,
    content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
    summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    action: Schema.Literal("readVersion"),
    threadId: ThreadId,
    versionId: uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("rollback"),
    threadId: ThreadId,
    versionId: uuid,
    baseRevision: hex64,
    expectedVersionRevision: Schema.optionalKey(hex64),
    summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    action: Schema.Literal("runDreaming"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("resolveConflict"),
    threadId: ThreadId,
    conflictId: uuid,
    decision: Schema.Literals(["keep_current", "accept_candidate", "dismiss"]),
  }),
  Schema.Struct({
    action: Schema.Literal("explainClaim"),
    threadId: ThreadId,
    claimId: uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("planForget"),
    threadId: ThreadId,
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
    claimId: Schema.optionalKey(uuid),
    sourceHandle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  }),
  Schema.Struct({
    action: Schema.Literal("executeForget"),
    threadId: ThreadId,
    planId: uuid,
    targetIds: Schema.Array(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(PAVRA_MEMORY_FORGET_TARGETS_MAX)),
  }),
  Schema.Struct({
    action: Schema.Literal("updateRetrievalConfig"),
    threadId: ThreadId,
    config: PavraRetrievalConfigInput,
  }),
  Schema.Struct({
    action: Schema.Literal("testRetrievalAdapter"),
    threadId: ThreadId,
    target: Schema.Literals(["embedding", "rerank", "both"]),
    overrideConfig: Schema.optionalKey(PavraRetrievalConfigInput),
  }),
  Schema.Struct({
    action: Schema.Literal("reindexMemory"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("listIdentityFiles"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("readIdentityFile"),
    threadId: ThreadId,
    fileName: PavraIdentityFileName,
  }),
  Schema.Struct({
    action: Schema.Literal("saveIdentityFile"),
    threadId: ThreadId,
    fileName: PavraIdentityFileName,
    baseRevision: hex64,
    content: Schema.String.check(Schema.isMaxLength(PAVRA_IDENTITY_FILE_MAX_CHARS)),
  }),
  Schema.Struct({
    action: Schema.Literal("listLibraryFiles"),
    threadId: ThreadId,
    subpath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  Schema.Struct({
    action: Schema.Literal("readLibraryFile"),
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    action: Schema.Literal("writeLibraryFile"),
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
    baseRevision: Schema.optionalKey(hex64),
    createOnly: Schema.optionalKey(Schema.Boolean),
    content: Schema.String.check(Schema.isMaxLength(64 * 1024)),
  }),
  Schema.Struct({
    action: Schema.Literal("mkdirLibrary"),
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    action: Schema.Literal("renameLibraryFile"),
    threadId: ThreadId,
    fromPath: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
    toPath: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    action: Schema.Literal("deleteLibraryFile"),
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    action: Schema.Literal("searchChats"),
    threadId: ThreadId,
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  }),
  Schema.Struct({
    action: Schema.Literal("exportSpaceHtml"),
    threadId: ThreadId,
    spaceId: uuid,
  }),
]);
export type PavraMemoryCommandInput = typeof PavraMemoryCommandInput.Type;

export const PavraMemoryCommandResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("state"),
    snapshot: PavraMemorySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("save"),
    snapshot: PavraMemorySnapshot,
    conflict: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("version"),
    version: PavraMemoryVersionDetail,
  }),
  Schema.Struct({
    kind: Schema.Literal("rollback"),
    snapshot: PavraMemorySnapshot,
    conflict: Schema.Boolean,
    restoredVersionId: Schema.NullOr(uuid),
  }),
  Schema.Struct({
    kind: Schema.Literal("dreaming"),
    status: Schema.Literals(["started", "already_running", "paused", "no_signal"]),
    snapshot: PavraMemorySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("claimDetail"),
    claim: Schema.NullOr(PavraMemoryClaim),
    relatedConflicts: Schema.Array(PavraMemoryConflict),
    predecessorChain: Schema.optionalKey(Schema.Array(PavraMemoryClaim)),
    supersededByClaimIds: Schema.optionalKey(Schema.Array(uuid)),
  }),
  Schema.Struct({
    kind: Schema.Literal("forgetPlan"),
    plan: PavraMemoryForgetPlan,
  }),
  Schema.Struct({
    kind: Schema.Literal("forgetReceipt"),
    receipt: PavraMemoryForgetReceipt,
    snapshot: PavraMemorySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("retrievalTest"),
    result: PavraRetrievalTestResult,
  }),
  Schema.Struct({
    kind: Schema.Literal("reindex"),
    stats: PavraRetrievalIndexStats,
    snapshot: PavraMemorySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("identityFiles"),
    files: Schema.Array(PavraIdentityFileSummary),
  }),
  Schema.Struct({
    kind: Schema.Literal("identityFile"),
    file: PavraIdentityFileDetail,
  }),
  Schema.Struct({
    kind: Schema.Literal("identityFileSaved"),
    file: PavraIdentityFileDetail,
    conflict: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryFiles"),
    dir: Schema.String.check(Schema.isMaxLength(320)),
    entries: Schema.Array(PavraLibraryFileEntry),
    total: NonNegativeInt,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryFileContent"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
    content: Schema.String.check(Schema.isMaxLength(64 * 1024)),
    revision: hex64,
    sizeBytes: NonNegativeInt,
    updatedAt: IsoDateTime,
    truncated: Schema.Boolean,
    readOnly: Schema.optionalKey(Schema.Boolean),
    binary: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryFileSaved"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
    revision: hex64,
    conflict: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryDirCreated"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryFileRenamed"),
    fromPath: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
    toPath: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    kind: Schema.Literal("libraryFileDeleted"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    kind: Schema.Literal("chatSearch"),
    query: Schema.String.check(Schema.isMaxLength(200)),
    hits: Schema.Array(PavraChatSearchHit),
    hasMore: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
  }),
  Schema.Struct({
    kind: Schema.Literal("spaceHtml"),
    spaceId: uuid,
    filename: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    html: Schema.String.check(Schema.isMaxLength(256 * 1024)),
  }),
]);
export type PavraMemoryCommandResult = typeof PavraMemoryCommandResult.Type;
