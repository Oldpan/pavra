// oxlint-disable effecttsgo/node-builtin-import -- Server-owned versioned memory store outside the agent home, using O_NOFOLLOW and atomic rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_MEMORY_CHARS, PAVRA_MEMORY_LINES } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_MEMORY_CLAIMS_MAX,
  PAVRA_MEMORY_CONFLICTS_MAX,
  PAVRA_MEMORY_VERSIONS_MAX,
  PavraDreamRunSummary,
  PavraMemoryActor,
  PavraMemoryClaim,
  type PavraMemoryClaimConfidence,
  type PavraMemoryClaimSalience,
  PavraMemoryConflict,
  PavraMemoryVersionDetail,
  PavraMemoryVersionSummary,
  type PavraRetrievalConfigPublic,
  type PavraRetrievalHealthStatus,
  type PavraRetrievalIndexStats,
} from "@t3tools/contracts/pavraMemory";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isAssistantFileError,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  canonicalEvidenceHandleKey,
  claimIdHandleHashes,
  collectLineExclusionProtectionHashes,
  extractDailyCoreCandidates,
  filterExcludedMemoryLines,
  fingerprintMemoryContentCandidates,
  fingerprintSourceHandle,
  formatCanonicalMemoryBullet,
  matchesExcludedContentHash,
  normalizeMemoryBulletKey,
  redactMemorySecrets,
  sha256Hex,
  splitLinesPreservingTerminators,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import {
  appendDailyMemoryEntry,
  dailyLogFileName,
  dreamReflectionFileName,
  formatDailyMemoryLine,
  rebuildAlignmentSynthesis,
  writeDreamReflectionFiles,
} from "./memoryStandingFiles.ts";
import { withBindingMemoryLock, withBindingRevocationWrite } from "./memoryWriteCoordinator.ts";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_CLAIMS_BYTES = 2 * 1024 * 1024;
const MAX_CLAIMS_OVERFLOW_BYTES = 16 * 1024 * 1024;
const MAX_CLAIM_LIFECYCLE_BYTES = 4 * 1024 * 1024;
const MAX_CLAIM_META_BYTES = 8 * 1024 * 1024;
const MAX_EXCLUSIONS_BYTES = 4 * 1024 * 1024;
const MAX_CONFLICT_PAYLOAD_BYTES = PAVRA_MEMORY_CHARS * 12 + 8192;
const MAX_PENDING_TX_BYTES = 16 * 1024 * 1024;
export const PAVRA_MEMORY_CLAIMS_TOTAL_MAX = 2_000;
export const PAVRA_MEMORY_CLAIMS_OVERFLOW_MAX =
  PAVRA_MEMORY_CLAIMS_TOTAL_MAX - PAVRA_MEMORY_CLAIMS_MAX;
const MAX_REJECTED_CANDIDATES = 128;
const MAX_EXCLUSIONS = 16_384;
const MAX_PAUSED_RANGES = 128;
const MAX_SIDE_CAPTURE_BYTES = 1024 * 1024;
const MAX_SIDE_CAPTURE_ENTRIES = 1024;
const INLINE_CONFLICT_PREVIEW_CHARS = 400;
const REDACTED_SNAPSHOT_SUMMARY = "Memory snapshot (redacted after forget)";
const CJK_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/u;

const RejectedCandidate = Schema.Struct({
  fingerprint: hex64,
  rejectedAt: IsoDateTime,
});

export const PausedRangeSchema = Schema.Struct({
  from: IsoDateTime,
  until: Schema.NullOr(IsoDateTime),
});
export type PausedRange = typeof PausedRangeSchema.Type;

const DreamingCursorState = Schema.Struct({
  cursorAt: Schema.NullOr(IsoDateTime),
  cursorSeq: NonNegativeInt,
  cursorLastId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(320)))),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunSummary: Schema.NullOr(PavraDreamRunSummary),
  dailyRunDate: Schema.NullOr(Schema.String.check(Schema.isMaxLength(16))),
  dailyRunCount: NonNegativeInt,
  rejectedCandidates: Schema.Array(RejectedCandidate).check(
    Schema.isMaxLength(MAX_REJECTED_CANDIDATES),
  ),
});

const StoredConflictSchema = Schema.Struct({
  ...PavraMemoryConflict.fields,
  payloadExternal: Schema.optionalKey(Schema.Literal(true)),
});
type StoredConflict = typeof StoredConflictSchema.Type;

const ExternalConflictPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  conflictId: uuid,
  currentText: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  candidateText: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  candidateMemoryContent: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  ),
});
type ExternalConflictPayload = typeof ExternalConflictPayloadSchema.Type;

export const MemoryManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  memoryPaused: Schema.Boolean,
  exclusionEpoch: Schema.optionalKey(NonNegativeInt),
  pausedRanges: Schema.optionalKey(
    Schema.Array(PausedRangeSchema).check(Schema.isMaxLength(MAX_PAUSED_RANGES)),
  ),
  activeVersionId: Schema.NullOr(uuid),
  currentRevision: hex64,
  versions: Schema.Array(PavraMemoryVersionSummary).check(
    Schema.isMaxLength(PAVRA_MEMORY_VERSIONS_MAX),
  ),
  dreaming: DreamingCursorState,
  pendingConflicts: Schema.Array(StoredConflictSchema).check(
    Schema.isMaxLength(PAVRA_MEMORY_CONFLICTS_MAX),
  ),
});
export type MemoryManifest = Omit<typeof MemoryManifestSchema.Type, "pendingConflicts"> & {
  readonly pendingConflicts: readonly PavraMemoryConflict[];
};

export const MemoryClaimsStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  claims: Schema.Array(PavraMemoryClaim).check(Schema.isMaxLength(PAVRA_MEMORY_CLAIMS_MAX)),
});
export type MemoryClaimsStore = typeof MemoryClaimsStoreSchema.Type;

export const MemoryClaimsOverflowStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  claims: Schema.Array(PavraMemoryClaim).check(
    Schema.isMaxLength(PAVRA_MEMORY_CLAIMS_OVERFLOW_MAX),
  ),
});
export type MemoryClaimsOverflowStore = typeof MemoryClaimsOverflowStoreSchema.Type;

export const ClaimLifecycleEntrySchema = Schema.Struct({
  claimId: uuid,
  firstSeen: IsoDateTime,
  reinforcedAt: IsoDateTime,
  reinforcementCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastRecalledAt: Schema.optionalKey(IsoDateTime),
});
export type ClaimLifecycleEntry = typeof ClaimLifecycleEntrySchema.Type;

export const ClaimLifecycleSidecarSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  entries: Schema.Array(ClaimLifecycleEntrySchema).check(
    Schema.isMaxLength(PAVRA_MEMORY_CLAIMS_TOTAL_MAX),
  ),
});
export type ClaimLifecycleSidecar = typeof ClaimLifecycleSidecarSchema.Type;

export const MemoryExclusionEntrySchema = Schema.Struct({
  id: uuid,
  scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceHandleHash: Schema.optionalKey(hex64),
  contentHash: Schema.optionalKey(hex64),
  normalizedV2: Schema.optionalKey(Schema.Literal(true)),
  createdAt: IsoDateTime,
});
export type MemoryExclusionEntry = typeof MemoryExclusionEntrySchema.Type;

export const MemoryExclusionsStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  exclusions: Schema.Array(MemoryExclusionEntrySchema).check(Schema.isMaxLength(MAX_EXCLUSIONS)),
});
export type MemoryExclusionsStore = typeof MemoryExclusionsStoreSchema.Type;

export const SideExclusionEpochSchema = Schema.Struct({
  threadId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  epoch: NonNegativeInt,
});

export const SideMemoryExclusionsStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  sideEpochs: Schema.optionalKey(
    Schema.Array(SideExclusionEpochSchema).check(Schema.isMaxLength(1024)),
  ),
  totalSideEpochBumps: Schema.optionalKey(NonNegativeInt),
  exclusions: Schema.Array(MemoryExclusionEntrySchema).check(Schema.isMaxLength(MAX_EXCLUSIONS)),
});
export type SideMemoryExclusionsStore = typeof SideMemoryExclusionsStoreSchema.Type;

export const SideCaptureWatermarkSchema = Schema.Struct({
  threadId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  lastCapturedMessageId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  lastCapturedAt: Schema.optionalKey(IsoDateTime),
  lastDreamedMessageId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  lastDreamedAt: Schema.optionalKey(IsoDateTime),
  lastDreamedSignalId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  lastBriefedMessageId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  lastBriefedAt: Schema.optionalKey(IsoDateTime),
});
export type SideCaptureWatermark = typeof SideCaptureWatermarkSchema.Type;

export const SideCaptureStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  chats: Schema.Array(SideCaptureWatermarkSchema).check(
    Schema.isMaxLength(MAX_SIDE_CAPTURE_ENTRIES),
  ),
});
export type SideCaptureStore = typeof SideCaptureStoreSchema.Type;

const StoredRetrievalEndpointSchema = Schema.Struct({
  enabled: Schema.Boolean,
  baseUrl: Schema.String.check(Schema.isMaxLength(512)),
  model: Schema.String.check(Schema.isMaxLength(160)),
  apiKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  apiKeyOrigin: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});

export const StoredRetrievalConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  configRevision: Schema.optionalKey(NonNegativeInt),
  configEpoch: Schema.optionalKey(uuid),
  embedding: StoredRetrievalEndpointSchema,
  rerank: StoredRetrievalEndpointSchema,
  degradedToLexical: Schema.Boolean,
  lastError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
});
export type StoredRetrievalConfig = typeof StoredRetrievalConfigSchema.Type;

export const StoredRetrievalHealthSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  configRevision: NonNegativeInt,
  configEpoch: Schema.optionalKey(uuid),
  configFingerprint: Schema.optionalKey(hex64),
  degradedToLexical: Schema.Boolean,
  embeddingStatus: Schema.Literals(["idle", "ok", "degraded"]),
  rerankStatus: Schema.Literals(["idle", "ok", "degraded"]),
  lastErrorCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  lastError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  updatedAt: IsoDateTime,
});
export type StoredRetrievalHealth = typeof StoredRetrievalHealthSchema.Type;

export function retrievalConfigFingerprint(config: StoredRetrievalConfig): string {
  return sha256Hex(
    JSON.stringify({
      bindingId: config.bindingId,
      configRevision: config.configRevision ?? 0,
      configEpoch: config.configEpoch ?? "",
      embedding: {
        enabled: config.embedding.enabled,
        baseUrl: config.embedding.baseUrl,
        model: config.embedding.model,
        apiKeyHash: config.embedding.apiKey ? sha256Hex(config.embedding.apiKey) : "",
        apiKeyOrigin: config.embedding.apiKeyOrigin ?? "",
      },
      rerank: {
        enabled: config.rerank.enabled,
        baseUrl: config.rerank.baseUrl,
        model: config.rerank.model,
        apiKeyHash: config.rerank.apiKey ? sha256Hex(config.rerank.apiKey) : "",
        apiKeyOrigin: config.rerank.apiKeyOrigin ?? "",
      },
    }),
  );
}

const PendingDailyEntrySchema = Schema.Struct({
  observedAt: IsoDateTime,
  speaker: Schema.Literals(["user", "observed"]),
  kind: Schema.String.check(Schema.isMaxLength(40)),
  text: Schema.String.check(Schema.isMaxLength(500)),
  quote: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  handleKey: Schema.String.check(Schema.isMaxLength(512)),
  claimId: Schema.optionalKey(uuid),
  entryId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type PendingDailyEntry = typeof PendingDailyEntrySchema.Type;

const MAX_CLAIM_META_ENTRIES = 16_384;

const ClaimMetaEntrySchema = Schema.Struct({
  claimId: uuid,
  memoryLine: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  validUntil: Schema.optionalKey(IsoDateTime),
  textHash: Schema.optionalKey(hex64),
  bulletTextHash: Schema.optionalKey(hex64),
  expired: Schema.optionalKey(Schema.Boolean),
});
export type ClaimMetaEntry = typeof ClaimMetaEntrySchema.Type;

const ClaimMetaSidecarSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  entries: Schema.Array(ClaimMetaEntrySchema).check(Schema.isMaxLength(MAX_CLAIM_META_ENTRIES)),
});

const PendingRollbackPartSchema = Schema.Struct({
  state: Schema.Literals(["file", "missing"]),
  backupPart: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/))),
});

const PendingRollbackFileSchema = Schema.Struct({
  relPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  state: Schema.Literals(["file", "missing"]),
  backupPart: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/))),
});

const PendingRollbackMetaSchema = Schema.Struct({
  resolvedConflictId: Schema.optionalKey(uuid),
  dreamingLastRunAt: Schema.optionalKey(IsoDateTime),
  memory: Schema.optionalKey(PendingRollbackPartSchema),
  claims: Schema.optionalKey(PendingRollbackPartSchema),
  claimsOverflow: Schema.optionalKey(PendingRollbackPartSchema),
  claimLifecycle: Schema.optionalKey(PendingRollbackPartSchema),
  claimMeta: Schema.optionalKey(PendingRollbackPartSchema),
  derivedFiles: Schema.optionalKey(
    Schema.Array(PendingRollbackFileSchema).check(Schema.isMaxLength(128)),
  ),
});

const PendingDreamingTxSchema = Schema.Struct({
  version: Schema.Literals([1, 2]),
  txId: uuid,
  bindingId: uuid,
  expectedBaseRevision: hex64,
  policy: Schema.optionalKey(Schema.Literals(["roll_forward", "rollback_unless_committed"])),
  manifestHash: Schema.optionalKey(hex64),
  expectedBaseManifestHash: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  expectedBaseClaimsHash: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  nowIso: Schema.optionalKey(IsoDateTime),
  memoryContent: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS))),
  versionId: Schema.optionalKey(uuid),
  preTxVersionIds: Schema.optionalKey(
    Schema.Array(uuid).check(Schema.isMaxLength(PAVRA_MEMORY_VERSIONS_MAX + 4)),
  ),
  claimsStore: Schema.optionalKey(MemoryClaimsStoreSchema),
  claimsOverflowStore: Schema.optionalKey(MemoryClaimsOverflowStoreSchema),
  claimLifecycleUpdates: Schema.optionalKey(
    Schema.Array(ClaimLifecycleEntrySchema).check(Schema.isMaxLength(512)),
  ),
  rolledOffClaimMeta: Schema.optionalKey(
    Schema.Array(ClaimMetaEntrySchema).check(Schema.isMaxLength(256)),
  ),
  purgeClaimMetaIds: Schema.optionalKey(Schema.Array(uuid).check(Schema.isMaxLength(256))),
  dailyEntries: Schema.optionalKey(
    Schema.Array(PendingDailyEntrySchema).check(Schema.isMaxLength(64)),
  ),
  reflectionLines: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(600))).check(Schema.isMaxLength(64)),
  ),
  synthesisLines: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(600))).check(Schema.isMaxLength(32)),
  ),
  synthesisContent: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  externalConflictPayloads: Schema.optionalKey(
    Schema.Array(ExternalConflictPayloadSchema).check(
      Schema.isMaxLength(PAVRA_MEMORY_CONFLICTS_MAX),
    ),
  ),
  rollback: Schema.optionalKey(PendingRollbackMetaSchema),
  conflictClaimRollback: Schema.optionalKey(
    Schema.Struct({
      resolvedConflictId: Schema.optionalKey(uuid),
      addedClaimId: uuid,
      supersededClaimId: Schema.optionalKey(uuid),
      rolledOffClaims: Schema.optionalKey(
        Schema.Array(PavraMemoryClaim).check(Schema.isMaxLength(4)),
      ),
    }),
  ),
  manifest: MemoryManifestSchema,
});
type PendingDreamingTx = typeof PendingDreamingTxSchema.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(MemoryManifestSchema));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(MemoryManifestSchema));
const decodeConflictPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(ExternalConflictPayloadSchema),
);
const encodeConflictPayload = Schema.encodeSync(
  Schema.fromJsonString(ExternalConflictPayloadSchema),
);
const decodePendingTx = Schema.decodeUnknownSync(Schema.fromJsonString(PendingDreamingTxSchema));
const encodePendingTx = Schema.encodeSync(Schema.fromJsonString(PendingDreamingTxSchema));
const decodeVersion = Schema.decodeUnknownSync(Schema.fromJsonString(PavraMemoryVersionDetail));
const encodeVersion = Schema.encodeSync(Schema.fromJsonString(PavraMemoryVersionDetail));

const decodeClaimMeta = Schema.decodeUnknownSync(Schema.fromJsonString(ClaimMetaSidecarSchema));
const encodeClaimMeta = Schema.encodeSync(Schema.fromJsonString(ClaimMetaSidecarSchema));
const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(MemoryClaimsStoreSchema));
const encodeClaims = Schema.encodeSync(Schema.fromJsonString(MemoryClaimsStoreSchema));
const decodeClaimsOverflow = Schema.decodeUnknownSync(
  Schema.fromJsonString(MemoryClaimsOverflowStoreSchema),
  { errors: "first", onExcessProperty: "error" },
);
const encodeClaimsOverflow = Schema.encodeSync(
  Schema.fromJsonString(MemoryClaimsOverflowStoreSchema),
);
const decodeClaimLifecycle = Schema.decodeUnknownSync(
  Schema.fromJsonString(ClaimLifecycleSidecarSchema),
  { errors: "first", onExcessProperty: "error" },
);
const encodeClaimLifecycle = Schema.encodeSync(Schema.fromJsonString(ClaimLifecycleSidecarSchema));
const decodeExclusions = Schema.decodeUnknownSync(
  Schema.fromJsonString(MemoryExclusionsStoreSchema),
);
const encodeExclusions = Schema.encodeSync(Schema.fromJsonString(MemoryExclusionsStoreSchema));
const decodeSideExclusions = Schema.decodeUnknownSync(
  Schema.fromJsonString(SideMemoryExclusionsStoreSchema),
);
const encodeSideExclusions = Schema.encodeSync(
  Schema.fromJsonString(SideMemoryExclusionsStoreSchema),
);
const decodeSideCapture = Schema.decodeUnknownSync(Schema.fromJsonString(SideCaptureStoreSchema));
const encodeSideCapture = Schema.encodeSync(Schema.fromJsonString(SideCaptureStoreSchema));
const decodeRetrieval = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredRetrievalConfigSchema),
);
const encodeRetrieval = Schema.encodeSync(Schema.fromJsonString(StoredRetrievalConfigSchema));
const decodeRetrievalHealth = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredRetrievalHealthSchema),
);
const encodeRetrievalHealth = Schema.encodeSync(Schema.fromJsonString(StoredRetrievalHealthSchema));

const EMPTY_REVISION = sha256Hex("");

export function memoryStatePaths(stateDir: string, bindingId: string) {
  if (!isUuid(bindingId)) {
    throw new AssistantFileError({ message: "Invalid assistant binding identifier." });
  }
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const memoryStateRoot = NodePath.join(pavraRoot, "memory-state");
  const dir = NodePath.join(memoryStateRoot, bindingId);
  const versionsDir = NodePath.join(dir, "versions");
  const conflictsDir = NodePath.join(dir, "conflicts");
  return {
    pavraRoot,
    memoryStateRoot,
    dir,
    versionsDir,
    conflictsDir,
    manifestFile: NodePath.join(dir, "manifest.json"),
    pendingTxFile: NodePath.join(dir, "pending-tx.json"),
    pendingTxV2File: NodePath.join(dir, "pending-tx-v2.json"),
    rollbackFile: (txId: string, part: string) => {
      if (!isUuid(txId) || !/^[a-z0-9-]+$/u.test(part)) {
        throw new AssistantFileError({ message: "Invalid rollback artifact identifier." });
      }
      return NodePath.join(dir, `rollback-${txId}.${part}.bak`);
    },
    rollbackAbortFile: (txId: string) => {
      if (!isUuid(txId)) {
        throw new AssistantFileError({ message: "Invalid rollback abort identifier." });
      }
      return NodePath.join(dir, `rollback-${txId}.abort`);
    },
    stagedFile: (txId: string, part: string) => {
      if (!isUuid(txId) || !/^[a-z0-9-]+$/u.test(part)) {
        throw new AssistantFileError({ message: "Invalid staged artifact identifier." });
      }
      return NodePath.join(dir, `staged-${txId}.${part}.stage`);
    },
    claimsFile: NodePath.join(dir, "claims.json"),
    claimsOverflowFile: NodePath.join(dir, "claims-overflow.json"),
    claimLifecycleFile: NodePath.join(dir, "claim-lifecycle.json"),
    claimMetaFile: NodePath.join(dir, "claim-meta.json"),
    exclusionsFile: NodePath.join(dir, "exclusions.json"),
    exclusionsOverflowFile: NodePath.join(dir, "exclusions-overflow.json"),
    sideExclusionsFile: NodePath.join(dir, "side-exclusions.json"),
    sideCaptureFile: NodePath.join(dir, "side-capture.json"),
    retrievalConfigFile: NodePath.join(dir, "retrieval-config.json"),
    retrievalHealthFile: NodePath.join(dir, "retrieval-health.json"),
    versionFile: (versionId: string) => {
      if (!isUuid(versionId)) {
        throw new AssistantFileError({ message: "Invalid memory version identifier." });
      }
      return NodePath.join(versionsDir, `${versionId}.json`);
    },
    conflictFile: (conflictId: string) => {
      if (!isUuid(conflictId)) {
        throw new AssistantFileError({ message: "Invalid memory conflict identifier." });
      }
      return NodePath.join(conflictsDir, `${conflictId}.json`);
    },
  };
}

function defaultManifest(bindingId: string, revision = EMPTY_REVISION): MemoryManifest {
  return {
    version: 1,
    bindingId,
    memoryPaused: false,
    exclusionEpoch: 0,
    pausedRanges: [],
    activeVersionId: null,
    currentRevision: revision,
    versions: [],
    dreaming: {
      cursorAt: null,
      cursorSeq: 0,
      cursorLastId: null,
      lastRunAt: null,
      lastRunSummary: null,
      dailyRunDate: null,
      dailyRunCount: 0,
      rejectedCandidates: [],
    },
    pendingConflicts: [],
  };
}

function defaultRetrievalConfig(bindingId: string): StoredRetrievalConfig {
  return {
    version: 1,
    bindingId,
    configRevision: 0,
    embedding: { enabled: false, baseUrl: "", model: "" },
    rerank: { enabled: false, baseUrl: "", model: "" },
    degradedToLexical: false,
  };
}

export function confidenceForSalience(
  salience: PavraMemoryClaimSalience,
): PavraMemoryClaimConfidence {
  if (salience === "high") return 0.9;
  if (salience === "medium") return 0.7;
  return 0.5;
}

/**
 * Returns true iff a claim is currently active and NOT past its `validUntil` expiry timestamp.
 * (Muse 05-vm-memory-db §1.4: expired events must never be recalled as active facts.)
 */
export function isClaimEffective(claim: PavraMemoryClaim, nowMs: number): boolean {
  if (claim.status !== "active") return false;
  if (!claim.validUntil) return true;
  const expiryMs = Date.parse(claim.validUntil);
  if (!Number.isFinite(expiryMs)) return true;
  return expiryMs > nowMs;
}

/**
 * Computes deterministic effective claim salience incorporating base salience, claim durability
 * kind (boundaries & corrections decay slower), user speaker boost, repeat-mention reinforcement,
 * and gentle exponential time decay from `reinforcedAt ?? updatedAt`.
 */
export function computeEffectiveClaimSalience(
  claim: PavraMemoryClaim,
  lifecycle: ClaimLifecycleEntry | undefined,
  nowMs: number,
): number {
  if (claim.status === "forgotten") return -2;
  if (!isClaimEffective(claim, nowMs)) {
    return claim.status === "superseded" ? 0 : -1;
  }
  const baseSalience = claim.salience === "high" ? 1.0 : claim.salience === "medium" ? 0.65 : 0.35;
  const kindBoost =
    claim.kind === "boundary" || claim.kind === "correction"
      ? 0.12
      : claim.kind === "preference"
        ? 0.06
        : 0;
  const baseHalfLifeDays =
    claim.kind === "boundary" || claim.kind === "correction"
      ? 180
      : claim.kind === "preference"
        ? 120
        : claim.kind === "fact"
          ? 90
          : 45;
  const speakerBonus = claim.speaker === "user" ? 0.08 : 0;
  const count = Math.max(1, lifecycle?.reinforcementCount ?? 1);
  const reinforcementBonus = Math.min(0.6, Math.log2(count) * 0.22);
  const halfLifeDays =
    baseHalfLifeDays *
    (claim.salience === "high" ? 1.5 : 1.0) *
    (1 + 0.35 * Math.min(4, count - 1));
  const refMs = Date.parse(lifecycle?.reinforcedAt ?? claim.updatedAt);
  const ageDays = Number.isFinite(refMs) ? Math.max(0, (nowMs - refMs) / (24 * 60 * 60_000)) : 0;
  const decayFactor = 0.25 + 0.75 * Math.pow(0.5, ageDays / halfLifeDays);
  const score = (baseSalience + kindBoost + speakerBonus + reinforcementBonus) * decayFactor;
  return Number(score.toFixed(6));
}

/**
 * Ranks deduplicated claims so effective active claims (by decayed salience + reinforcement +
 * recency, tie-breaking by input order) occupy primary `claims.json` (<= 200) first, overflow
 * claims occupy `claims-overflow.json` (slots 201..2,000), and expired/superseded claims never
 * evict high-salience active claims prematurely.
 */
export function rankClaimsForStorage(
  claims: readonly PavraMemoryClaim[],
  lifecycleById: ReadonlyMap<string, ClaimLifecycleEntry>,
  nowMs: number,
): {
  readonly allRanked: readonly PavraMemoryClaim[];
  readonly primary: readonly PavraMemoryClaim[];
  readonly overflow: readonly PavraMemoryClaim[];
  readonly evicted: readonly PavraMemoryClaim[];
} {
  const seen = new Set<string>();
  const deduped: Array<{
    readonly claim: PavraMemoryClaim;
    readonly index: number;
    readonly active: boolean;
    readonly score: number;
    readonly refMs: number;
  }> = [];
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i]!;
    if (seen.has(claim.claimId)) continue;
    seen.add(claim.claimId);
    const lifecycle = lifecycleById.get(claim.claimId);
    const active = isClaimEffective(claim, nowMs);
    const score = computeEffectiveClaimSalience(claim, lifecycle, nowMs);
    const parsedRef = Date.parse(lifecycle?.reinforcedAt ?? claim.updatedAt);
    deduped.push({
      claim,
      index: i,
      active,
      score,
      refMs: Number.isFinite(parsedRef) ? parsedRef : 0,
    });
  }
  deduped.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.active && Math.abs(b.score - a.score) > 1e-6) {
      return b.score - a.score;
    }
    if (b.refMs !== a.refMs) return b.refMs - a.refMs;
    return a.index - b.index;
  });
  const allRanked = deduped.map((entry) => entry.claim);
  const primary = allRanked.slice(0, PAVRA_MEMORY_CLAIMS_MAX);
  const overflow = allRanked.slice(PAVRA_MEMORY_CLAIMS_MAX, PAVRA_MEMORY_CLAIMS_TOTAL_MAX);
  const evicted = allRanked.slice(PAVRA_MEMORY_CLAIMS_TOTAL_MAX);
  return { allRanked, primary, overflow, evicted };
}

export function toPublicRetrievalConfig(
  stored: StoredRetrievalConfig,
  health?: StoredRetrievalHealth | null,
  indexStats?: PavraRetrievalIndexStats | null,
): PavraRetrievalConfigPublic {
  const embeddingEnabled = stored.embedding.enabled && Boolean(stored.embedding.baseUrl.trim());
  const rerankEnabled = stored.rerank.enabled && Boolean(stored.rerank.baseUrl.trim());
  const hybridConfigured = embeddingEnabled || rerankEnabled;
  const currentRev = stored.configRevision ?? 0;
  const matchingHealth =
    health &&
    health.configRevision === currentRev &&
    (stored.configEpoch === undefined || health.configEpoch === stored.configEpoch) &&
    (health.configFingerprint === undefined ||
      health.configFingerprint === retrievalConfigFingerprint(stored))
      ? health
      : null;

  const degradedToLexical = matchingHealth
    ? matchingHealth.degradedToLexical
    : stored.degradedToLexical;
  const lastError = matchingHealth ? matchingHealth.lastError : stored.lastError;
  const lastErrorCode = matchingHealth?.lastErrorCode;

  let healthStatus: PavraRetrievalHealthStatus;
  let activeMode: "lexical" | "hybrid";
  if (!hybridConfigured) {
    healthStatus = "lexical";
    activeMode = "lexical";
  } else if (!degradedToLexical) {
    healthStatus = "hybrid";
    activeMode = "hybrid";
  } else if (matchingHealth) {
    const embOk = embeddingEnabled && matchingHealth.embeddingStatus === "ok";
    const rerankOk = rerankEnabled && matchingHealth.rerankStatus === "ok";
    if (embOk || rerankOk) {
      healthStatus = "partial_degraded";
      activeMode = "hybrid";
    } else {
      healthStatus = "lexical_fallback";
      activeMode = "lexical";
    }
  } else {
    healthStatus = "lexical_fallback";
    activeMode = "lexical";
  }

  return {
    embedding: {
      enabled: stored.embedding.enabled,
      baseUrl: stored.embedding.baseUrl,
      model: stored.embedding.model,
      hasApiKey: Boolean(stored.embedding.apiKey?.trim()),
    },
    rerank: {
      enabled: stored.rerank.enabled,
      baseUrl: stored.rerank.baseUrl,
      model: stored.rerank.model,
      hasApiKey: Boolean(stored.rerank.apiKey?.trim()),
    },
    activeMode,
    degradedToLexical,
    healthStatus,
    ...(lastErrorCode ? { lastErrorCode } : {}),
    ...(lastError ? { lastError } : {}),
    ...(indexStats ? { indexStats } : {}),
  };
}

export function countMemoryLines(content: string): number {
  if (!content.trim()) return 0;
  return content.trimEnd().split(/\r\n?|\n/u).length;
}

function validateMemoryLimits(content: string): string {
  const lines = countMemoryLines(content);
  if (content.length > PAVRA_MEMORY_CHARS || lines > PAVRA_MEMORY_LINES) {
    throw new AssistantFileError({
      message:
        "Memory exceeds the limit of 200 lines or 16,000 characters. Move details into notes/.",
    });
  }
  return content;
}

export function buildExclusionLookup(
  store: MemoryExclusionsStore,
  scopeThreadId?: string,
): ExclusionLookup {
  const contentHashes = new Set<string>();
  const legacyContentHashes = new Set<string>();
  const sourceHandleHashes = new Set<string>();
  const bindingScope = `binding:${store.bindingId}`;
  const threadScope = scopeThreadId ? `thread:${scopeThreadId}` : null;
  for (const entry of store.exclusions) {
    // Enforce scope isolation: binding-wide exclusions apply everywhere; side-chat-scoped
    // exclusions (`thread:<sideId>`) apply ONLY inside that specific side chat and NEVER alter
    // main memory visibility or unrelated side chats!
    if (entry.scopeKey !== bindingScope && (!threadScope || entry.scopeKey !== threadScope)) {
      continue;
    }
    if (entry.contentHash) {
      contentHashes.add(entry.contentHash);
      if (entry.normalizedV2 !== true) {
        legacyContentHashes.add(entry.contentHash);
      }
    }
    if (entry.sourceHandleHash) sourceHandleHashes.add(entry.sourceHandleHash);
  }
  return { contentHashes, legacyContentHashes, sourceHandleHashes };
}

export interface ExpiredClaimIndex {
  readonly expiredNorms: ReadonlySet<string>;
  readonly expiredClaimIds: ReadonlySet<string>;
  readonly isEmpty: boolean;
}

const LEGACY_NUMBERED_CONTENT_PREFIXES: readonly string[] = Array.from(
  { length: 201 },
  (_, n) => `pavra-memory-content:${n}) `,
);

const MAX_SUMMARY_MATCH_CACHE = 16_384;
const globalSummaryMatchCache = new Map<string, boolean>();
const SUMMARY_YIELD_HASH_BUDGET = 40_000;

export function buildExpiredClaimIndex(
  claims: readonly PavraMemoryClaim[],
  nowMs: number,
  extraMetaEntries?: readonly ClaimMetaEntry[],
  options?: { readonly includeNorms?: boolean },
): ExpiredClaimIndex {
  const includeNorms = options?.includeNorms !== false;
  const expiredNorms = new Set<string>();
  const expiredClaimIds = new Set<string>();
  const addExpiredHashes = (text: string) => {
    for (const hash of fingerprintMemoryContentCandidates(text)) {
      if (hash) expiredNorms.add(hash);
    }
  };
  for (const claim of claims) {
    const expiresAt = claim.validUntil ? Date.parse(claim.validUntil) : Number.NaN;
    const isExpired =
      claim.status === "expired" || (Number.isFinite(expiresAt) && expiresAt <= nowMs);
    if (!isExpired) continue;
    expiredClaimIds.add(claim.claimId.toLowerCase());
    if (includeNorms) {
      addExpiredHashes(claim.text);
      if (claim.memoryLine) addExpiredHashes(claim.memoryLine);
      if (claim.quote) addExpiredHashes(`${claim.text} (${claim.quote})`);
    }
  }
  for (const meta of extraMetaEntries ?? []) {
    const expiresAt = meta.validUntil ? Date.parse(meta.validUntil) : Number.NaN;
    const isExpired = meta.expired === true || (Number.isFinite(expiresAt) && expiresAt <= nowMs);
    if (!isExpired) continue;
    expiredClaimIds.add(meta.claimId.toLowerCase());
    if (includeNorms) {
      if (meta.textHash) expiredNorms.add(meta.textHash);
      if (meta.bulletTextHash) expiredNorms.add(meta.bulletTextHash);
      if (meta.memoryLine) addExpiredHashes(meta.memoryLine);
    }
  }
  return {
    expiredNorms,
    expiredClaimIds,
    isEmpty: expiredNorms.size === 0 && expiredClaimIds.size === 0,
  };
}

export function buildExpiredClaimFingerprint(
  claims: readonly PavraMemoryClaim[],
  nowMs: number,
  extraMetaEntries?: readonly ClaimMetaEntry[],
): string {
  const idx = buildExpiredClaimIndex(claims, nowMs, extraMetaEntries, { includeNorms: false });
  if (idx.expiredClaimIds.size === 0) return "empty";
  return sha256Hex(Array.from(idx.expiredClaimIds).sort().join(","));
}

export function filterExpiredClaimLinesWithIndex(
  content: string,
  index: ExpiredClaimIndex,
  options?: { readonly explicitClaimIdOnly?: boolean },
): { readonly content: string; readonly removedCount: number } {
  const explicitOnly = options?.explicitClaimIdOnly === true;
  if (index.isEmpty || !content.trim()) {
    return { content, removedCount: 0 };
  }
  if (
    explicitOnly &&
    (index.expiredClaimIds.size === 0 || !/claim:[0-9a-f-]{36}/iu.test(content))
  ) {
    return { content, removedCount: 0 };
  }
  const tokens = splitLinesPreservingTerminators(content);
  const kept: Array<{ readonly text: string; readonly eol: string }> = [];
  let removedCount = 0;
  for (const tok of tokens) {
    const line = tok.text;
    const trimmed = line.trim();
    if (!trimmed) {
      kept.push(tok);
      continue;
    }
    let matchedClaimId = false;
    if (index.expiredClaimIds.size > 0 && /claim:[0-9a-f-]{36}/iu.test(trimmed)) {
      for (const match of trimmed.matchAll(/claim:([0-9a-f-]{36})/giu)) {
        if (index.expiredClaimIds.has(match[1]!.toLowerCase())) {
          matchedClaimId = true;
          break;
        }
      }
    }
    if (matchedClaimId) {
      removedCount += 1;
      continue;
    }
    if (explicitOnly || index.expiredNorms.size === 0) {
      kept.push(tok);
      continue;
    }
    const withoutComment = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
    const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
    const reflectionBody = strippedBullet
      .replace(
        /^\((?:fact|event|correction|preference|boundary)\/(?:user|observed)(?:\/(?:active|superseded|expired|forgotten))?\)\s+/u,
        "",
      )
      .trim();
    const isTimestampedDaily = /^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u.test(strippedBullet);
    const dailyBody = isTimestampedDaily
      ? strippedBullet.replace(/^\[\d{2}:\d{2}:\d{2}\]\s+\([^)]+\)\s+/u, "").trim()
      : strippedBullet;
    const dailyCores =
      isTimestampedDaily && dailyBody.endsWith('"') ? extractDailyCoreCandidates(dailyBody) : [];
    const candidates = [
      trimmed,
      withoutComment,
      strippedBullet,
      reflectionBody,
      dailyBody,
      ...dailyCores,
    ];
    if (
      candidates.some(
        (cand) =>
          cand.length > 0 &&
          fingerprintMemoryContentCandidates(cand).some((h) => index.expiredNorms.has(h)),
      )
    ) {
      removedCount += 1;
      continue;
    }
    kept.push(tok);
  }
  if (removedCount === 0) {
    return { content, removedCount: 0 };
  }
  return { content: kept.map((tok) => tok.text + tok.eol).join(""), removedCount };
}

export function filterExpiredClaimLines(
  content: string,
  claims: readonly PavraMemoryClaim[],
  nowMs: number,
  extraMetaEntries?: readonly ClaimMetaEntry[],
): { readonly content: string; readonly removedCount: number } {
  const index = buildExpiredClaimIndex(claims, nowMs, extraMetaEntries);
  return filterExpiredClaimLinesWithIndex(content, index);
}

export function isClaimExcluded(claim: PavraMemoryClaim, lookup: ExclusionLookup): boolean {
  if (matchesExcludedContentHash(claim.text, lookup.contentHashes, lookup.legacyContentHashes)) {
    return true;
  }
  if (
    claim.memoryLine &&
    matchesExcludedContentHash(claim.memoryLine, lookup.contentHashes, lookup.legacyContentHashes)
  ) {
    return true;
  }
  if (
    claim.quote &&
    (matchesExcludedContentHash(claim.quote, lookup.contentHashes, lookup.legacyContentHashes) ||
      filterExcludedMemoryLines(claim.quote, lookup).removedCount > 0)
  ) {
    return true;
  }
  if (
    lookup.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${claim.claimId}`)) ||
    lookup.sourceHandleHashes.has(
      fingerprintSourceHandle(`claim:${claim.claimId.toLowerCase()}`),
    ) ||
    lookup.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${claim.claimId.toUpperCase()}`))
  ) {
    return true;
  }
  for (const handle of claim.evidenceHandles) {
    if (
      lookup.sourceHandleHashes.has(fingerprintSourceHandle(canonicalEvidenceHandleKey(handle)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks claim exclusions against both the caller's lookup AND any side-chat origin scope
 * referenced in `claim.evidenceHandles`, so a claim sourced from a side chat is immediately
 * suppressed everywhere when forgotten in either Main Chat or its originating side chat.
 */
export function buildClaimExclusionFilter(
  store: MemoryExclusionsStore,
  callerThreadId?: string,
): (claim: PavraMemoryClaim) => boolean {
  const callerLookup = buildExclusionLookup(store, callerThreadId);
  const byOrigin = new Map<string, ExclusionLookup>();
  if (callerThreadId) byOrigin.set(callerThreadId, callerLookup);
  const lookupForOrigin = (originThreadId: string): ExclusionLookup => {
    let cached = byOrigin.get(originThreadId);
    if (!cached) {
      cached = buildExclusionLookup(store, originThreadId);
      byOrigin.set(originThreadId, cached);
    }
    return cached;
  };
  return (claim: PavraMemoryClaim): boolean => {
    if (isClaimExcluded(claim, callerLookup)) return true;
    for (const handle of claim.evidenceHandles) {
      if (!handle.threadId || handle.threadId === callerThreadId) continue;
      if (isClaimExcluded(claim, lookupForOrigin(handle.threadId))) return true;
    }
    return false;
  };
}

/**
 * Merges two `ExclusionLookup` structures without mutating either input.
 */
export function mergeExclusionLookups(a: ExclusionLookup, b: ExclusionLookup): ExclusionLookup {
  if (a === b) return a;
  if (
    b.contentHashes.size === 0 &&
    (b.legacyContentHashes?.size ?? 0) === 0 &&
    b.sourceHandleHashes.size === 0
  ) {
    return a;
  }
  if (
    a.contentHashes.size === 0 &&
    (a.legacyContentHashes?.size ?? 0) === 0 &&
    a.sourceHandleHashes.size === 0
  ) {
    return b;
  }
  return {
    contentHashes: new Set([...a.contentHashes, ...b.contentHashes]),
    legacyContentHashes: new Set([
      ...(a.legacyContentHashes ?? []),
      ...(b.legacyContentHashes ?? []),
    ]),
    sourceHandleHashes: new Set([...a.sourceHandleHashes, ...b.sourceHandleHashes]),
  };
}

/**
 * Checks a conflict's side-originated fields (`evidenceHandles`, contradiction `candidateText`, or
 * newly added lines in `concurrent_edit`) against `originLookup` without checking pre-existing
 * Main `currentText` against side-only `thread:<sideId>` tombstones.
 */
function isConflictOriginExcluded(
  conflict: PavraMemoryConflict,
  originLookup: ExclusionLookup,
  originThreadId: string,
): boolean {
  for (const handle of conflict.evidenceHandles) {
    if (handle.threadId !== originThreadId) continue;
    if (
      originLookup.sourceHandleHashes.has(
        fingerprintSourceHandle(canonicalEvidenceHandleKey(handle)),
      )
    ) {
      return true;
    }
    if (
      handle.sourceKind === "message" &&
      handle.messageId &&
      originLookup.sourceHandleHashes.has(
        fingerprintSourceHandle(`chat:${originThreadId}:${handle.messageId}`),
      )
    ) {
      return true;
    }
  }
  if (
    conflict.existingClaimId &&
    claimIdHandleHashes(conflict.existingClaimId).some((h) =>
      originLookup.sourceHandleHashes.has(h),
    )
  ) {
    return true;
  }
  if (conflict.reason === "concurrent_edit") {
    const currentKeys = new Set(
      conflict.currentText
        .split(/\r\n?|\n/u)
        .map((line) => normalizeMemoryBulletKey(line))
        .filter(Boolean),
    );
    const candidateSource = conflict.candidateMemoryContent ?? conflict.candidateText;
    const addedLines = candidateSource.split(/\r\n?|\n/u).filter((line) => {
      const key = normalizeMemoryBulletKey(line);
      return key.length > 0 && !currentKeys.has(key);
    });
    if (addedLines.length > 0) {
      const addedText = addedLines.join("\n");
      if (filterExcludedMemoryLines(addedText, originLookup).removedCount > 0) {
        return true;
      }
    }
    return false;
  }
  if (
    conflict.candidateText.trim() &&
    (matchesExcludedContentHash(
      conflict.candidateText,
      originLookup.contentHashes,
      originLookup.legacyContentHashes,
    ) ||
      filterExcludedMemoryLines(conflict.candidateText, originLookup).removedCount > 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Checks conflict exclusions against both the caller's lookup AND every side-chat origin scope
 * referenced in `conflict.evidenceHandles`, so a conflict sourced from a side chat cannot be
 * accepted or exposed after Forget in either Main Chat or its originating side chat.
 */
export function buildConflictExclusionFilter(
  store: MemoryExclusionsStore,
  callerThreadId?: string,
): (conflict: PavraMemoryConflict) => boolean {
  const callerLookup = buildExclusionLookup(store, callerThreadId);
  const byOrigin = new Map<string, ExclusionLookup>();
  if (callerThreadId) byOrigin.set(callerThreadId, callerLookup);
  const lookupForOrigin = (originThreadId: string): ExclusionLookup => {
    let cached = byOrigin.get(originThreadId);
    if (!cached) {
      cached = buildExclusionLookup(store, originThreadId);
      byOrigin.set(originThreadId, cached);
    }
    return cached;
  };
  return (conflict: PavraMemoryConflict): boolean => {
    if (isConflictExcluded(conflict, callerLookup)) return true;
    const checkedOrigins = new Set<string>();
    for (const handle of conflict.evidenceHandles) {
      if (!handle.threadId || handle.threadId === callerThreadId) continue;
      if (checkedOrigins.has(handle.threadId)) continue;
      checkedOrigins.add(handle.threadId);
      if (isConflictOriginExcluded(conflict, lookupForOrigin(handle.threadId), handle.threadId)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Computes content hashes and `claim:<id>` handle hashes for lines backed exclusively by
 * origin-excluded claims (checked via `buildClaimExclusionFilter` when no other effective,
 * non-excluded claim backs the same normalized line).
 */
export function buildOriginExcludedClaimLookup(input: {
  readonly claims: readonly PavraMemoryClaim[];
  readonly exclusionsStore: MemoryExclusionsStore;
  readonly callerThreadId?: string;
  readonly nowMs: number;
}): ExclusionLookup {
  const claimExcluded = buildClaimExclusionFilter(input.exclusionsStore, input.callerThreadId);
  const backedEffectiveKeys = new Set<string>();
  const excludedClaims: PavraMemoryClaim[] = [];
  for (const claim of input.claims) {
    if (claimExcluded(claim)) {
      excludedClaims.push(claim);
    } else if (isClaimEffective(claim, input.nowMs)) {
      const k1 = normalizeMemoryBulletKey(claim.text);
      if (k1) backedEffectiveKeys.add(k1);
      if (claim.memoryLine) {
        const k2 = normalizeMemoryBulletKey(claim.memoryLine);
        if (k2) backedEffectiveKeys.add(k2);
      }
    }
  }
  const contentHashes = new Set<string>();
  const sourceHandleHashes = new Set<string>();
  if (excludedClaims.length === 0) {
    return { contentHashes, sourceHandleHashes };
  }
  for (const claim of excludedClaims) {
    for (const h of claimIdHandleHashes(claim.claimId)) {
      sourceHandleHashes.add(h);
    }
    for (const cand of [claim.memoryLine, formatCanonicalMemoryBullet(claim.text), claim.text]) {
      if (!cand) continue;
      const key = normalizeMemoryBulletKey(cand);
      if (!key || backedEffectiveKeys.has(key)) continue;
      for (const hash of fingerprintMemoryContentCandidates(cand)) {
        contentHashes.add(hash);
      }
    }
  }
  return { contentHashes, sourceHandleHashes };
}

function extractOriginThreadIdFromHandleKey(handleKey: string): string | null {
  const match = /^(?:message|note|chat):([^:]+):/u.exec(handleKey.trim());
  return match?.[1] ? match[1] : null;
}

export function isConflictExcluded(
  conflict: PavraMemoryConflict,
  lookup: ExclusionLookup,
): boolean {
  if (
    conflict.candidateText.trim() &&
    (matchesExcludedContentHash(
      conflict.candidateText,
      lookup.contentHashes,
      lookup.legacyContentHashes,
    ) ||
      filterExcludedMemoryLines(conflict.candidateText, lookup).removedCount > 0)
  ) {
    return true;
  }
  if (
    conflict.currentText.trim() &&
    (matchesExcludedContentHash(
      conflict.currentText,
      lookup.contentHashes,
      lookup.legacyContentHashes,
    ) ||
      filterExcludedMemoryLines(conflict.currentText, lookup).removedCount > 0)
  ) {
    return true;
  }
  if (
    conflict.candidateMemoryContent?.trim() &&
    (matchesExcludedContentHash(
      conflict.candidateMemoryContent,
      lookup.contentHashes,
      lookup.legacyContentHashes,
    ) ||
      filterExcludedMemoryLines(conflict.candidateMemoryContent, lookup).removedCount > 0)
  ) {
    return true;
  }
  if (
    conflict.summary.trim() &&
    (matchesExcludedContentHash(
      conflict.summary,
      lookup.contentHashes,
      lookup.legacyContentHashes,
    ) ||
      filterExcludedMemoryLines(conflict.summary, lookup).removedCount > 0)
  ) {
    return true;
  }
  if (
    conflict.existingClaimId &&
    lookup.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${conflict.existingClaimId}`))
  ) {
    return true;
  }
  for (const handle of conflict.evidenceHandles) {
    if (
      lookup.sourceHandleHashes.has(fingerprintSourceHandle(canonicalEvidenceHandleKey(handle)))
    ) {
      return true;
    }
  }
  return false;
}

export function isTimestampInPausedRange(
  timestampMs: number,
  pausedRanges: readonly PausedRange[] | undefined,
): boolean {
  if (!Number.isFinite(timestampMs) || !pausedRanges || pausedRanges.length === 0) return false;
  for (const range of pausedRanges) {
    const startMs = Date.parse(range.from);
    if (!Number.isFinite(startMs)) continue;
    const endMs = range.until ? Date.parse(range.until) : Number.POSITIVE_INFINITY;
    if (timestampMs >= startMs && timestampMs <= endMs) return true;
  }
  return false;
}

export function applyPauseTransition(
  manifest: MemoryManifest,
  paused: boolean,
  nowIso: string,
): MemoryManifest {
  const ranges = [...(manifest.pausedRanges ?? [])];
  if (paused) {
    const last = ranges[ranges.length - 1];
    if (!last || last.until !== null) {
      ranges.push({ from: nowIso, until: null });
    }
  } else {
    for (let i = ranges.length - 1; i >= 0; i -= 1) {
      if (ranges[i]!.until === null) {
        ranges[i] = { ...ranges[i]!, until: nowIso };
      }
    }
  }
  return {
    ...manifest,
    memoryPaused: paused,
    pausedRanges: ranges.slice(-MAX_PAUSED_RANGES),
  };
}

/**
 * Validates every parent directory component under stateDir/pavra/... for link/mode safety
 * before reading, enumerating, cleaning temp files, or writing.
 */
async function ensureMemoryDirectoryChain(
  stateDir: string,
  bindingId: string,
  create: boolean,
  subdirs: readonly ("versions" | "conflicts")[] = [],
) {
  const paths = memoryStatePaths(stateDir, bindingId);
  const dirs: string[] = [paths.pavraRoot, paths.memoryStateRoot, paths.dir];
  for (const sub of subdirs) {
    dirs.push(sub === "versions" ? paths.versionsDir : paths.conflictsDir);
  }
  for (const dir of dirs) {
    await ensureLocalDirectory(dir, create, { privateMode: true });
  }
  return paths;
}

/**
 * Fast fail-closed check used by turnContext, journalSchedule, memoryRetrieval, and Dreaming.
 * Missing state (ENOENT) returns false; ANY corruption, decode failure, symlink, or mode error
 * fails CLOSED (returns true) so memory is suppressed rather than leaked.
 */
export async function readMemoryPaused(stateDir: string, bindingId: string): Promise<boolean> {
  if (!isUuid(bindingId)) return true;
  try {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
    const raw = await readPrivateFile(paths.manifestFile, {
      maxBytes: MAX_MANIFEST_BYTES,
      privateMode: true,
    });
    const manifest = decodeManifest(raw);
    if (manifest.bindingId !== bindingId) return true;
    return manifest.memoryPaused;
  } catch (cause) {
    if (isMissingFileError(cause)) return false;
    return true;
  }
}

/**
 * Returns persisted paused intervals for a binding. Missing manifest returns empty array;
 * corrupted manifest fails closed by returning an open range from epoch 0 so paused-window
 * guards never accidentally capture protected conversations.
 */
export async function readPausedRanges(
  stateDir: string,
  bindingId: string,
): Promise<readonly PausedRange[]> {
  if (!isUuid(bindingId)) return [{ from: "1970-01-01T00:00:00.000Z", until: null }];
  try {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
    const raw = await readPrivateFile(paths.manifestFile, {
      maxBytes: MAX_MANIFEST_BYTES,
      privateMode: true,
    });
    const manifest = decodeManifest(raw);
    if (manifest.bindingId !== bindingId) {
      return [{ from: "1970-01-01T00:00:00.000Z", until: null }];
    }
    return manifest.pausedRanges ?? [];
  } catch (cause) {
    if (isMissingFileError(cause)) return [];
    return [{ from: "1970-01-01T00:00:00.000Z", until: null }];
  }
}

export async function readExclusionEpoch(stateDir: string, bindingId: string): Promise<number> {
  if (!isUuid(bindingId)) return -1;
  try {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
    const raw = await readPrivateFile(paths.manifestFile, {
      maxBytes: MAX_MANIFEST_BYTES,
      privateMode: true,
    });
    const manifest = decodeManifest(raw);
    if (manifest.bindingId !== bindingId) return -1;
    return manifest.exclusionEpoch ?? 0;
  } catch (cause) {
    if (isMissingFileError(cause)) return 0;
    return -1;
  }
}

/**
 * Reads per-side-chat exclusion epochs from `side-exclusions.json` without touching
 * `manifest.exclusionEpoch`, so side Forget never cancels unrelated main Dreaming runs.
 */
export async function readSideExclusionEpochsMap(
  stateDir: string,
  bindingId: string,
): Promise<ReadonlyMap<string, number> | null> {
  if (!isUuid(bindingId)) return null;
  try {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
    const raw = await readPrivateFile(paths.sideExclusionsFile, {
      maxBytes: MAX_EXCLUSIONS_BYTES,
      privateMode: true,
    });
    const parsed = decodeSideExclusions(raw);
    if (parsed.bindingId !== bindingId) return null;
    return new Map((parsed.sideEpochs ?? []).map((entry) => [entry.threadId, entry.epoch]));
  } catch (cause) {
    if (isMissingFileError(cause)) return new Map();
    return null;
  }
}
export async function readSideSearchInvalidationEpoch(
  stateDir: string,
  bindingId: string,
): Promise<number> {
  if (!isUuid(bindingId)) return 0;
  try {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
    const raw = await readPrivateFile(paths.sideExclusionsFile, {
      maxBytes: MAX_EXCLUSIONS_BYTES,
      privateMode: true,
    });
    const parsed = decodeSideExclusions(raw);
    if (parsed.bindingId !== bindingId) return 0;
    const sum = (parsed.sideEpochs ?? []).reduce((acc, entry) => acc + entry.epoch, 0);
    return Math.max(parsed.totalSideEpochBumps ?? 0, sum);
  } catch (cause) {
    if (isMissingFileError(cause)) return 0;
    return 0;
  }
}

async function cleanupTmpInDir(dir: string): Promise<void> {
  try {
    await ensureLocalDirectory(dir, false, { privateMode: true });
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".tmp")) {
        await NodeFSP.rm(NodePath.join(dir, entry.name), { force: true });
      }
    }
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
  }
}

function compactConflictForManifest(conflict: PavraMemoryConflict): {
  readonly summary: StoredConflict;
  readonly external: ExternalConflictPayload | null;
} {
  const needsExternal =
    conflict.currentText.length > INLINE_CONFLICT_PREVIEW_CHARS ||
    conflict.candidateText.length > INLINE_CONFLICT_PREVIEW_CHARS ||
    conflict.candidateMemoryContent !== undefined;
  if (!needsExternal) {
    const { candidateMemoryContent: _unused, ...rest } = conflict;
    return { summary: rest, external: null };
  }
  const { candidateMemoryContent, ...rest } = conflict;
  return {
    summary: {
      ...rest,
      currentText: conflict.currentText.slice(0, INLINE_CONFLICT_PREVIEW_CHARS),
      candidateText: conflict.candidateText.slice(0, INLINE_CONFLICT_PREVIEW_CHARS),
      payloadExternal: true as const,
    },
    external: {
      version: 1,
      conflictId: conflict.conflictId,
      currentText: conflict.currentText,
      candidateText: conflict.candidateText,
      ...(candidateMemoryContent !== undefined ? { candidateMemoryContent } : {}),
    },
  };
}

export function memoryVersionStore(stateDir: string) {
  const home = assistantHome(stateDir, "personal");

  async function readDiskMemory(binding: Binding) {
    const { content, revision } = await home.readMemory(binding);
    return { content, revision };
  }

  async function hydrateConflicts(
    bindingId: string,
    storedConflicts: readonly StoredConflict[],
  ): Promise<readonly PavraMemoryConflict[]> {
    const paths = memoryStatePaths(stateDir, bindingId);
    const hasExternal = storedConflicts.some((c) => c.payloadExternal === true);
    if (hasExternal) {
      try {
        await ensureMemoryDirectoryChain(stateDir, bindingId, false, ["conflicts"]);
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    }
    const hydrated: PavraMemoryConflict[] = [];
    for (const item of storedConflicts) {
      const { payloadExternal, ...base } = item;
      if (!payloadExternal) {
        hydrated.push(base);
        continue;
      }
      try {
        const raw = await readPrivateFile(paths.conflictFile(item.conflictId), {
          maxBytes: MAX_CONFLICT_PAYLOAD_BYTES,
          privateMode: true,
        });
        const payload = decodeConflictPayload(raw);
        if (payload.conflictId !== item.conflictId) {
          throw new AssistantFileError({ message: "Memory conflict payload mismatch." });
        }
        hydrated.push({
          ...base,
          currentText: payload.currentText,
          candidateText: payload.candidateText,
          ...(payload.candidateMemoryContent !== undefined
            ? { candidateMemoryContent: payload.candidateMemoryContent }
            : {}),
        });
      } catch (cause) {
        if (isMissingFileError(cause)) {
          hydrated.push(base);
        } else {
          throw cause;
        }
      }
    }
    return hydrated;
  }

  async function pruneOldConflicts(bindingId: string, keptIds: ReadonlySet<string>): Promise<void> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false, ["conflicts"]);
      const entries = await NodeFSP.readdir(paths.conflictsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const id = entry.name.slice(0, -".json".length);
        if (!keptIds.has(id)) {
          await NodeFSP.rm(NodePath.join(paths.conflictsDir, entry.name), { force: true });
        }
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }
  }

  async function prepareCompactManifest(manifest: MemoryManifest): Promise<{
    readonly compact: typeof MemoryManifestSchema.Type;
    readonly encoded: string;
    readonly externalPayloads: readonly ExternalConflictPayload[];
    readonly keptConflictIds: ReadonlySet<string>;
  }> {
    const compactConflicts: StoredConflict[] = [];
    const externalPayloads: ExternalConflictPayload[] = [];
    const keptConflictIds = new Set<string>();
    for (const conflict of manifest.pendingConflicts.slice(0, PAVRA_MEMORY_CONFLICTS_MAX)) {
      const { summary, external } = compactConflictForManifest(conflict);
      compactConflicts.push(summary);
      if (external) {
        externalPayloads.push(external);
        keptConflictIds.add(conflict.conflictId);
      }
    }
    const compact: typeof MemoryManifestSchema.Type = {
      ...manifest,
      pendingConflicts: compactConflicts,
    };
    const encoded = encodeManifest(compact) + "\n";
    if (Buffer.byteLength(encoded, "utf8") > MAX_MANIFEST_BYTES) {
      throw new AssistantFileError({
        message: "Memory manifest exceeds its maximum safe size.",
      });
    }
    return { compact, encoded, externalPayloads, keptConflictIds };
  }

  async function readManifestRawWithHash(bindingId: string): Promise<{
    readonly manifest: MemoryManifest;
    readonly rawHash: string;
    readonly externalConflictIds: ReadonlySet<string>;
  } | null> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.manifestFile, {
        maxBytes: MAX_MANIFEST_BYTES,
        privateMode: true,
      });
      const parsed = decodeManifest(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Memory manifest belongs to another binding." });
      }
      const externalConflictIds = new Set(
        parsed.pendingConflicts.filter((c) => c.payloadExternal === true).map((c) => c.conflictId),
      );
      const pendingConflicts = await hydrateConflicts(bindingId, parsed.pendingConflicts);
      return {
        manifest: { ...parsed, pendingConflicts },
        rawHash: sha256Hex(raw),
        externalConflictIds,
      };
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      throw cause;
    }
  }

  async function readManifestRaw(bindingId: string): Promise<MemoryManifest | null> {
    const entry = await readManifestRawWithHash(bindingId);
    return entry ? entry.manifest : null;
  }

  async function readManifestOrDefault(bindingId: string): Promise<MemoryManifest> {
    return (await readManifestRaw(bindingId)) ?? defaultManifest(bindingId, EMPTY_REVISION);
  }

  async function hasPendingTx(bindingId: string): Promise<boolean> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      for (const txFile of [paths.pendingTxV2File, paths.pendingTxFile]) {
        try {
          await NodeFSP.lstat(txFile);
          return true;
        } catch (cause) {
          if (!isMissingFileError(cause)) return true;
        }
      }
      return false;
    } catch (cause) {
      if (isMissingFileError(cause)) return false;
      return true;
    }
  }

  async function classifyManifestCommit(
    manifestPath: string,
    expectedEncoded: string,
  ): Promise<"committed" | "not_committed" | "uncertain"> {
    try {
      const liveRaw = await readPrivateFile(manifestPath, {
        maxBytes: MAX_MANIFEST_BYTES,
        privateMode: true,
      });
      return liveRaw === expectedEncoded ? "committed" : "not_committed";
    } catch (cause) {
      if (isMissingFileError(cause)) return "not_committed";
      return "uncertain";
    }
  }

  async function syncParentDirUnlocked(targetPath: string): Promise<void> {
    if (process.getuid === undefined) return;
    const dir = await NodeFSP.open(
      NodePath.dirname(targetPath),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
    );
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  async function publishStagedFileUnlocked(
    stagedPath: string,
    targetPath: string,
    fallbackContent: string,
  ): Promise<void> {
    try {
      await NodeFSP.rename(stagedPath, targetPath);
    } catch (cause) {
      const code =
        typeof cause === "object" && cause !== null && "code" in cause
          ? String((cause as { code?: unknown }).code)
          : "";
      if (code === "EXDEV") {
        await replacePrivateFile(targetPath, fallbackContent, { syncDir: true });
        await NodeFSP.rm(stagedPath, { force: true }).catch(() => {});
        return;
      }
      throw cause;
    }
    await syncParentDirUnlocked(targetPath);
  }

  async function cleanupRollbackFilesUnlocked(
    paths: ReturnType<typeof memoryStatePaths>,
    txId?: string,
  ): Promise<void> {
    try {
      const entries = await NodeFSP.readdir(paths.dir, { withFileTypes: true });
      const rollbackPrefix = txId ? `rollback-${txId}.` : "rollback-";
      const stagedPrefix = txId ? `staged-${txId}.` : "staged-";
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const isRollback =
          entry.name.startsWith(rollbackPrefix) &&
          (entry.name.endsWith(".bak") || entry.name.endsWith(".abort"));
        const isStaged = entry.name.startsWith(stagedPrefix) && entry.name.endsWith(".stage");
        if (!isRollback && !isStaged) continue;
        await NodeFSP.rm(NodePath.join(paths.dir, entry.name), { force: true });
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }
  }

  async function ensureHomeRelParentDirs(homeDir: string, relPath: string): Promise<string> {
    const parts = relPath.split("/").filter(Boolean);
    if (
      parts.length < 2 ||
      (parts[0] !== "memory" && parts[0] !== "dreams") ||
      parts.some((seg) => seg === "." || seg === ".." || seg.includes("\\"))
    ) {
      throw new AssistantFileError({ message: "Invalid rollback derived file path." });
    }
    let current = homeDir;
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = NodePath.join(current, parts[i]!);
      await ensureLocalDirectory(current, true);
    }
    return NodePath.join(current, parts[parts.length - 1]!);
  }

  async function restoreFromBackupUnlocked(
    paths: ReturnType<typeof memoryStatePaths>,
    txId: string,
    targetPath: string,
    spec: { readonly state: "file" | "missing"; readonly backupPart?: string },
    maxBytes: number,
  ): Promise<void> {
    if (spec.state === "missing") {
      await NodeFSP.rm(targetPath, { force: true });
      return;
    }
    if (!spec.backupPart) {
      throw new AssistantFileError({ message: "Missing rollback backup artifact reference." });
    }
    const raw = await readPrivateFile(paths.rollbackFile(txId, spec.backupPart), {
      maxBytes,
      privateMode: true,
    });
    await replacePrivateFile(targetPath, raw, { syncDir: true });
  }

  async function writeManifestUnlocked(manifest: MemoryManifest): Promise<void> {
    return withBindingRevocationWrite(stateDir, manifest.bindingId, async () => {
      const { encoded, externalPayloads, keptConflictIds } = await prepareCompactManifest(manifest);
      const subdirs: ("versions" | "conflicts")[] =
        externalPayloads.length > 0 ? ["versions", "conflicts"] : ["versions"];
      const paths = await ensureMemoryDirectoryChain(stateDir, manifest.bindingId, true, subdirs);
      for (const payload of externalPayloads) {
        const payloadRaw = encodeConflictPayload(payload) + "\n";
        if (Buffer.byteLength(payloadRaw, "utf8") > MAX_CONFLICT_PAYLOAD_BYTES) {
          throw new AssistantFileError({ message: "Memory conflict payload exceeds size limit." });
        }
        await replacePrivateFile(paths.conflictFile(payload.conflictId), payloadRaw, {
          syncDir: true,
        });
      }
      await replacePrivateFile(paths.manifestFile, encoded, { syncDir: true });
      await pruneOldConflicts(manifest.bindingId, keptConflictIds).catch(() => {});
    });
  }

  async function writeManifest(manifest: MemoryManifest): Promise<void> {
    return withBindingMemoryLock(stateDir, manifest.bindingId, () =>
      writeManifestUnlocked(manifest),
    );
  }

  async function readVersionRaw(
    bindingId: string,
    versionId: string,
  ): Promise<PavraMemoryVersionDetail | null> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false, ["versions"]);
      const raw = await readPrivateFile(paths.versionFile(versionId), {
        maxBytes: PAVRA_MEMORY_CHARS * 4 + 4096,
        privateMode: true,
      });
      return decodeVersion(raw);
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      throw cause;
    }
  }

  function exclusionLookupDigest(exclusions: ExclusionLookup): string {
    const h = NodeCrypto.createHash("sha256");
    h.update(`c:${exclusions.contentHashes.size}:`);
    for (const v of exclusions.contentHashes) {
      h.update(v);
    }
    const leg = exclusions.legacyContentHashes;
    h.update(`:l:${leg?.size ?? 0}:`);
    if (leg) {
      for (const v of leg) {
        h.update(v);
      }
    }
    return h.digest("hex");
  }

  async function summaryMatchesExclusionHashesAsync(
    raw: string,
    exclusions: ExclusionLookup,
  ): Promise<boolean> {
    const hasContentExcl =
      exclusions.contentHashes.size > 0 || (exclusions.legacyContentHashes?.size ?? 0) > 0;
    if (!hasContentExcl) return false;
    const cacheKey = `${exclusionLookupDigest(exclusions)}\0${raw}`;
    const cached = globalSummaryMatchCache.get(cacheKey);
    if (cached !== undefined) {
      globalSummaryMatchCache.delete(cacheKey);
      globalSummaryMatchCache.set(cacheKey, cached);
      return cached;
    }
    const baseText = redactMemorySecrets(raw).text;
    const linkUnwrapped = baseText.replace(/\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])/gu, "$1");
    const outerEmphStripped = linkUnwrapped
      .replace(/(?:\*\*|__|~~|\*|`)/gu, "")
      .replace(/(?:^|(?<=[\s(["'“‘]))_|_(?=$|[\s)\]"'”’.,;:!?])/gu, "");
    const plainText = linkUnwrapped.replace(/(?:\*\*|__|~~|\*|_|`)/gu, "");
    const variants = Array.from(new Set([baseText, linkUnwrapped, outerEmphStripped, plainText]));
    const legSet = exclusions.legacyContentHashes;
    const hasLegacy = legSet !== undefined && legSet.size > 0;
    let hashOpsSinceYield = 0;
    const maybeYield = async () => {
      if (hashOpsSinceYield >= SUMMARY_YIELD_HASH_BUDGET) {
        hashOpsSinceYield = 0;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    };
    const matchesFastCjkDirect = (legacyNorm: string): boolean => {
      hashOpsSinceYield += 1;
      if (exclusions.contentHashes.has(sha256Hex("pavra-memory-content:" + legacyNorm))) {
        return true;
      }
      if (!hasLegacy) return false;
      hashOpsSinceYield += 2;
      return (
        legSet.has(sha256Hex("pavra-memory-content:• " + legacyNorm)) ||
        legSet.has(sha256Hex(legacyNorm))
      );
    };
    const matchesLegacyNumbered = (legacyNorm: string): boolean => {
      if (!hasLegacy) return false;
      for (let n = 0; n <= 200; n += 1) {
        hashOpsSinceYield += 1;
        if (legSet.has(sha256Hex(LEGACY_NUMBERED_CONTENT_PREFIXES[n]! + legacyNorm))) {
          return true;
        }
      }
      return false;
    };
    const matchesFullHash = (candidate: string): boolean => {
      if (!candidate) return false;
      if (CJK_RE.test(candidate) ? candidate.length < 2 : candidate.length < 3) return false;
      return (
        matchesExcludedContentHash(
          candidate,
          exclusions.contentHashes,
          exclusions.legacyContentHashes,
        ) ||
        (hasLegacy && legSet.has(sha256Hex(candidate.toLowerCase())))
      );
    };
    const wrapperTrimRe =
      /^[\s"'`“”‘’「」『』【】《》()[\],;:，；：*_~…/\\·]+|[\s"'`“”‘’「」『』【】《》()[\],;:，；：*_~…/\\·]+$/gu;
    const edgeTrimRe =
      /^[\s"'`“”‘’「」『』【】《》()[\].,;:!?，。；：！？、*_~…/\\·]+|[\s"'`“”‘’「」『』【】《》()[\].,;:!?，。；：！？、*_~…/\\·]+$/gu;

    const computeMatch = async (): Promise<boolean> => {
      const seenWordSpans = new Set<string>();
      for (const text of variants) {
        if (
          matchesExcludedContentHash(text, exclusions.contentHashes, exclusions.legacyContentHashes)
        ) {
          return true;
        }
        const segments = new Set<string>();
        const colonIdx = text.search(/[:：]/u);
        if (colonIdx >= 0 && colonIdx + 1 < text.length) {
          const afterColon = text.slice(colonIdx + 1).trim();
          if (afterColon) segments.add(afterColon);
        }
        for (const part of text.split(/[:：;；|—–―…/\n]+|\s+-\s+/u)) {
          const trimmed = part.trim();
          if (trimmed) segments.add(trimmed);
        }
        for (const seg of segments) {
          if (
            matchesExcludedContentHash(
              seg,
              exclusions.contentHashes,
              exclusions.legacyContentHashes,
            )
          ) {
            return true;
          }
        }
        const tokenLists = [
          text.trim().split(/\s+/u).filter(Boolean),
          text
            .trim()
            .split(/[\s—–―…/\\|;:：；()[\]{}“”"「」『』【】《》·]+/u)
            .filter(Boolean),
          text
            .trim()
            .split(/[\s—–―…/\\|;:：；,，、()[\]{}“”‘’"'「」『』【】《》·]+/u)
            .filter(Boolean),
        ];
        for (const words of tokenLists) {
          if (words.length < 1 || words.length > 80) continue;
          for (let start = 0; start < words.length; start += 1) {
            for (let end = start + 1; end <= words.length; end += 1) {
              const rawSpan = words.slice(start, end).join(" ").trim();
              if (!seenWordSpans.has(rawSpan)) {
                seenWordSpans.add(rawSpan);
                hashOpsSinceYield += hasLegacy ? 205 : 4;
                if (matchesFullHash(rawSpan)) return true;
              }
              const wrapped = rawSpan.replace(wrapperTrimRe, "").trim();
              if (wrapped !== rawSpan && !seenWordSpans.has(wrapped)) {
                seenWordSpans.add(wrapped);
                hashOpsSinceYield += hasLegacy ? 205 : 4;
                if (matchesFullHash(wrapped)) return true;
              }
              const trimmed = wrapped.replace(edgeTrimRe, "").trim();
              if (trimmed !== wrapped && !seenWordSpans.has(trimmed)) {
                seenWordSpans.add(trimmed);
                hashOpsSinceYield += hasLegacy ? 205 : 4;
                if (matchesFullHash(trimmed)) return true;
              }
              await maybeYield();
            }
          }
        }
      }
      // Scan NFKC-normalized CJK character spans completely (including single Han characters for
      // legacy exclusions and unlimited lengths) while yielding periodically via setImmediate.
      const cjkVariants = plainText !== baseText ? [baseText, plainText] : [baseText];
      const uniqueCjkSubs: string[] = [];
      const seenCjk = new Set<string>();
      for (const text of cjkVariants) {
        if (!CJK_RE.test(text) || text.length > 240) continue;
        const trimmedCjk = text.trim().normalize("NFKC").toLowerCase();
        const len = trimmedCjk.length;
        for (let start = 0; start < len; start += 1) {
          if (/\s/u.test(trimmedCjk[start]!)) continue;
          const minEnd = /\p{Script=Han}/u.test(trimmedCjk[start]!) ? start + 1 : start + 2;
          for (let end = minEnd; end <= len; end += 1) {
            if (/\s/u.test(trimmedCjk[end - 1]!)) continue;
            const rawSub = trimmedCjk.slice(start, end);
            const legacyNorm = /\s/u.test(rawSub) ? rawSub.replace(/\s+/gu, " ").trim() : rawSub;
            if (legacyNorm.length === 0 || seenCjk.has(legacyNorm)) continue;
            if (legacyNorm.length === 1 && !/\p{Script=Han}/u.test(legacyNorm)) continue;
            seenCjk.add(legacyNorm);
            if (matchesFastCjkDirect(legacyNorm)) return true;
            if (hasLegacy) uniqueCjkSubs.push(legacyNorm);
          }
          await maybeYield();
        }
      }
      if (hasLegacy) {
        for (const legacyNorm of uniqueCjkSubs) {
          if (matchesLegacyNumbered(legacyNorm)) return true;
          await maybeYield();
        }
      }
      return false;
    };

    const matched = await computeMatch();
    if (globalSummaryMatchCache.size >= MAX_SUMMARY_MATCH_CACHE) {
      const oldest = globalSummaryMatchCache.keys().next().value;
      if (oldest !== undefined) globalSummaryMatchCache.delete(oldest);
    }
    globalSummaryMatchCache.set(cacheKey, matched);
    return matched;
  }

  /**
   * Reads a historical memory version and ALWAYS strips lines matching active Forget tombstones
   * so forgotten plaintext can never be surfaced again through version preview or rollback.
   */
  async function readVersion(
    bindingId: string,
    versionId: string,
  ): Promise<PavraMemoryVersionDetail | null> {
    const manifest = await readManifestRaw(bindingId);
    const manifestEntry = manifest?.versions.find((v) => v.versionId === versionId);
    if (!manifestEntry) {
      return null;
    }
    const detail = await readVersionRaw(bindingId, versionId);
    if (!detail) return null;
    const exclusionsStore = await readExclusions(bindingId);
    const exclusionLookup = buildExclusionLookup(exclusionsStore);
    const redactedContent = redactMemorySecrets(detail.content).text;
    const baseSummary =
      manifestEntry.summary === REDACTED_SNAPSHOT_SUMMARY ||
      detail.summary === REDACTED_SNAPSHOT_SUMMARY
        ? REDACTED_SNAPSHOT_SUMMARY
        : redactMemorySecrets(detail.summary).text.trim().slice(0, 240) || "Updated MEMORY.md";
    const redactedSummary =
      baseSummary === REDACTED_SNAPSHOT_SUMMARY ||
      (await summaryMatchesExclusionHashesAsync(baseSummary, exclusionLookup))
        ? REDACTED_SNAPSHOT_SUMMARY
        : baseSummary;
    const filtered = filterExcludedMemoryLines(redactedContent, exclusionLookup);
    if (
      filtered.removedCount === 0 &&
      redactedContent === detail.content &&
      redactedSummary === detail.summary
    ) {
      return detail;
    }
    return {
      ...detail,
      summary: redactedSummary,
      content: filtered.content,
      lineCount: countMemoryLines(filtered.content),
      charCount: filtered.content.length,
    };
  }

  async function writeVersionSnapshotUnlocked(
    bindingId: string,
    detail: PavraMemoryVersionDetail,
  ): Promise<void> {
    const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, true, ["versions"]);
    await replacePrivateFile(paths.versionFile(detail.versionId), encodeVersion(detail) + "\n", {
      syncDir: true,
    });
  }

  async function pruneOldVersions(bindingId: string, keptIds: ReadonlySet<string>): Promise<void> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false, ["versions"]);
      const entries = await NodeFSP.readdir(paths.versionsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const id = entry.name.slice(0, -".json".length);
        if (!keptIds.has(id)) {
          await NodeFSP.rm(NodePath.join(paths.versionsDir, entry.name), { force: true });
        }
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }
  }

  async function recoverSinglePendingTxFileUnlocked(
    binding: Binding,
    paths: ReturnType<typeof memoryStatePaths>,
    txFilePath: string,
  ): Promise<boolean> {
    let rawPending: string;
    try {
      rawPending = await readPrivateFile(txFilePath, {
        maxBytes: MAX_PENDING_TX_BYTES,
        privateMode: true,
      });
    } catch (cause) {
      if (isMissingFileError(cause)) return false;
      // Separate filesystem read errors (EAGAIN, ETIMEDOUT, EIO, EACCES, etc.) from decode errors:
      // NEVER delete pending markers or rollback backups when reading fails!
      throw cause;
    }
    let tx: PendingDreamingTx;
    try {
      tx = decodePendingTx(rawPending);
      if (tx.bindingId !== binding.id) {
        await NodeFSP.rm(txFilePath, { force: true });
        return true;
      }
    } catch {
      await NodeFSP.rm(txFilePath, { force: true });
      return true;
    }

    // Read live manifest and exclusions strictly BEFORE commit/rollback decisions so:
    // 1. An uncertain I/O error never discards recovery state or rolls back committed work.
    // 2. A v2.16.0 Forget removing a pending conflict and bumping exclusionEpoch is NEVER mistaken
    //    for this transaction having committed.
    const liveManifestEntry = await readManifestRawWithHash(binding.id);
    const currentManifest = liveManifestEntry?.manifest ?? null;
    const liveExclStore = await readExclusions(binding.id);
    const liveExcl = buildExclusionLookup(liveExclStore, binding.threadId);
    const txClaimExcluded = buildClaimExclusionFilter(liveExclStore, binding.threadId);
    const txConflictExcluded = buildConflictExclusionFilter(liveExclStore, binding.threadId);
    const txOriginLookupCache = new Map<string, ExclusionLookup>([[binding.threadId, liveExcl]]);
    const txLookupForOrigin = (originThreadId: string): ExclusionLookup => {
      let cached = txOriginLookupCache.get(originThreadId);
      if (!cached) {
        cached = buildExclusionLookup(liveExclStore, originThreadId);
        txOriginLookupCache.set(originThreadId, cached);
      }
      return cached;
    };
    const isPendingDailyEntryExcluded = (entry: PendingDailyEntry): boolean => {
      const originThreadId = extractOriginThreadIdFromHandleKey(entry.handleKey);
      const lookups: ExclusionLookup[] = [liveExcl];
      if (originThreadId && originThreadId !== binding.threadId) {
        lookups.push(txLookupForOrigin(originThreadId));
      }
      const handleHash = fingerprintSourceHandle(entry.handleKey);
      const claimHandleHashes = entry.claimId ? claimIdHandleHashes(entry.claimId) : [];
      return lookups.some(
        (lookup) =>
          lookup.sourceHandleHashes.has(handleHash) ||
          claimHandleHashes.some((h) => lookup.sourceHandleHashes.has(h)) ||
          matchesExcludedContentHash(
            entry.text,
            lookup.contentHashes,
            lookup.legacyContentHashes,
          ) ||
          (entry.quote !== undefined &&
            matchesExcludedContentHash(
              entry.quote,
              lookup.contentHashes,
              lookup.legacyContentHashes,
            )),
      );
    };
    const hydratedTxPendingConflicts = await hydrateConflicts(
      binding.id,
      tx.manifest.pendingConflicts,
    );
    const newerManifestPrivacy =
      currentManifest !== null &&
      (currentManifest.memoryPaused === true ||
        JSON.stringify(currentManifest.pausedRanges ?? []) !==
          JSON.stringify(tx.manifest.pausedRanges ?? []) ||
        (currentManifest.exclusionEpoch ?? 0) > (tx.manifest.exclusionEpoch ?? 0));
    const txContentExcluded =
      (tx.memoryContent !== undefined &&
        filterExcludedMemoryLines(tx.memoryContent, liveExcl).removedCount > 0) ||
      (tx.claimsStore !== undefined && tx.claimsStore.claims.some((c) => txClaimExcluded(c))) ||
      hydratedTxPendingConflicts.some((c) => txConflictExcluded(c)) ||
      (tx.externalConflictPayloads !== undefined &&
        tx.externalConflictPayloads.some(
          (p) =>
            (p.currentText !== undefined &&
              filterExcludedMemoryLines(p.currentText, liveExcl).removedCount > 0) ||
            (p.candidateText !== undefined &&
              filterExcludedMemoryLines(p.candidateText, liveExcl).removedCount > 0) ||
            (p.candidateMemoryContent !== undefined &&
              filterExcludedMemoryLines(p.candidateMemoryContent, liveExcl).removedCount > 0),
        )) ||
      (tx.dailyEntries !== undefined &&
        tx.dailyEntries.some((entry) => isPendingDailyEntryExcluded(entry))) ||
      (tx.reflectionLines !== undefined &&
        tx.reflectionLines.some(
          (line) => filterExcludedMemoryLines(line, liveExcl).removedCount > 0,
        )) ||
      (tx.synthesisLines !== undefined &&
        tx.synthesisLines.some(
          (line) => filterExcludedMemoryLines(line, liveExcl).removedCount > 0,
        ));
    const privacySuperseded = newerManifestPrivacy || txContentExcluded;
    const liveExclForPrivacy: ExclusionLookup = liveExcl;

    const hasBaseLiveExclusions =
      liveExclForPrivacy.contentHashes.size > 0 ||
      (liveExclForPrivacy.legacyContentHashes?.size ?? 0) > 0 ||
      liveExclForPrivacy.sourceHandleHashes.size > 0;

    const addTermVariants = (target: Set<string>, raw: string | undefined) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      target.add(trimmed);
      const withoutComment = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
      if (withoutComment) target.add(withoutComment);
      const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
      if (strippedBullet) target.add(strippedBullet);
      const reflectionBody = strippedBullet
        .replace(
          /^\((?:fact|event|correction|preference|boundary)\/(?:user|observed)(?:\/(?:active|superseded|expired|forgotten))?\)\s+/u,
          "",
        )
        .trim();
      if (reflectionBody) target.add(reflectionBody);
    };

    const discoverAndPersistLinkedExclusions = async (input: {
      readonly preClaims: MemoryClaimsStore | null;
      readonly preMetaMap: ReadonlyMap<string, ClaimMetaEntry>;
      readonly backupClaims: MemoryClaimsStore | null;
      readonly backupMetaEntries: readonly ClaimMetaEntry[];
    }) => {
      const augmentedContentHashes = new Set(liveExclForPrivacy.contentHashes);
      const augmentedHandleHashes = new Set(liveExclForPrivacy.sourceHandleHashes);
      const scrubSummaryTerms = new Set<string>();
      const allCandidateClaims: readonly PavraMemoryClaim[] = [
        ...(input.preClaims?.claims ?? []),
        ...(tx.claimsStore?.claims ?? []),
        ...(tx.conflictClaimRollback?.rolledOffClaims ?? []),
        ...(input.backupClaims?.claims ?? []),
      ];
      const allCandidateMeta: readonly ClaimMetaEntry[] = [
        ...input.preMetaMap.values(),
        ...input.backupMetaEntries,
      ];

      // Fixed-point forward AND reverse closure across claims and claim-meta so:
      // - Forgetting claim.text links its memoryLine, quote, and claim:<id> handle.
      // - Forgetting memoryLine links claim-meta textHash, bulletTextHash, claim:<id> handle,
      //   and any v2.16.0-rewritten claim (without memoryLine) plus its quote!
      let grew = true;
      while (grew) {
        grew = false;
        const currentLookup: ExclusionLookup = {
          contentHashes: augmentedContentHashes,
          ...(liveExclForPrivacy.legacyContentHashes
            ? { legacyContentHashes: liveExclForPrivacy.legacyContentHashes }
            : {}),
          sourceHandleHashes: augmentedHandleHashes,
        };
        const addContentHash = (h: string | undefined) => {
          if (h && !augmentedContentHashes.has(h)) {
            augmentedContentHashes.add(h);
            grew = true;
          }
        };
        const addHandleHash = (h: string | undefined) => {
          if (h && !augmentedHandleHashes.has(h)) {
            augmentedHandleHashes.add(h);
            grew = true;
          }
        };
        for (const claim of allCandidateClaims) {
          if (!isClaimExcluded(claim, currentLookup)) continue;
          for (const ch of claimIdHandleHashes(claim.claimId)) addHandleHash(ch);
          addTermVariants(scrubSummaryTerms, claim.text);
          for (const h of fingerprintMemoryContentCandidates(claim.text)) addContentHash(h);
          if (claim.memoryLine) {
            addTermVariants(scrubSummaryTerms, claim.memoryLine);
            for (const h of fingerprintMemoryContentCandidates(claim.memoryLine)) addContentHash(h);
          }
          if (claim.quote) {
            addTermVariants(scrubSummaryTerms, claim.quote);
            for (const h of fingerprintMemoryContentCandidates(claim.quote)) addContentHash(h);
          }
        }
        for (const entry of allCandidateMeta) {
          const claimHandleHashes = claimIdHandleHashes(entry.claimId);
          const matched =
            claimHandleHashes.some((h) => augmentedHandleHashes.has(h)) ||
            (entry.textHash !== undefined && augmentedContentHashes.has(entry.textHash)) ||
            (entry.bulletTextHash !== undefined &&
              augmentedContentHashes.has(entry.bulletTextHash)) ||
            (entry.memoryLine !== undefined &&
              matchesExcludedContentHash(
                entry.memoryLine,
                augmentedContentHashes,
                liveExclForPrivacy.legacyContentHashes,
              ));
          if (!matched) continue;
          for (const ch of claimHandleHashes) addHandleHash(ch);
          addContentHash(entry.textHash);
          addContentHash(entry.bulletTextHash);
          if (entry.memoryLine) {
            addTermVariants(scrubSummaryTerms, entry.memoryLine);
            for (const h of fingerprintMemoryContentCandidates(entry.memoryLine)) addContentHash(h);
          }
        }
      }

      const effectiveRollbackExcl: ExclusionLookup = {
        contentHashes: augmentedContentHashes,
        ...(liveExclForPrivacy.legacyContentHashes
          ? { legacyContentHashes: liveExclForPrivacy.legacyContentHashes }
          : {}),
        sourceHandleHashes: augmentedHandleHashes,
      };
      const collectExcludedLines = (text: string | undefined) => {
        if (!text) return;
        for (const line of text.split(/\r\n?|\n/u)) {
          if (
            line.trim() &&
            filterExcludedMemoryLines(line, effectiveRollbackExcl).removedCount > 0
          ) {
            addTermVariants(scrubSummaryTerms, line);
          }
        }
      };
      collectExcludedLines(tx.memoryContent);
      for (const line of tx.reflectionLines ?? []) collectExcludedLines(line);
      for (const line of tx.synthesisLines ?? []) collectExcludedLines(line);
      for (const entry of tx.dailyEntries ?? []) {
        if (
          effectiveRollbackExcl.sourceHandleHashes.has(fingerprintSourceHandle(entry.handleKey)) ||
          matchesExcludedContentHash(
            entry.text,
            effectiveRollbackExcl.contentHashes,
            effectiveRollbackExcl.legacyContentHashes,
          ) ||
          (entry.quote !== undefined &&
            matchesExcludedContentHash(
              entry.quote,
              effectiveRollbackExcl.contentHashes,
              effectiveRollbackExcl.legacyContentHashes,
            ))
        ) {
          addTermVariants(scrubSummaryTerms, entry.text);
          addTermVariants(scrubSummaryTerms, entry.quote);
        }
      }

      // Persist newly discovered linked-claim content AND handle exclusion hashes BEFORE any
      // destructive cleanup, protecting ALL existing + newly discovered binding hashes so
      // recovery NEVER evicts original exclusions at the 16,384 cap!
      const newlyDiscoveredLinkedHashes = Array.from(augmentedContentHashes).filter(
        (h) => !liveExclForPrivacy.contentHashes.has(h),
      );
      const newlyDiscoveredHandleHashes = Array.from(augmentedHandleHashes).filter(
        (h) => !liveExclForPrivacy.sourceHandleHashes.has(h),
      );
      if (newlyDiscoveredLinkedHashes.length > 0 || newlyDiscoveredHandleHashes.length > 0) {
        const nowPersistIso = DateTime.formatIso(DateTime.nowUnsafe());
        const existingAllExcl = await readExclusions(binding.id);
        const bindingScope = `binding:${binding.id}`;
        const existingHashSet = new Set(
          existingAllExcl.exclusions
            .filter((e) => e.scopeKey === bindingScope && e.contentHash)
            .map((e) => e.contentHash!),
        );
        const existingHandleSet = new Set(
          existingAllExcl.exclusions
            .filter((e) => e.scopeKey === bindingScope && e.sourceHandleHash)
            .map((e) => e.sourceHandleHash!),
        );
        const toAppend: MemoryExclusionEntry[] = [];
        for (const h of newlyDiscoveredLinkedHashes) {
          if (existingHashSet.has(h)) continue;
          existingHashSet.add(h);
          toAppend.push({
            id: NodeCrypto.randomUUID(),
            scopeKey: bindingScope,
            contentHash: h,
            normalizedV2: true,
            createdAt: nowPersistIso,
          });
        }
        for (const hh of newlyDiscoveredHandleHashes) {
          if (existingHandleSet.has(hh)) continue;
          existingHandleSet.add(hh);
          toAppend.push({
            id: NodeCrypto.randomUUID(),
            scopeKey: bindingScope,
            sourceHandleHash: hh,
            createdAt: nowPersistIso,
          });
        }
        if (toAppend.length > 0) {
          const allProtectedContentHashes = new Set<string>(augmentedContentHashes);
          for (const e of existingAllExcl.exclusions) {
            if (e.scopeKey === bindingScope && e.contentHash) {
              allProtectedContentHashes.add(e.contentHash);
            }
          }
          const { mainEncoded, overflowEncoded } = await prepareExclusionsPayloadsUnlocked(
            {
              version: 1,
              bindingId: binding.id,
              exclusions: [...existingAllExcl.exclusions, ...toAppend],
            },
            {
              extraProtectedContentHashes: allProtectedContentHashes,
              allowRecoveryOverflow: true,
            },
          );
          await replacePrivateFile(paths.exclusionsFile, mainEncoded, { syncDir: true });
          if (overflowEncoded !== null) {
            await replacePrivateFile(paths.exclusionsOverflowFile, overflowEncoded, {
              syncDir: true,
            });
          } else {
            await NodeFSP.rm(paths.exclusionsOverflowFile, { force: true }).catch(() => {});
          }
        }
      }

      const hasAnyLiveExclusions =
        effectiveRollbackExcl.contentHashes.size > 0 ||
        (effectiveRollbackExcl.legacyContentHashes?.size ?? 0) > 0 ||
        effectiveRollbackExcl.sourceHandleHashes.size > 0;

      return {
        effectiveRollbackExcl,
        newlyDiscoveredLinkedHashes,
        scrubSummaryTerms,
        hasAnyLiveExclusions,
      };
    };

    const resolvedConflictId =
      tx.rollback?.resolvedConflictId ?? tx.conflictClaimRollback?.resolvedConflictId;
    const alreadyCommitted =
      (tx.manifestHash !== undefined && liveManifestEntry?.rawHash === tx.manifestHash) ||
      (tx.versionId !== undefined
        ? (currentManifest?.versions.some((v) => v.versionId === tx.versionId) ?? false)
        : (!privacySuperseded &&
            resolvedConflictId !== undefined &&
            currentManifest !== null &&
            !currentManifest.pendingConflicts.some((c) => c.conflictId === resolvedConflictId)) ||
          (tx.rollback?.dreamingLastRunAt !== undefined &&
            currentManifest !== null &&
            currentManifest.dreaming.lastRunAt === tx.rollback.dreamingLastRunAt &&
            currentManifest.dreaming.cursorSeq >= tx.manifest.dreaming.cursorSeq));

    if (alreadyCommitted) {
      // Even when a pending marker survived a committed Dreaming write, a subsequent v2.16.0
      // Forget may have left linked plaintext in claims, claim-meta, live MEMORY.md, derived
      // files, or history. Discover & persist linked hashes and scrub BEFORE deleting the marker!
      if (privacySuperseded || hasBaseLiveExclusions) {
        const preClaimsRaw = await readPrivateFile(paths.claimsFile, {
          maxBytes: MAX_CLAIMS_BYTES,
          privateMode: true,
        }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
        const preClaimsOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
          isMissingFileError(cause) ? null : Promise.reject(cause),
        );
        const preClaimsPrimary = preClaimsRaw !== null ? decodeClaims(preClaimsRaw) : null;
        const preClaims: MemoryClaimsStore | null =
          preClaimsPrimary !== null || (preClaimsOverflow && preClaimsOverflow.claims.length > 0)
            ? {
                version: 1,
                bindingId: preClaimsPrimary?.bindingId ?? preClaimsOverflow!.bindingId,
                claims: [...(preClaimsPrimary?.claims ?? []), ...(preClaimsOverflow?.claims ?? [])],
              }
            : null;
        const preMetaMap = await readClaimMetaRaw(binding.id);
        const backupClaims =
          tx.rollback?.claims?.state === "file" && tx.rollback.claims.backupPart
            ? await readPrivateFile(paths.rollbackFile(tx.txId, tx.rollback.claims.backupPart), {
                maxBytes: MAX_CLAIMS_BYTES,
                privateMode: true,
              })
                .then((raw) => decodeClaims(raw))
                .catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)))
            : null;
        const backupMetaEntries: readonly ClaimMetaEntry[] =
          tx.rollback?.claimMeta?.state === "file" && tx.rollback.claimMeta.backupPart
            ? await readPrivateFile(paths.rollbackFile(tx.txId, tx.rollback.claimMeta.backupPart), {
                maxBytes: MAX_CLAIM_META_BYTES,
                privateMode: true,
              })
                .then((raw) => decodeClaimMeta(raw).entries)
                .catch((cause) => (isMissingFileError(cause) ? [] : Promise.reject(cause)))
            : [];
        const { effectiveRollbackExcl, scrubSummaryTerms, hasAnyLiveExclusions } =
          await discoverAndPersistLinkedExclusions({
            preClaims,
            preMetaMap,
            backupClaims,
            backupMetaEntries,
          });
        if (hasAnyLiveExclusions) {
          const homeDir = home.directory(binding);
          let scrubbedLiveMemoryRev: string | undefined;
          let preScrubDiskRev: string | undefined;
          try {
            const liveDisk = await readDiskMemory(binding);
            const isOwnedDiskMemory =
              liveDisk.revision === tx.manifest.currentRevision ||
              liveDisk.revision === tx.expectedBaseRevision ||
              (currentManifest !== null && liveDisk.revision === currentManifest.currentRevision);
            const filteredLive = isOwnedDiskMemory
              ? filterExcludedMemoryLines(liveDisk.content, effectiveRollbackExcl)
              : { content: liveDisk.content, removedCount: 0 };
            if (filteredLive.removedCount > 0) {
              preScrubDiskRev = liveDisk.revision;
              for (const line of liveDisk.content.split(/\r\n?|\n/u)) {
                if (
                  line.trim() &&
                  filterExcludedMemoryLines(line, effectiveRollbackExcl).removedCount > 0
                ) {
                  addTermVariants(scrubSummaryTerms, line);
                }
              }
              await replacePrivateFile(NodePath.join(homeDir, "MEMORY.md"), filteredLive.content, {
                syncDir: true,
              });
              scrubbedLiveMemoryRev = sha256Hex(filteredLive.content);
            }
          } catch (cause) {
            if (!(isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(binding)))) {
              throw cause;
            }
          }
          for (const fileSpec of tx.rollback?.derivedFiles ?? []) {
            const targetPath = NodePath.join(
              homeDir,
              ...fileSpec.relPath.split("/").filter(Boolean),
            );
            const rawDerived = await readPrivateFile(targetPath, { maxBytes: 512 * 1024 }).catch(
              (cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)),
            );
            if (rawDerived !== null) {
              const filteredDerived = filterExcludedMemoryLines(rawDerived, effectiveRollbackExcl);
              if (filteredDerived.removedCount > 0) {
                await replacePrivateFile(targetPath, filteredDerived.content, { syncDir: true });
              }
            }
          }
          // Finish historical snapshot & summary scrubbing BEFORE deleting claims/claim-meta so
          // a transient I/O failure during detail/manifest writes preserves plaintext terms on retry.
          const latestForScrub = await readManifestRaw(binding.id);
          if (latestForScrub) {
            const liveRevOverride =
              scrubbedLiveMemoryRev !== undefined &&
              preScrubDiskRev !== undefined &&
              latestForScrub.currentRevision === preScrubDiskRev
                ? scrubbedLiveMemoryRev
                : undefined;
            await scrubHistoricalVersionsUnlocked({
              bindingId: binding.id,
              binding,
              manifest: latestForScrub,
              exclusions: effectiveRollbackExcl,
              scrubSummaryTerms: Array.from(scrubSummaryTerms),
              ...(liveRevOverride !== undefined ? { liveMemoryRevision: liveRevOverride } : {}),
            });
          }
          if (
            preClaims !== null &&
            preClaims.bindingId === binding.id &&
            preClaims.claims.some((c) => isClaimExcluded(c, effectiveRollbackExcl))
          ) {
            const keptClaims = preClaims.claims.filter(
              (c) => !isClaimExcluded(c, effectiveRollbackExcl),
            );
            await writeClaimsUnlocked(
              { ...preClaims, claims: keptClaims },
              { skipMetaWrite: true },
            );
          }
          if (preMetaMap.size > 0) {
            const isMetaExcluded = (entry: ClaimMetaEntry) =>
              claimIdHandleHashes(entry.claimId).some((h) =>
                effectiveRollbackExcl.sourceHandleHashes.has(h),
              ) ||
              (entry.textHash !== undefined &&
                effectiveRollbackExcl.contentHashes.has(entry.textHash)) ||
              (entry.bulletTextHash !== undefined &&
                effectiveRollbackExcl.contentHashes.has(entry.bulletTextHash)) ||
              (entry.memoryLine !== undefined &&
                matchesExcludedContentHash(
                  entry.memoryLine,
                  effectiveRollbackExcl.contentHashes,
                  effectiveRollbackExcl.legacyContentHashes,
                ));
            let removedMeta = false;
            const keptMeta: ClaimMetaEntry[] = [];
            for (const entry of preMetaMap.values()) {
              if (isMetaExcluded(entry)) {
                removedMeta = true;
                continue;
              }
              keptMeta.push(entry);
            }
            if (removedMeta) {
              if (keptMeta.length === 0) {
                await NodeFSP.rm(paths.claimMetaFile, { force: true });
              } else {
                await replacePrivateFile(
                  paths.claimMetaFile,
                  encodeClaimMeta({ version: 1, bindingId: binding.id, entries: keptMeta }) + "\n",
                  { syncDir: true },
                );
              }
            }
          }
        }
      }
      const latestAfterCommit = await readManifestRaw(binding.id);
      const keptVersions = new Set(
        (latestAfterCommit ?? currentManifest ?? tx.manifest).versions.map((v) => v.versionId),
      );
      await pruneOldVersions(binding.id, keptVersions).catch(() => {});
      const keptConflicts = new Set(
        ((latestAfterCommit ?? currentManifest)?.pendingConflicts ?? []).map((c) => c.conflictId),
      );
      await pruneOldConflicts(binding.id, keptConflicts).catch(() => {});
      const removedPending = await NodeFSP.rm(txFilePath, { force: true })
        .then(() => true)
        .catch(() => false);
      if (removedPending) {
        await cleanupRollbackFilesUnlocked(paths, tx.txId).catch(() => {});
      }
      return true;
    }

    let abortRequested = false;
    try {
      await NodeFSP.lstat(paths.rollbackAbortFile(tx.txId));
      abortRequested = true;
    } catch (cause) {
      if (!isMissingFileError(cause)) throw cause;
    }

    let disk: { readonly content: string; readonly revision: string } | null = null;
    try {
      disk = await readDiskMemory(binding);
    } catch (cause) {
      if (isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(binding))) {
        disk = null;
      } else {
        throw cause;
      }
    }

    // Check for any intervening manifest or claims commit (e.g. a newer metadata-only Dreaming
    // commit from a v2.16.0 server) BEFORE deciding to roll forward, so stale roll-forward NEVER
    // overwrites newer downgrade claims or regresses dreaming.cursorSeq!
    const preRecoveryLiveClaimsRaw = await readPrivateFile(paths.claimsFile, {
      maxBytes: MAX_CLAIMS_BYTES,
      privateMode: true,
    }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
    const preRecoveryLiveClaims =
      preRecoveryLiveClaimsRaw !== null ? decodeClaims(preRecoveryLiveClaimsRaw) : null;
    const liveManifestHash = liveManifestEntry?.rawHash ?? "";
    const liveClaimsHash =
      preRecoveryLiveClaimsRaw !== null ? sha256Hex(preRecoveryLiveClaimsRaw) : "";
    let interveningCommitDetected = false;
    if (
      tx.expectedBaseManifestHash !== undefined &&
      liveManifestHash !== tx.expectedBaseManifestHash &&
      liveManifestHash !== tx.manifestHash
    ) {
      interveningCommitDetected = true;
    } else if (currentManifest !== null) {
      if (currentManifest.dreaming.cursorSeq > tx.manifest.dreaming.cursorSeq) {
        interveningCommitDetected = true;
      } else if (
        currentManifest.dreaming.lastRunAt !== null &&
        tx.manifest.dreaming.lastRunAt !== null &&
        Date.parse(currentManifest.dreaming.lastRunAt) > Date.parse(tx.manifest.dreaming.lastRunAt)
      ) {
        interveningCommitDetected = true;
      } else if (
        currentManifest.versions.length > 0 &&
        !tx.manifest.versions.some((v) => v.versionId === currentManifest.versions[0]!.versionId) &&
        !(tx.preTxVersionIds ?? []).includes(currentManifest.versions[0]!.versionId)
      ) {
        interveningCommitDetected = true;
      }
    }
    if (
      !interveningCommitDetected &&
      tx.expectedBaseClaimsHash !== undefined &&
      liveClaimsHash !== tx.expectedBaseClaimsHash
    ) {
      // Allow only exact match against THIS tx's own staged claims (modulo anchor fields written
      // during roll-forward); any other claim mutation proves an intervening commit!
      const stripAnchor = (c: PavraMemoryClaim) => {
        const { sourcePath: _sp, sourceLine: _sl, ...rest } = c;
        return rest;
      };
      const matchesOwnTxClaims =
        tx.claimsStore !== undefined &&
        preRecoveryLiveClaims !== null &&
        preRecoveryLiveClaims.claims.length === tx.claimsStore.claims.length &&
        preRecoveryLiveClaims.claims.every(
          (c, idx) =>
            JSON.stringify(stripAnchor(c)) ===
            JSON.stringify(stripAnchor(tx.claimsStore!.claims[idx]!)),
        );
      if (!matchesOwnTxClaims) {
        interveningCommitDetected = true;
      }
    }

    const rollbackOnly =
      tx.policy === "rollback_unless_committed" ||
      abortRequested ||
      privacySuperseded ||
      interveningCommitDetected;
    const canRollForward =
      !rollbackOnly &&
      disk !== null &&
      (disk.revision === tx.expectedBaseRevision || disk.revision === tx.manifest.currentRevision);

    if (canRollForward && disk !== null) {
      const txPurgeMetaIds =
        tx.purgeClaimMetaIds && tx.purgeClaimMetaIds.length > 0
          ? new Set(tx.purgeClaimMetaIds)
          : undefined;
      if (tx.memoryContent !== undefined && disk.revision !== tx.manifest.currentRevision) {
        const memoryPath = NodePath.join(home.directory(binding), "MEMORY.md");
        await replacePrivateFile(memoryPath, tx.memoryContent, { syncDir: true });
      }
      if (tx.dailyEntries && tx.dailyEntries.length > 0) {
        const anchors = new Map<
          string,
          { readonly sourcePath: string; readonly sourceLine: number }
        >();
        for (const entry of tx.dailyEntries) {
          const anchored = await appendDailyMemoryEntry({
            stateDir,
            binding,
            threadId: binding.threadId,
            observedAt: entry.observedAt,
            speaker: entry.speaker,
            kind: entry.kind,
            text: entry.text,
            ...(entry.quote ? { quote: entry.quote } : {}),
            handleKey: entry.handleKey,
            ...(entry.claimId ? { claimId: entry.claimId } : {}),
            ...(entry.entryId ? { entryId: entry.entryId } : {}),
          });
          if (entry.claimId) anchors.set(entry.claimId, anchored);
        }
        if (tx.reflectionLines && tx.reflectionLines.length > 0) {
          await writeDreamReflectionFiles({
            stateDir,
            binding,
            nowIso:
              tx.nowIso ??
              tx.manifest.dreaming.lastRunAt ??
              DateTime.formatIso(DateTime.nowUnsafe()),
            reflectionLines: tx.reflectionLines,
            synthesisLines: [],
          });
        }
        if (tx.synthesisLines !== undefined || tx.synthesisContent !== undefined) {
          await rebuildAlignmentSynthesis({
            stateDir,
            binding,
            nowIso:
              tx.nowIso ??
              tx.manifest.dreaming.lastRunAt ??
              DateTime.formatIso(DateTime.nowUnsafe()),
            synthesisLines: tx.synthesisLines ?? [],
            ...(tx.synthesisContent !== undefined ? { synthesisContent: tx.synthesisContent } : {}),
          });
        }
        if (tx.claimsStore !== undefined || tx.claimsOverflowStore !== undefined) {
          const combinedTxClaims = [
            ...(tx.claimsStore?.claims ?? []),
            ...(tx.claimsOverflowStore?.claims ?? []),
          ];
          const anchoredClaims: MemoryClaimsStore = {
            version: 1,
            bindingId: binding.id,
            claims: combinedTxClaims.map((claim) => {
              const anchor = anchors.get(claim.claimId);
              return anchor && !claim.sourcePath
                ? { ...claim, sourcePath: anchor.sourcePath, sourceLine: anchor.sourceLine }
                : claim;
            }),
          };
          await writeClaimsUnlocked(anchoredClaims, {
            ...(tx.rolledOffClaimMeta ? { extraMetaEntries: tx.rolledOffClaimMeta } : {}),
            ...(txPurgeMetaIds ? { purgeClaimMetaIds: txPurgeMetaIds } : {}),
            ...(tx.claimLifecycleUpdates ? { lifecycleUpdates: tx.claimLifecycleUpdates } : {}),
            ...(tx.nowIso ? { nowMs: Date.parse(tx.nowIso) } : {}),
          });
        }
      } else {
        if (tx.reflectionLines && tx.reflectionLines.length > 0) {
          await writeDreamReflectionFiles({
            stateDir,
            binding,
            nowIso:
              tx.nowIso ??
              tx.manifest.dreaming.lastRunAt ??
              DateTime.formatIso(DateTime.nowUnsafe()),
            reflectionLines: tx.reflectionLines,
            synthesisLines: [],
          });
        }
        if (tx.synthesisLines !== undefined || tx.synthesisContent !== undefined) {
          await rebuildAlignmentSynthesis({
            stateDir,
            binding,
            nowIso:
              tx.nowIso ??
              tx.manifest.dreaming.lastRunAt ??
              DateTime.formatIso(DateTime.nowUnsafe()),
            synthesisLines: tx.synthesisLines ?? [],
            ...(tx.synthesisContent !== undefined ? { synthesisContent: tx.synthesisContent } : {}),
          });
        }
        if (tx.claimsStore !== undefined || tx.claimsOverflowStore !== undefined) {
          const combinedTxClaims = [
            ...(tx.claimsStore?.claims ?? []),
            ...(tx.claimsOverflowStore?.claims ?? []),
          ];
          await writeClaimsUnlocked(
            { version: 1, bindingId: binding.id, claims: combinedTxClaims },
            {
              ...(tx.rolledOffClaimMeta ? { extraMetaEntries: tx.rolledOffClaimMeta } : {}),
              ...(txPurgeMetaIds ? { purgeClaimMetaIds: txPurgeMetaIds } : {}),
              ...(tx.claimLifecycleUpdates ? { lifecycleUpdates: tx.claimLifecycleUpdates } : {}),
              ...(tx.nowIso ? { nowMs: Date.parse(tx.nowIso) } : {}),
            },
          );
        }
      }
      if (tx.versionId && tx.memoryContent !== undefined) {
        const existingVersion = await readVersionRaw(binding.id, tx.versionId);
        if (!existingVersion) {
          const versionSummary = tx.manifest.versions.find((v) => v.versionId === tx.versionId);
          if (versionSummary) {
            await writeVersionSnapshotUnlocked(binding.id, {
              ...versionSummary,
              content: tx.memoryContent,
            });
          }
        }
      }
      if (tx.externalConflictPayloads && tx.externalConflictPayloads.length > 0) {
        await ensureMemoryDirectoryChain(stateDir, binding.id, true, ["versions", "conflicts"]);
        for (const payload of tx.externalConflictPayloads) {
          const exists = await NodeFSP.lstat(paths.conflictFile(payload.conflictId))
            .then(() => true)
            .catch(() => false);
          if (!exists) {
            await replacePrivateFile(
              paths.conflictFile(payload.conflictId),
              encodeConflictPayload(payload) + "\n",
              { syncDir: true },
            );
          }
        }
      }
      const nextManifestToCommit: typeof MemoryManifestSchema.Type =
        currentManifest !== null
          ? {
              ...tx.manifest,
              memoryPaused: currentManifest.memoryPaused || tx.manifest.memoryPaused,
              exclusionEpoch: Math.max(
                currentManifest.exclusionEpoch ?? 0,
                tx.manifest.exclusionEpoch ?? 0,
              ),
              ...(currentManifest.pausedRanges &&
              currentManifest.pausedRanges.length >= (tx.manifest.pausedRanges?.length ?? 0)
                ? { pausedRanges: currentManifest.pausedRanges }
                : {}),
            }
          : tx.manifest;
      const encoded = encodeManifest(nextManifestToCommit) + "\n";
      await replacePrivateFile(paths.manifestFile, encoded, { syncDir: true });
      const keptVersions = new Set(nextManifestToCommit.versions.map((v) => v.versionId));
      await pruneOldVersions(binding.id, keptVersions).catch(() => {});
      const keptConflicts = new Set(
        nextManifestToCommit.pendingConflicts
          .filter((c) => c.payloadExternal === true)
          .map((c) => c.conflictId),
      );
      await pruneOldConflicts(binding.id, keptConflicts).catch(() => {});
    } else {
      const homeDir = home.directory(binding);
      const rollback = tx.rollback;
      // Compute backup claims strictly (propagating I/O errors so unreadable backups NEVER delete
      // unrelated claims or clear recovery state!) and reconcile safely with live Forget/Pause state.
      let cachedBackupClaims: MemoryClaimsStore | null = null;
      const readBackupClaimsStrict = async (): Promise<MemoryClaimsStore> => {
        if (cachedBackupClaims !== null) return cachedBackupClaims;
        if (rollback?.claims?.state === "file" && rollback.claims.backupPart) {
          const rawBackup = await readPrivateFile(
            paths.rollbackFile(tx.txId, rollback.claims.backupPart),
            { maxBytes: MAX_CLAIMS_BYTES, privateMode: true },
          );
          cachedBackupClaims = decodeClaims(rawBackup);
          return cachedBackupClaims;
        }
        cachedBackupClaims = { version: 1, bindingId: binding.id, claims: [] };
        return cachedBackupClaims;
      };
      // Read live metadata, overflow, lifecycle, and rollback backups READ-ONLY first so linked
      // exclusion hashes persist before mutating claims/overflow/lifecycle/meta on retry.
      const preRecoveryLiveMetaMap = await readClaimMetaRaw(binding.id);
      const preRecoveryLiveOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? null : Promise.reject(cause),
      );
      const preRecoveryLiveLifecycle = await readClaimLifecycleRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? new Map<string, ClaimLifecycleEntry>() : Promise.reject(cause),
      );
      const backupClaimsStorePre = rollback?.claims ? await readBackupClaimsStrict() : null;
      const backupOverflowStorePre: MemoryClaimsOverflowStore | null =
        rollback?.claimsOverflow?.state === "file" && rollback.claimsOverflow.backupPart
          ? decodeClaimsOverflow(
              await readPrivateFile(
                paths.rollbackFile(tx.txId, rollback.claimsOverflow.backupPart),
                { maxBytes: MAX_CLAIMS_OVERFLOW_BYTES, privateMode: true },
              ),
            )
          : rollback?.claimsOverflow
            ? { version: 1, bindingId: binding.id, claims: [] }
            : null;
      const backupMetaEntriesPre: readonly ClaimMetaEntry[] =
        rollback?.claimMeta?.state === "file" && rollback.claimMeta.backupPart
          ? decodeClaimMeta(
              await readPrivateFile(paths.rollbackFile(tx.txId, rollback.claimMeta.backupPart), {
                maxBytes: MAX_CLAIM_META_BYTES,
                privateMode: true,
              }),
            ).entries
          : [];

      const preClaimsCombinedForExcl: MemoryClaimsStore | null =
        preRecoveryLiveClaims !== null ||
        (preRecoveryLiveOverflow !== null && preRecoveryLiveOverflow.claims.length > 0)
          ? {
              version: 1,
              bindingId: preRecoveryLiveClaims?.bindingId ?? preRecoveryLiveOverflow!.bindingId,
              claims: [
                ...(preRecoveryLiveClaims?.claims ?? []),
                ...(preRecoveryLiveOverflow?.claims ?? []),
              ],
            }
          : null;
      const backupClaimsCombinedForExcl: MemoryClaimsStore | null =
        backupClaimsStorePre !== null ||
        (backupOverflowStorePre !== null && backupOverflowStorePre.claims.length > 0)
          ? {
              version: 1,
              bindingId: backupClaimsStorePre?.bindingId ?? backupOverflowStorePre!.bindingId,
              claims: [
                ...(backupClaimsStorePre?.claims ?? []),
                ...(backupOverflowStorePre?.claims ?? []),
              ],
            }
          : null;

      const { effectiveRollbackExcl, scrubSummaryTerms, hasAnyLiveExclusions } =
        await discoverAndPersistLinkedExclusions({
          preClaims: preClaimsCombinedForExcl,
          preMetaMap: preRecoveryLiveMetaMap,
          backupClaims: backupClaimsCombinedForExcl,
          backupMetaEntries: backupMetaEntriesPre,
        });

      const allBackupClaimsCombined = [
        ...(backupClaimsStorePre?.claims ?? []),
        ...(backupOverflowStorePre?.claims ?? []),
      ];
      const allTxClaimsCombined = [
        ...(tx.claimsStore?.claims ?? []),
        ...(tx.claimsOverflowStore?.claims ?? []),
      ];
      const allBackupById = new Map(allBackupClaimsCombined.map((c) => [c.claimId, c] as const));
      const allTxById = new Map(allTxClaimsCombined.map((c) => [c.claimId, c] as const));
      const allTxAddedIds = new Set(
        allTxClaimsCombined.map((c) => c.claimId).filter((id) => !allBackupById.has(id)),
      );
      const stripAnchorForRollback = (c: PavraMemoryClaim) => {
        const { sourcePath: _sp, sourceLine: _sl, ...rest } = c;
        return rest;
      };

      let restoredLiveClaimIds: Set<string> | null = null;
      if (rollback?.claims) {
        const backupClaimsStore = backupClaimsStorePre!;
        if (preRecoveryLiveClaims !== null && preRecoveryLiveClaims.bindingId === binding.id) {
          // Always perform surgical rollback merge when live claims exist so newer v2.16.0 claims,
          // independent supersessions, edited fields, Pause, and Forget mutations are preserved
          // while uncommitted tx mutations (added claims, status flips, rolled-off claims) are undone!
          const backupById = new Map(backupClaimsStore.claims.map((c) => [c.claimId, c] as const));
          const txById = new Map(
            (tx.claimsStore?.claims ?? []).map((c) => [c.claimId, c] as const),
          );
          const txClaimIds = new Set(txById.keys());
          const txAddedIds = new Set(
            (tx.claimsStore?.claims ?? [])
              .map((c) => c.claimId)
              .filter((id) => !backupById.has(id) && !allBackupById.has(id)),
          );
          const keptLiveWithoutTx = preRecoveryLiveClaims.claims.filter(
            (c) =>
              !txAddedIds.has(c.claimId) &&
              !isClaimExcluded(c, effectiveRollbackExcl) &&
              !txClaimExcluded(c),
          );
          const independentlySupersededIds = new Set(
            keptLiveWithoutTx
              .map((c) => c.supersedesClaimId)
              .filter((id): id is string => id !== undefined),
          );
          const keptLive = keptLiveWithoutTx.map((c) => {
            const prev = backupById.get(c.claimId) ?? allBackupById.get(c.claimId);
            const staged = txById.get(c.claimId) ?? allTxById.get(c.claimId);
            if (
              prev &&
              staged &&
              c.status !== "forgotten" &&
              !isClaimExcluded(prev, effectiveRollbackExcl)
            ) {
              const supersededBySurvivor =
                c.status === "superseded" && independentlySupersededIds.has(c.claimId);
              if (supersededBySurvivor) {
                return c;
              }
              if (
                JSON.stringify(stripAnchorForRollback(prev)) !==
                  JSON.stringify(stripAnchorForRollback(staged)) &&
                JSON.stringify(stripAnchorForRollback(c)) ===
                  JSON.stringify(stripAnchorForRollback(staged))
              ) {
                return prev;
              }
              const stagedUpdatedMs = Date.parse(staged.updatedAt);
              const liveUpdatedMs = Date.parse(c.updatedAt);
              const liveUpdatedAfterStage =
                c.updatedAt !== staged.updatedAt &&
                (!Number.isFinite(stagedUpdatedMs) ||
                  !Number.isFinite(liveUpdatedMs) ||
                  liveUpdatedMs > stagedUpdatedMs);
              if (
                prev.status !== staged.status &&
                c.status === staged.status &&
                !liveUpdatedAfterStage
              ) {
                return { ...c, status: prev.status };
              }
            }
            return c;
          });
          const keptIds = new Set(keptLive.map((c) => c.claimId));
          const restoredRolledOff = backupClaimsStore.claims.filter(
            (b) =>
              !keptIds.has(b.claimId) &&
              !txClaimIds.has(b.claimId) &&
              !isClaimExcluded(b, effectiveRollbackExcl) &&
              !txClaimExcluded(b),
          );
          const mergedRestored = [...keptLive, ...restoredRolledOff].slice(
            0,
            PAVRA_MEMORY_CLAIMS_MAX,
          );
          restoredLiveClaimIds = new Set(mergedRestored.map((c) => c.claimId));
          await writeClaimsUnlocked(
            {
              ...preRecoveryLiveClaims,
              claims: mergedRestored,
            },
            {
              ...(rollback.claimMeta ? { skipMetaWrite: true } : {}),
              skipOverflowWrite: true,
              ...(rollback.claimLifecycle ? { skipLifecycleWrite: true } : {}),
            },
          );
        } else if (
          backupClaimsStore.claims.some(
            (c) => isClaimExcluded(c, effectiveRollbackExcl) || txClaimExcluded(c),
          )
        ) {
          const keptBackup = backupClaimsStore.claims.filter(
            (c) => !isClaimExcluded(c, effectiveRollbackExcl) && !txClaimExcluded(c),
          );
          restoredLiveClaimIds = new Set(keptBackup.map((c) => c.claimId));
          await writeClaimsUnlocked(
            { version: 1, bindingId: binding.id, claims: keptBackup },
            {
              ...(rollback.claimMeta ? { skipMetaWrite: true } : {}),
              skipOverflowWrite: true,
              ...(rollback.claimLifecycle ? { skipLifecycleWrite: true } : {}),
            },
          );
        } else {
          await restoreFromBackupUnlocked(
            paths,
            tx.txId,
            paths.claimsFile,
            rollback.claims,
            MAX_CLAIMS_BYTES,
          );
        }
      } else if (tx.conflictClaimRollback) {
        const rawClaims = await readPrivateFile(paths.claimsFile, {
          maxBytes: MAX_CLAIMS_BYTES,
          privateMode: true,
        }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
        if (
          rawClaims !== null ||
          (preRecoveryLiveOverflow && preRecoveryLiveOverflow.claims.length > 0)
        ) {
          const parsedPrimary = rawClaims !== null ? decodeClaims(rawClaims) : null;
          const validPrimary =
            parsedPrimary && parsedPrimary.bindingId === binding.id ? parsedPrimary : null;
          const validOverflow =
            preRecoveryLiveOverflow && preRecoveryLiveOverflow.bindingId === binding.id
              ? preRecoveryLiveOverflow
              : null;
          if (validPrimary || validOverflow) {
            const combinedLive = [
              ...(validPrimary?.claims ?? []),
              ...(validOverflow?.claims ?? []),
            ];
            const { addedClaimId, supersededClaimId, rolledOffClaims } = tx.conflictClaimRollback;
            const filteredRaw = combinedLive.filter(
              (c) =>
                c.claimId !== addedClaimId &&
                !isClaimExcluded(c, effectiveRollbackExcl) &&
                !txClaimExcluded(c),
            );
            const independentlySupersededIds = new Set(
              filteredRaw
                .map((c) => c.supersedesClaimId)
                .filter((id): id is string => id !== undefined),
            );
            const txNowMs = tx.nowIso ? Date.parse(tx.nowIso) : Number.NaN;
            const filtered = filteredRaw.map((c) => {
              if (c.claimId !== supersededClaimId || c.status !== "superseded") return c;
              if (independentlySupersededIds.has(c.claimId)) return c;
              const liveUpdatedMs = Date.parse(c.updatedAt);
              if (
                Number.isFinite(txNowMs) &&
                Number.isFinite(liveUpdatedMs) &&
                liveUpdatedMs > txNowMs
              ) {
                return c;
              }
              return { ...c, status: "active" as const };
            });
            const existingIds = new Set(filtered.map((c) => c.claimId));
            const restoredTail = (rolledOffClaims ?? []).filter(
              (c) =>
                !existingIds.has(c.claimId) &&
                !isClaimExcluded(c, effectiveRollbackExcl) &&
                !txClaimExcluded(c),
            );
            const restoredClaims = [...filtered, ...restoredTail].slice(
              0,
              PAVRA_MEMORY_CLAIMS_TOTAL_MAX,
            );
            await writeClaimsUnlocked({
              version: 1,
              bindingId: binding.id,
              claims: restoredClaims,
            });
          }
        }
      }
      const isMetaEntryExcluded = (entry: ClaimMetaEntry) =>
        effectiveRollbackExcl.sourceHandleHashes.has(
          fingerprintSourceHandle(`claim:${entry.claimId}`),
        ) ||
        (entry.textHash !== undefined && effectiveRollbackExcl.contentHashes.has(entry.textHash)) ||
        (entry.bulletTextHash !== undefined &&
          effectiveRollbackExcl.contentHashes.has(entry.bulletTextHash)) ||
        (entry.memoryLine !== undefined &&
          matchesExcludedContentHash(
            entry.memoryLine,
            effectiveRollbackExcl.contentHashes,
            effectiveRollbackExcl.legacyContentHashes,
          ));
      if (rollback?.claimMeta) {
        const backupMetaEntries = backupMetaEntriesPre;
        const backupClaimsForMeta = backupClaimsStorePre;
        const backupIds = new Set((backupClaimsForMeta?.claims ?? []).map((c) => c.claimId));
        const txAddedIds = new Set(
          (tx.claimsStore?.claims ?? []).map((c) => c.claimId).filter((id) => !backupIds.has(id)),
        );
        // Always reconcile against pre-recovery live metadata so newer live metadata written after
        // staging is never overwritten by older backups, while excluded metadata is always purged.
        const nextMetaMap = new Map<string, ClaimMetaEntry>();
        for (const [cid, entry] of preRecoveryLiveMetaMap) {
          if (txAddedIds.has(cid)) continue;
          if (isMetaEntryExcluded(entry)) continue;
          nextMetaMap.set(cid, entry);
        }
        for (const entry of backupMetaEntries) {
          if (isMetaEntryExcluded(entry)) continue;
          if (
            !nextMetaMap.has(entry.claimId) &&
            (!backupIds.has(entry.claimId) ||
              (restoredLiveClaimIds !== null && restoredLiveClaimIds.has(entry.claimId)))
          ) {
            nextMetaMap.set(entry.claimId, entry);
          }
        }
        const keptEntries = Array.from(nextMetaMap.values());
        if (keptEntries.length === 0) {
          await NodeFSP.rm(paths.claimMetaFile, { force: true });
        } else {
          await replacePrivateFile(
            paths.claimMetaFile,
            encodeClaimMeta({ version: 1, bindingId: binding.id, entries: keptEntries }) + "\n",
            { syncDir: true },
          );
        }
      } else if (preRecoveryLiveMetaMap.size > 0) {
        // Memory-only tx: still purge any claim-meta entries excluded by an older server's Forget.
        let removedExcludedMeta = false;
        const keptEntries: ClaimMetaEntry[] = [];
        for (const entry of preRecoveryLiveMetaMap.values()) {
          if (isMetaEntryExcluded(entry)) {
            removedExcludedMeta = true;
            continue;
          }
          keptEntries.push(entry);
        }
        if (removedExcludedMeta) {
          if (keptEntries.length === 0) {
            await NodeFSP.rm(paths.claimMetaFile, { force: true });
          } else {
            await replacePrivateFile(
              paths.claimMetaFile,
              encodeClaimMeta({ version: 1, bindingId: binding.id, entries: keptEntries }) + "\n",
              { syncDir: true },
            );
          }
        }
      }
      if (rollback?.claimsOverflow) {
        const backupOverflowClaims = backupOverflowStorePre?.claims ?? [];
        const liveOverflow =
          preRecoveryLiveOverflow && preRecoveryLiveOverflow.bindingId === binding.id
            ? preRecoveryLiveOverflow.claims
            : null;
        let keptOverflow: PavraMemoryClaim[];
        if (liveOverflow !== null) {
          // Surgically merge live overflow claims (removing only pending-tx added claim IDs and
          // restoring tx-rolled-off backup overflow claims) so intervening overflow commits survive!
          const keptLiveWithoutTx = liveOverflow.filter(
            (c) =>
              !allTxAddedIds.has(c.claimId) &&
              !(restoredLiveClaimIds?.has(c.claimId) ?? false) &&
              !isClaimExcluded(c, effectiveRollbackExcl) &&
              !txClaimExcluded(c),
          );
          const independentlySupersededIds = new Set(
            keptLiveWithoutTx
              .map((c) => c.supersedesClaimId)
              .filter((id): id is string => id !== undefined),
          );
          const keptLiveOverflow = keptLiveWithoutTx.map((c) => {
            const prev = allBackupById.get(c.claimId);
            const staged = allTxById.get(c.claimId);
            if (
              prev &&
              staged &&
              c.status !== "forgotten" &&
              !isClaimExcluded(prev, effectiveRollbackExcl)
            ) {
              if (c.status === "superseded" && independentlySupersededIds.has(c.claimId)) {
                return c;
              }
              if (
                JSON.stringify(stripAnchorForRollback(prev)) !==
                  JSON.stringify(stripAnchorForRollback(staged)) &&
                JSON.stringify(stripAnchorForRollback(c)) ===
                  JSON.stringify(stripAnchorForRollback(staged))
              ) {
                return prev;
              }
              const stagedUpdatedMs = Date.parse(staged.updatedAt);
              const liveUpdatedMs = Date.parse(c.updatedAt);
              const liveUpdatedAfterStage =
                c.updatedAt !== staged.updatedAt &&
                (!Number.isFinite(stagedUpdatedMs) ||
                  !Number.isFinite(liveUpdatedMs) ||
                  liveUpdatedMs > stagedUpdatedMs);
              if (
                prev.status !== staged.status &&
                c.status === staged.status &&
                !liveUpdatedAfterStage
              ) {
                return { ...c, status: prev.status };
              }
            }
            return c;
          });
          const keptOverflowIds = new Set(keptLiveOverflow.map((c) => c.claimId));
          const restoredOverflowTail = backupOverflowClaims.filter(
            (b) =>
              !keptOverflowIds.has(b.claimId) &&
              !(restoredLiveClaimIds?.has(b.claimId) ?? false) &&
              !isClaimExcluded(b, effectiveRollbackExcl) &&
              !txClaimExcluded(b),
          );
          keptOverflow = [...keptLiveOverflow, ...restoredOverflowTail].slice(
            0,
            PAVRA_MEMORY_CLAIMS_TOTAL_MAX - PAVRA_MEMORY_CLAIMS_MAX,
          );
        } else {
          keptOverflow = backupOverflowClaims
            .filter(
              (c) =>
                !(restoredLiveClaimIds?.has(c.claimId) ?? false) &&
                !isClaimExcluded(c, effectiveRollbackExcl) &&
                !txClaimExcluded(c),
            )
            .slice(0, PAVRA_MEMORY_CLAIMS_TOTAL_MAX - PAVRA_MEMORY_CLAIMS_MAX);
        }
        if (keptOverflow.length === 0) {
          await NodeFSP.rm(paths.claimsOverflowFile, { force: true });
        } else {
          await replacePrivateFile(
            paths.claimsOverflowFile,
            encodeClaimsOverflow({
              version: 1,
              bindingId: binding.id,
              claims: keptOverflow,
            }) + "\n",
            { syncDir: true },
          );
        }
      }
      if (rollback?.claimLifecycle) {
        const backupLifecycleEntries: readonly ClaimLifecycleEntry[] =
          rollback.claimLifecycle.state === "file" && rollback.claimLifecycle.backupPart
            ? decodeClaimLifecycle(
                await readPrivateFile(
                  paths.rollbackFile(tx.txId, rollback.claimLifecycle.backupPart),
                  { maxBytes: MAX_CLAIM_LIFECYCLE_BYTES, privateMode: true },
                ),
              ).entries
            : [];
        const isLifecycleExcluded = (claimId: string) =>
          claimIdHandleHashes(claimId).some((h) => effectiveRollbackExcl.sourceHandleHashes.has(h));
        const nextLifecycleMap = new Map<string, ClaimLifecycleEntry>();
        for (const [cid, entry] of preRecoveryLiveLifecycle) {
          if (allTxAddedIds.has(cid)) continue;
          if (isLifecycleExcluded(cid)) continue;
          nextLifecycleMap.set(cid, entry);
        }
        for (const entry of backupLifecycleEntries) {
          if (isLifecycleExcluded(entry.claimId)) continue;
          if (!nextLifecycleMap.has(entry.claimId)) {
            nextLifecycleMap.set(entry.claimId, entry);
          }
        }
        const keptLifecycle = Array.from(nextLifecycleMap.values()).slice(
          0,
          PAVRA_MEMORY_CLAIMS_TOTAL_MAX,
        );
        if (keptLifecycle.length === 0) {
          await NodeFSP.rm(paths.claimLifecycleFile, { force: true });
        } else {
          await replacePrivateFile(
            paths.claimLifecycleFile,
            encodeClaimLifecycle({
              version: 1,
              bindingId: binding.id,
              entries: keptLifecycle,
            }) + "\n",
            { syncDir: true },
          );
        }
      }
      if (rollback?.derivedFiles) {
        for (const fileSpec of rollback.derivedFiles) {
          const targetPath =
            fileSpec.state === "file"
              ? await ensureHomeRelParentDirs(homeDir, fileSpec.relPath)
              : NodePath.join(homeDir, ...fileSpec.relPath.split("/").filter(Boolean));
          if (
            (privacySuperseded || hasAnyLiveExclusions) &&
            fileSpec.state === "file" &&
            fileSpec.backupPart
          ) {
            const rawBackup = await readPrivateFile(
              paths.rollbackFile(tx.txId, fileSpec.backupPart),
              {
                maxBytes: 512 * 1024,
                privateMode: true,
              },
            );
            const filtered = filterExcludedMemoryLines(rawBackup, effectiveRollbackExcl);
            if (filtered.removedCount > 0) {
              await replacePrivateFile(targetPath, filtered.content, { syncDir: true });
            } else {
              await restoreFromBackupUnlocked(paths, tx.txId, targetPath, fileSpec, 512 * 1024);
            }
          } else {
            await restoreFromBackupUnlocked(paths, tx.txId, targetPath, fileSpec, 512 * 1024);
          }
        }
      }
      let preScrubLiveDiskRev: string | undefined;
      let scrubbedLiveDiskRev: string | undefined;
      if (
        rollbackOnly &&
        rollback?.memory &&
        disk !== null &&
        disk.revision === tx.manifest.currentRevision
      ) {
        const memoryPath = NodePath.join(homeDir, "MEMORY.md");
        if (
          (privacySuperseded || hasAnyLiveExclusions) &&
          rollback.memory.state === "file" &&
          rollback.memory.backupPart
        ) {
          const rawBackup = await readPrivateFile(
            paths.rollbackFile(tx.txId, rollback.memory.backupPart),
            { maxBytes: PAVRA_MEMORY_CHARS * 4 + 4096, privateMode: true },
          );
          const filtered = filterExcludedMemoryLines(rawBackup, effectiveRollbackExcl);
          if (filtered.removedCount > 0) {
            for (const line of rawBackup.split(/\r\n?|\n/u)) {
              if (
                line.trim() &&
                filterExcludedMemoryLines(line, effectiveRollbackExcl).removedCount > 0
              ) {
                addTermVariants(scrubSummaryTerms, line);
              }
            }
            await replacePrivateFile(memoryPath, filtered.content, { syncDir: true });
            preScrubLiveDiskRev = sha256Hex(rawBackup);
            scrubbedLiveDiskRev = sha256Hex(filtered.content);
          } else {
            await restoreFromBackupUnlocked(
              paths,
              tx.txId,
              memoryPath,
              rollback.memory,
              PAVRA_MEMORY_CHARS * 4 + 4096,
            );
          }
        } else {
          await restoreFromBackupUnlocked(
            paths,
            tx.txId,
            memoryPath,
            rollback.memory,
            PAVRA_MEMORY_CHARS * 4 + 4096,
          );
        }
        disk = await readDiskMemory(binding).catch(() => disk);
      }
      // Even after a pre-publication crash or an interrupted legacy Forget (where exclusionEpoch
      // was not bumped yet), scrub any excluded lines from Pavra-owned live MEMORY.md whenever any
      // binding exclusion exists (preserving external user edits and doing zero disk writes when clean).
      const isOwnedRollbackDiskMemory =
        disk !== null &&
        (disk.revision === tx.expectedBaseRevision ||
          disk.revision === tx.manifest.currentRevision ||
          (currentManifest !== null && disk.revision === currentManifest.currentRevision));
      if (hasAnyLiveExclusions && disk !== null && isOwnedRollbackDiskMemory) {
        const filteredLive = filterExcludedMemoryLines(disk.content, effectiveRollbackExcl);
        if (filteredLive.removedCount > 0) {
          preScrubLiveDiskRev = disk.revision;
          for (const line of disk.content.split(/\r\n?|\n/u)) {
            if (
              line.trim() &&
              filterExcludedMemoryLines(line, effectiveRollbackExcl).removedCount > 0
            ) {
              addTermVariants(scrubSummaryTerms, line);
            }
          }
          const memoryPath = NodePath.join(homeDir, "MEMORY.md");
          await replacePrivateFile(memoryPath, filteredLive.content, { syncDir: true });
          const nextLiveRev = sha256Hex(filteredLive.content);
          scrubbedLiveDiskRev = nextLiveRev;
          disk = { content: filteredLive.content, revision: nextLiveRev };
        }
      }
      if (rollbackOnly && currentManifest !== null) {
        const txNowMs = tx.nowIso ? Date.parse(tx.nowIso) : Number.NaN;
        const preTxVersionIds = new Set([
          ...(tx.preTxVersionIds ?? []),
          ...tx.manifest.versions
            .filter((v) => v.versionId !== tx.versionId)
            .map((v) => v.versionId),
        ]);
        const spuriousImports = currentManifest.versions.filter(
          (v) =>
            v.actor === "import" &&
            !preTxVersionIds.has(v.versionId) &&
            v.revision === tx.manifest.currentRevision &&
            v.revision !== tx.expectedBaseRevision &&
            (!Number.isFinite(txNowMs) || Date.parse(v.createdAt) >= txNowMs - 5_000),
        );
        if (spuriousImports.length > 0) {
          const spuriousIds = new Set(spuriousImports.map((v) => v.versionId));
          const cleanedVersions = currentManifest.versions.filter(
            (v) => !spuriousIds.has(v.versionId),
          );
          const currentDiskRev = disk?.revision ?? tx.expectedBaseRevision;
          const nextCurrentRevision =
            currentManifest.currentRevision === tx.manifest.currentRevision
              ? currentDiskRev
              : currentManifest.currentRevision;
          const nextActiveVersionId =
            currentManifest.activeVersionId && spuriousIds.has(currentManifest.activeVersionId)
              ? (cleanedVersions.find((v) => v.revision === nextCurrentRevision)?.versionId ?? null)
              : currentManifest.activeVersionId;
          await writeManifestUnlocked({
            ...currentManifest,
            activeVersionId: nextActiveVersionId,
            currentRevision: nextCurrentRevision,
            versions: cleanedVersions,
          });
          for (const id of spuriousIds) {
            await NodeFSP.rm(paths.versionFile(id), { force: true }).catch(() => {});
          }
        }
      }
      if (tx.versionId) {
        const isReferenced =
          currentManifest?.versions.some((v) => v.versionId === tx.versionId) ?? false;
        if (!isReferenced) {
          await NodeFSP.rm(paths.versionFile(tx.versionId), { force: true }).catch(() => {});
        }
      }
      // Scrub retained historical version snapshots, summaries, dreaming summary, and pending
      // conflicts whenever any live exclusion applies (no-op when already clean!), so interrupted
      // legacy Forgets and v2.16.0 downgrade readers cannot recover forgotten plaintext!
      if (hasAnyLiveExclusions) {
        const latestForScrub = await readManifestRaw(binding.id);
        if (latestForScrub) {
          const liveRevOverride =
            scrubbedLiveDiskRev !== undefined &&
            preScrubLiveDiskRev !== undefined &&
            latestForScrub.currentRevision === preScrubLiveDiskRev
              ? scrubbedLiveDiskRev
              : undefined;
          await scrubHistoricalVersionsUnlocked({
            bindingId: binding.id,
            binding,
            manifest: latestForScrub,
            exclusions: effectiveRollbackExcl,
            scrubSummaryTerms: Array.from(scrubSummaryTerms),
            ...(liveRevOverride !== undefined ? { liveMemoryRevision: liveRevOverride } : {}),
          });
        }
      }
      // Clean up any uncommitted external conflict payload files staged by this rolled-back tx
      // so forgotten plaintext never lingers on disk after privacy-triggered rollback!
      const referencedConflictIds = new Set(
        (currentManifest?.pendingConflicts ?? []).map((c) => c.conflictId),
      );
      const stagedConflictIds = new Set<string>([
        ...(tx.externalConflictPayloads ?? []).map((p) => p.conflictId),
        ...tx.manifest.pendingConflicts
          .filter((c) => c.payloadExternal === true)
          .map((c) => c.conflictId),
      ]);
      for (const cid of stagedConflictIds) {
        if (!referencedConflictIds.has(cid)) {
          await NodeFSP.rm(paths.conflictFile(cid), { force: true }).catch(() => {});
        }
      }
    }
    const removedPending = await NodeFSP.rm(txFilePath, { force: true })
      .then(() => true)
      .catch(() => false);
    if (removedPending) {
      await cleanupRollbackFilesUnlocked(paths, tx.txId).catch(() => {});
    }
    return true;
  }

  async function recoverPendingTxUnlocked(binding: Binding): Promise<void> {
    let paths: ReturnType<typeof memoryStatePaths>;
    try {
      paths = await ensureMemoryDirectoryChain(stateDir, binding.id, false);
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      throw cause;
    }
    const handledV2 = await recoverSinglePendingTxFileUnlocked(
      binding,
      paths,
      paths.pendingTxV2File,
    );
    const handledV1 = await recoverSinglePendingTxFileUnlocked(binding, paths, paths.pendingTxFile);
    if (!handledV2 && !handledV1) {
      await cleanupRollbackFilesUnlocked(paths).catch(() => {});
    }
  }

  async function reconcileLiveExclusionsUnlocked(binding: Binding): Promise<void> {
    const existingExclStore = await readExclusions(binding.id);
    const baseExcl = buildExclusionLookup(existingExclStore, binding.threadId);
    const hasBaseExcl =
      baseExcl.contentHashes.size > 0 ||
      (baseExcl.legacyContentHashes?.size ?? 0) > 0 ||
      baseExcl.sourceHandleHashes.size > 0;
    const bindingScopeKey = `binding:${binding.id}`;
    const hasSideExcl = existingExclStore.exclusions.some((e) => e.scopeKey !== bindingScopeKey);
    if (!hasBaseExcl && !hasSideExcl) return;

    const paths = await ensureMemoryDirectoryChain(stateDir, binding.id, false).catch((cause) =>
      isMissingFileError(cause) ? null : Promise.reject(cause),
    );
    if (!paths) return;

    const addTermVariants = (target: Set<string>, raw: string | undefined) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      target.add(trimmed);
      const withoutComment = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
      if (withoutComment) target.add(withoutComment);
      const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
      if (strippedBullet) target.add(strippedBullet);
      const reflectionBody = strippedBullet
        .replace(
          /^\((?:fact|event|correction|preference|boundary)\/(?:user|observed)(?:\/(?:active|superseded|expired|forgotten))?\)\s+/u,
          "",
        )
        .trim();
      if (reflectionBody) target.add(reflectionBody);
    };

    if (hasBaseExcl) {
      const preClaimsRaw = await readPrivateFile(paths.claimsFile, {
        maxBytes: MAX_CLAIMS_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const preClaimsOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? null : Promise.reject(cause),
      );
      const preClaimsPrimary = preClaimsRaw !== null ? decodeClaims(preClaimsRaw) : null;
      const preClaims: MemoryClaimsStore | null =
        preClaimsPrimary !== null || (preClaimsOverflow && preClaimsOverflow.claims.length > 0)
          ? {
              version: 1,
              bindingId: preClaimsPrimary?.bindingId ?? preClaimsOverflow!.bindingId,
              claims: [...(preClaimsPrimary?.claims ?? []), ...(preClaimsOverflow?.claims ?? [])],
            }
          : null;
      const preMetaMap = await readClaimMetaRaw(binding.id);

      const augmentedContentHashes = new Set(baseExcl.contentHashes);
      const augmentedHandleHashes = new Set(baseExcl.sourceHandleHashes);
      const scrubSummaryTerms = new Set<string>();
      let grew = true;
      while (grew) {
        grew = false;
        const currentLookup: ExclusionLookup = {
          contentHashes: augmentedContentHashes,
          ...(baseExcl.legacyContentHashes
            ? { legacyContentHashes: baseExcl.legacyContentHashes }
            : {}),
          sourceHandleHashes: augmentedHandleHashes,
        };
        const addContentHash = (h: string | undefined) => {
          if (h && !augmentedContentHashes.has(h)) {
            augmentedContentHashes.add(h);
            grew = true;
          }
        };
        const addHandleHash = (h: string | undefined) => {
          if (h && !augmentedHandleHashes.has(h)) {
            augmentedHandleHashes.add(h);
            grew = true;
          }
        };
        for (const claim of preClaims?.claims ?? []) {
          if (!isClaimExcluded(claim, currentLookup)) continue;
          for (const ch of claimIdHandleHashes(claim.claimId)) addHandleHash(ch);
          addTermVariants(scrubSummaryTerms, claim.text);
          for (const h of fingerprintMemoryContentCandidates(claim.text)) addContentHash(h);
          if (claim.memoryLine) {
            addTermVariants(scrubSummaryTerms, claim.memoryLine);
            for (const h of fingerprintMemoryContentCandidates(claim.memoryLine)) addContentHash(h);
          }
          if (claim.quote) {
            addTermVariants(scrubSummaryTerms, claim.quote);
            for (const h of fingerprintMemoryContentCandidates(claim.quote)) addContentHash(h);
          }
        }
        for (const entry of preMetaMap.values()) {
          const claimHandleHashes = claimIdHandleHashes(entry.claimId);
          const matched =
            claimHandleHashes.some((h) => augmentedHandleHashes.has(h)) ||
            (entry.textHash !== undefined && augmentedContentHashes.has(entry.textHash)) ||
            (entry.bulletTextHash !== undefined &&
              augmentedContentHashes.has(entry.bulletTextHash)) ||
            (entry.memoryLine !== undefined &&
              matchesExcludedContentHash(
                entry.memoryLine,
                augmentedContentHashes,
                baseExcl.legacyContentHashes,
              ));
          if (!matched) continue;
          for (const ch of claimHandleHashes) addHandleHash(ch);
          addContentHash(entry.textHash);
          addContentHash(entry.bulletTextHash);
          if (entry.memoryLine) {
            addTermVariants(scrubSummaryTerms, entry.memoryLine);
            for (const h of fingerprintMemoryContentCandidates(entry.memoryLine)) addContentHash(h);
          }
        }
      }

      const effectiveExcl: ExclusionLookup = {
        contentHashes: augmentedContentHashes,
        ...(baseExcl.legacyContentHashes
          ? { legacyContentHashes: baseExcl.legacyContentHashes }
          : {}),
        sourceHandleHashes: augmentedHandleHashes,
      };

      const newlyDiscoveredContentHashes = Array.from(augmentedContentHashes).filter(
        (h) => !baseExcl.contentHashes.has(h),
      );
      const newlyDiscoveredHandleHashes = Array.from(augmentedHandleHashes).filter(
        (h) => !baseExcl.sourceHandleHashes.has(h),
      );
      if (newlyDiscoveredContentHashes.length > 0 || newlyDiscoveredHandleHashes.length > 0) {
        const nowPersistIso = DateTime.formatIso(DateTime.nowUnsafe());
        const bindingScope = `binding:${binding.id}`;
        const existingHashSet = new Set(
          existingExclStore.exclusions
            .filter((e) => e.scopeKey === bindingScope && e.contentHash)
            .map((e) => e.contentHash!),
        );
        const existingHandleSet = new Set(
          existingExclStore.exclusions
            .filter((e) => e.scopeKey === bindingScope && e.sourceHandleHash)
            .map((e) => e.sourceHandleHash!),
        );
        const toAppend: MemoryExclusionEntry[] = [];
        for (const h of newlyDiscoveredContentHashes) {
          if (existingHashSet.has(h)) continue;
          existingHashSet.add(h);
          toAppend.push({
            id: NodeCrypto.randomUUID(),
            scopeKey: bindingScope,
            contentHash: h,
            normalizedV2: true,
            createdAt: nowPersistIso,
          });
        }
        for (const hh of newlyDiscoveredHandleHashes) {
          if (existingHandleSet.has(hh)) continue;
          existingHandleSet.add(hh);
          toAppend.push({
            id: NodeCrypto.randomUUID(),
            scopeKey: bindingScope,
            sourceHandleHash: hh,
            createdAt: nowPersistIso,
          });
        }
        if (toAppend.length > 0) {
          const allProtectedContentHashes = new Set<string>(augmentedContentHashes);
          for (const e of existingExclStore.exclusions) {
            if (e.scopeKey === bindingScope && e.contentHash) {
              allProtectedContentHashes.add(e.contentHash);
            }
          }
          const { mainEncoded, overflowEncoded } = await prepareExclusionsPayloadsUnlocked(
            {
              version: 1,
              bindingId: binding.id,
              exclusions: [...existingExclStore.exclusions, ...toAppend],
            },
            {
              extraProtectedContentHashes: allProtectedContentHashes,
              allowRecoveryOverflow: true,
            },
          );
          await replacePrivateFile(paths.exclusionsFile, mainEncoded, { syncDir: true });
          if (overflowEncoded !== null) {
            await replacePrivateFile(paths.exclusionsOverflowFile, overflowEncoded, {
              syncDir: true,
            });
          } else {
            await NodeFSP.rm(paths.exclusionsOverflowFile, { force: true }).catch(() => {});
          }
        }
      }

      const latestManifest = await readManifestRaw(binding.id);
      let preScrubDiskRev: string | undefined;
      let scrubbedLiveDiskRev: string | undefined;
      if (latestManifest !== null) {
        try {
          const disk = await readDiskMemory(binding);
          if (disk.revision === latestManifest.currentRevision) {
            const filteredLive = filterExcludedMemoryLines(disk.content, effectiveExcl);
            if (filteredLive.removedCount > 0) {
              preScrubDiskRev = disk.revision;
              for (const line of disk.content.split(/\r\n?|\n/u)) {
                if (
                  line.trim() &&
                  filterExcludedMemoryLines(line, effectiveExcl).removedCount > 0
                ) {
                  addTermVariants(scrubSummaryTerms, line);
                }
              }
              const memoryPath = NodePath.join(home.directory(binding), "MEMORY.md");
              await replacePrivateFile(memoryPath, filteredLive.content, { syncDir: true });
              scrubbedLiveDiskRev = sha256Hex(filteredLive.content);
            }
          }
        } catch (cause) {
          if (!(isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(binding)))) {
            throw cause;
          }
        }
      }

      // Complete historical snapshot & summary scrubbing BEFORE removing claims/claim-meta so
      // an interrupted detail/manifest write retains plaintext associations on retry.
      if (latestManifest) {
        const liveRevOverride =
          scrubbedLiveDiskRev !== undefined &&
          preScrubDiskRev !== undefined &&
          latestManifest.currentRevision === preScrubDiskRev
            ? scrubbedLiveDiskRev
            : undefined;
        await scrubHistoricalVersionsUnlocked({
          bindingId: binding.id,
          binding,
          manifest: latestManifest,
          exclusions: effectiveExcl,
          scrubSummaryTerms: Array.from(scrubSummaryTerms),
          ...(liveRevOverride !== undefined ? { liveMemoryRevision: liveRevOverride } : {}),
        });
      }

      if (
        preClaims !== null &&
        preClaims.bindingId === binding.id &&
        preClaims.claims.some((c) => isClaimExcluded(c, effectiveExcl))
      ) {
        const keptClaims = preClaims.claims.filter((c) => !isClaimExcluded(c, effectiveExcl));
        await writeClaimsUnlocked({ ...preClaims, claims: keptClaims }, { skipMetaWrite: true });
      }
      // Prune orphaned or excluded `claim-lifecycle.json` entries (for example after a v2.18.1
      // downgrade server ran Forget on a primary claim without knowing about `claim-lifecycle.json`).
      const existingLifecycle = await readClaimLifecycleRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? new Map<string, ClaimLifecycleEntry>() : Promise.reject(cause),
      );
      if (existingLifecycle.size > 0) {
        const survivingClaimsPrimaryRaw = await readPrivateFile(paths.claimsFile, {
          maxBytes: MAX_CLAIMS_BYTES,
          privateMode: true,
        }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
        const survivingClaimsOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
          isMissingFileError(cause) ? null : Promise.reject(cause),
        );
        const survivingPrimary =
          survivingClaimsPrimaryRaw !== null ? decodeClaims(survivingClaimsPrimaryRaw) : null;
        const survivingClaimIds = new Set<string>([
          ...(survivingPrimary?.claims ?? []).map((c) => c.claimId),
          ...(survivingClaimsOverflow?.claims ?? []).map((c) => c.claimId),
        ]);
        const keptLifecycleEntries: ClaimLifecycleEntry[] = [];
        let prunedLifecycle = false;
        for (const entry of existingLifecycle.values()) {
          const excludedByHandle = claimIdHandleHashes(entry.claimId).some((h) =>
            effectiveExcl.sourceHandleHashes.has(h),
          );
          if (!survivingClaimIds.has(entry.claimId) || excludedByHandle) {
            prunedLifecycle = true;
            continue;
          }
          keptLifecycleEntries.push(entry);
        }
        if (prunedLifecycle) {
          if (keptLifecycleEntries.length === 0) {
            await NodeFSP.rm(paths.claimLifecycleFile, { force: true });
          } else {
            await replacePrivateFile(
              paths.claimLifecycleFile,
              encodeClaimLifecycle({
                version: 1,
                bindingId: binding.id,
                entries: keptLifecycleEntries,
              }) + "\n",
              { syncDir: true },
            );
          }
        }
      }
      if (preMetaMap.size > 0) {
        const isMetaExcluded = (entry: ClaimMetaEntry) =>
          claimIdHandleHashes(entry.claimId).some((h) => effectiveExcl.sourceHandleHashes.has(h)) ||
          (entry.textHash !== undefined && effectiveExcl.contentHashes.has(entry.textHash)) ||
          (entry.bulletTextHash !== undefined &&
            effectiveExcl.contentHashes.has(entry.bulletTextHash)) ||
          (entry.memoryLine !== undefined &&
            matchesExcludedContentHash(
              entry.memoryLine,
              effectiveExcl.contentHashes,
              effectiveExcl.legacyContentHashes,
            ));
        let removedMeta = false;
        const keptMeta: ClaimMetaEntry[] = [];
        for (const entry of preMetaMap.values()) {
          if (isMetaExcluded(entry)) {
            removedMeta = true;
            continue;
          }
          keptMeta.push(entry);
        }
        if (removedMeta) {
          if (keptMeta.length === 0) {
            await NodeFSP.rm(paths.claimMetaFile, { force: true });
          } else {
            await replacePrivateFile(
              paths.claimMetaFile,
              encodeClaimMeta({ version: 1, bindingId: binding.id, entries: keptMeta }) + "\n",
              { syncDir: true },
            );
          }
        }
      }
    }

    // Origin-aware reconciliation for side-chat exclusions (`thread:<sideId>`): strip any
    // origin-excluded side claims, orphan MEMORY.md/dreams/daily/historical version lines, and
    // origin-excluded pending conflicts WITHOUT touching main `exclusions.json` or bumping
    // `manifest.exclusionEpoch`.
    if (hasSideExcl) {
      const nowIso = DateTime.formatIso(DateTime.nowUnsafe());
      const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const sideClaimExcluded = buildClaimExclusionFilter(existingExclStore, binding.threadId);
      const sideConflictExcluded = buildConflictExclusionFilter(
        existingExclStore,
        binding.threadId,
      );
      const liveClaimsRaw = await readPrivateFile(paths.claimsFile, {
        maxBytes: MAX_CLAIMS_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const liveClaimsOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? null : Promise.reject(cause),
      );
      const liveClaimsPrimary = liveClaimsRaw !== null ? decodeClaims(liveClaimsRaw) : null;
      const liveClaims: MemoryClaimsStore | null =
        liveClaimsPrimary !== null || (liveClaimsOverflow && liveClaimsOverflow.claims.length > 0)
          ? {
              version: 1,
              bindingId: liveClaimsPrimary?.bindingId ?? liveClaimsOverflow!.bindingId,
              claims: [...(liveClaimsPrimary?.claims ?? []), ...(liveClaimsOverflow?.claims ?? [])],
            }
          : null;
      const originExcludedClaims =
        liveClaims !== null && liveClaims.bindingId === binding.id
          ? liveClaims.claims.filter((c) => sideClaimExcluded(c))
          : [];

      if (originExcludedClaims.length > 0 && liveClaims !== null) {
        const originOrphanLookup = buildOriginExcludedClaimLookup({
          claims: liveClaims.claims,
          exclusionsStore: existingExclStore,
          callerThreadId: binding.threadId,
          nowMs,
        });
        const removeIds = new Set(originExcludedClaims.map((c) => c.claimId));
        const removeIdsLower = new Set(originExcludedClaims.map((c) => c.claimId.toLowerCase()));
        const keptClaims = liveClaims.claims.filter((c) => !removeIds.has(c.claimId));
        const activeKeptKeys = new Set<string>();
        for (const k of keptClaims) {
          if (!isClaimEffective(k, nowMs)) continue;
          const k1 = normalizeMemoryBulletKey(k.text);
          if (k1) activeKeptKeys.add(k1);
          if (k.memoryLine) {
            const k2 = normalizeMemoryBulletKey(k.memoryLine);
            if (k2) activeKeptKeys.add(k2);
          }
        }
        const originScrubTerms = new Set<string>();
        for (const rc of originExcludedClaims) {
          for (const cand of [rc.memoryLine, formatCanonicalMemoryBullet(rc.text), rc.text]) {
            if (!cand) continue;
            const key = normalizeMemoryBulletKey(cand);
            if (key && !activeKeptKeys.has(key)) addTermVariants(originScrubTerms, cand);
          }
        }

        const homeDir = home.directory(binding);
        const sideManifest = await readManifestRaw(binding.id);
        let allOriginScrubsSucceeded = true;
        let preSideDiskRev: string | undefined;
        let scrubbedSideDiskRev: string | undefined;
        if (
          originOrphanLookup.contentHashes.size > 0 ||
          originOrphanLookup.sourceHandleHashes.size > 0
        ) {
          try {
            const disk = await readDiskMemory(binding);
            // Always scrub orphan side-excluded lines from live MEMORY.md — even when
            // `disk.revision !== sideManifest.currentRevision` (externally drifted) — while
            // preserving `manifest.currentRevision` whenever drift was already present so
            // uncommitted external user edits are still detected and imported on next Main save.
            const filteredLive = filterExcludedMemoryLines(disk.content, originOrphanLookup);
            if (filteredLive.removedCount > 0) {
              preSideDiskRev = disk.revision;
              for (const line of disk.content.split(/\r\n?|\n/u)) {
                if (
                  line.trim() &&
                  filterExcludedMemoryLines(line, originOrphanLookup).removedCount > 0
                ) {
                  addTermVariants(originScrubTerms, line);
                }
              }
              await replacePrivateFile(NodePath.join(homeDir, "MEMORY.md"), filteredLive.content, {
                syncDir: true,
              });
              scrubbedSideDiskRev = sha256Hex(filteredLive.content);
            }
          } catch (cause) {
            if (isMissingFileError(cause)) {
              // MEMORY.md missing; nothing to scrub.
            } else if (
              isAssistantFileError(cause) &&
              (await isOversizedRegularMemoryFile(binding))
            ) {
              // Cannot physically scrub an oversized external MEMORY.md; retain the origin-excluded
              // side claims so read-time origin filtering continues hiding the forgotten content.
              allOriginScrubsSucceeded = false;
            } else {
              throw cause;
            }
          }
        }

        // Scrub dreams/*.md (skipping alignment/derived/ALIGNMENT_SYNTHESIS.md which is rebuilt below).
        if (
          originOrphanLookup.contentHashes.size > 0 ||
          originOrphanLookup.sourceHandleHashes.size > 0
        ) {
          const walkAndScrubDreams = async (dirPath: string, relPrefix: string, depth: number) => {
            if (depth > 4) return;
            let entries: NodeFS.Dirent<string>[];
            try {
              entries = await NodeFSP.readdir(dirPath, {
                withFileTypes: true,
                encoding: "utf8",
              });
            } catch (cause) {
              if (isMissingFileError(cause)) return;
              allOriginScrubsSucceeded = false;
              return;
            }
            for (const ent of entries) {
              if (ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
              const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
              const full = NodePath.join(dirPath, ent.name);
              if (ent.isDirectory()) {
                await walkAndScrubDreams(full, rel, depth + 1);
                continue;
              }
              if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".md")) continue;
              if (rel === "alignment/derived/ALIGNMENT_SYNTHESIS.md") continue;
              let rawDream: string | null = null;
              try {
                rawDream = await readPrivateFile(full, { maxBytes: 128 * 1024 });
              } catch (cause) {
                if (!isMissingFileError(cause)) allOriginScrubsSucceeded = false;
                continue;
              }
              if (!rawDream) continue;
              const filteredDream = filterExcludedMemoryLines(rawDream, originOrphanLookup);
              if (filteredDream.removedCount > 0) {
                const hasBody = filteredDream.content
                  .split(/\r\n?|\n/u)
                  .some((l) => l.trim().length > 0 && !/^#\s+Dreaming\b/iu.test(l.trim()));
                try {
                  if (!filteredDream.content.trim() || !hasBody) {
                    await NodeFSP.rm(full, { force: true });
                  } else {
                    await replacePrivateFile(full, filteredDream.content, { syncDir: true });
                  }
                } catch {
                  allOriginScrubsSucceeded = false;
                }
              }
            }
          };
          await walkAndScrubDreams(NodePath.join(homeDir, "dreams"), "", 0);

          // Scrub main daily logs referencing `claim:<removedClaimId>`.
          const dailyDir = NodePath.join(homeDir, "memory");
          let dailyEntries: NodeFS.Dirent<string>[] = [];
          try {
            dailyEntries = await NodeFSP.readdir(dailyDir, {
              withFileTypes: true,
              encoding: "utf8",
            });
          } catch (cause) {
            if (!isMissingFileError(cause)) allOriginScrubsSucceeded = false;
          }
          for (const ent of dailyEntries) {
            if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.toLowerCase().endsWith(".md")) {
              continue;
            }
            const full = NodePath.join(dailyDir, ent.name);
            let rawDaily: string | null = null;
            try {
              rawDaily = await readPrivateFile(full, { maxBytes: 128 * 1024 });
            } catch (cause) {
              if (!isMissingFileError(cause)) allOriginScrubsSucceeded = false;
              continue;
            }
            if (!rawDaily) continue;
            const tokens = splitLinesPreservingTerminators(rawDaily);
            const keptTokens = tokens.filter((tok) => {
              for (const m of tok.text.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
                if (removeIdsLower.has(m[1]!.toLowerCase())) return false;
              }
              return true;
            });
            if (keptTokens.length !== tokens.length) {
              const nextDaily = keptTokens.map((t) => t.text + t.eol).join("");
              try {
                if (!nextDaily.trim()) {
                  await NodeFSP.rm(full, { force: true });
                } else {
                  await replacePrivateFile(full, nextDaily, { syncDir: true });
                }
              } catch {
                allOriginScrubsSucceeded = false;
              }
            }
          }
        }

        // Scrub historical versions & manifest summaries BEFORE deleting claims.
        if (sideManifest) {
          const liveRevOverride =
            scrubbedSideDiskRev !== undefined &&
            preSideDiskRev !== undefined &&
            sideManifest.currentRevision === preSideDiskRev
              ? scrubbedSideDiskRev
              : undefined;
          await scrubHistoricalVersionsUnlocked({
            bindingId: binding.id,
            binding,
            manifest: sideManifest,
            exclusions: originOrphanLookup,
            scrubSummaryTerms: Array.from(originScrubTerms),
            skipConflictPurge: true,
            ...(liveRevOverride !== undefined ? { liveMemoryRevision: liveRevOverride } : {}),
          });
        }

        const mainLookupForSynth = buildExclusionLookup(existingExclStore, binding.threadId);
        const sideLifecycleForSynth = await readClaimLifecycleRaw(binding.id).catch(
          () => new Map<string, ClaimLifecycleEntry>(),
        );
        const rankedDurable = keptClaims
          .filter(
            (c) =>
              isClaimEffective(c, nowMs) &&
              !isClaimExcluded(c, mainLookupForSynth) &&
              !sideClaimExcluded(c) &&
              (c.kind === "preference" || c.kind === "boundary" || c.kind === "correction"),
          )
          .map((c) => ({
            claim: c,
            score: computeEffectiveClaimSalience(c, sideLifecycleForSynth.get(c.claimId), nowMs),
          }))
          .sort(
            (a, b) =>
              b.score - a.score || Date.parse(b.claim.updatedAt) - Date.parse(a.claim.updatedAt),
          );
        const seenSynthKeys = new Set<string>();
        const durableLines: string[] = [];
        for (const { claim } of rankedDurable) {
          const bullet = formatCanonicalMemoryBullet(claim.text);
          const key = normalizeMemoryBulletKey(bullet);
          if (!key || seenSynthKeys.has(key)) continue;
          seenSynthKeys.add(key);
          durableLines.push(bullet);
          if (durableLines.length >= 24) break;
        }
        try {
          await rebuildAlignmentSynthesis({
            stateDir,
            binding,
            nowIso,
            synthesisLines: durableLines,
          });
        } catch {
          allOriginScrubsSucceeded = false;
        }

        if (allOriginScrubsSucceeded) {
          await writeClaimsUnlocked(
            { ...liveClaims, claims: keptClaims },
            { purgeClaimMetaIds: removeIds },
          );
        }
      }

      // Also purge any pending conflicts whose origin scope excludes them.
      const manifestForSideConflicts = await readManifestRaw(binding.id);
      if (manifestForSideConflicts && manifestForSideConflicts.pendingConflicts.length > 0) {
        const hydrated = await hydrateConflicts(
          binding.id,
          manifestForSideConflicts.pendingConflicts,
        );
        const excludedIds = new Set(
          hydrated.filter((c) => sideConflictExcluded(c)).map((c) => c.conflictId),
        );
        if (excludedIds.size > 0) {
          const keptConflicts = manifestForSideConflicts.pendingConflicts.filter(
            (c) => !excludedIds.has(c.conflictId),
          );
          await writeManifestUnlocked({
            ...manifestForSideConflicts,
            pendingConflicts: keptConflicts,
          });
          for (const cid of excludedIds) {
            await NodeFSP.rm(paths.conflictFile(cid), { force: true }).catch(() => {});
          }
        }
      }
      // Also prune orphaned `claim-lifecycle.json` entries after side-chat Forget reconciliation.
      const sideExistingLifecycle = await readClaimLifecycleRaw(binding.id).catch((cause) =>
        isMissingFileError(cause) ? new Map<string, ClaimLifecycleEntry>() : Promise.reject(cause),
      );
      if (sideExistingLifecycle.size > 0) {
        const survPrimaryRaw = await readPrivateFile(paths.claimsFile, {
          maxBytes: MAX_CLAIMS_BYTES,
          privateMode: true,
        }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
        const survOverflow = await readClaimsOverflowRaw(binding.id).catch((cause) =>
          isMissingFileError(cause) ? null : Promise.reject(cause),
        );
        const survPrimary = survPrimaryRaw !== null ? decodeClaims(survPrimaryRaw) : null;
        const survIds = new Set<string>([
          ...(survPrimary?.claims ?? []).map((c) => c.claimId),
          ...(survOverflow?.claims ?? []).map((c) => c.claimId),
        ]);
        const keptSideLife = Array.from(sideExistingLifecycle.values()).filter((entry) =>
          survIds.has(entry.claimId),
        );
        if (keptSideLife.length !== sideExistingLifecycle.size) {
          if (keptSideLife.length === 0) {
            await NodeFSP.rm(paths.claimLifecycleFile, { force: true });
          } else {
            await replacePrivateFile(
              paths.claimLifecycleFile,
              encodeClaimLifecycle({
                version: 1,
                bindingId: binding.id,
                entries: keptSideLife,
              }) + "\n",
              { syncDir: true },
            );
          }
        }
      }
    }
  }

  async function recoverPendingOnly(binding: Binding): Promise<void> {
    return withBindingMemoryLock(stateDir, binding.id, async () => {
      try {
        const paths = await ensureMemoryDirectoryChain(stateDir, binding.id, false);
        await cleanupTmpInDir(paths.dir).catch(() => {});
        await cleanupTmpInDir(paths.versionsDir).catch(() => {});
        await cleanupTmpInDir(paths.conflictsDir).catch(() => {});
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
      await recoverPendingTxUnlocked(binding);
      const existingAfterPending = await readManifestRaw(binding.id);
      if (existingAfterPending) {
        await syncDriftedVersionSummariesUnlocked(binding, existingAfterPending);
      }
      await reconcileLiveExclusionsUnlocked(binding);
      const manifestForPrune = await readManifestRawWithHash(binding.id);
      const keptVersionIds = new Set(
        (manifestForPrune?.manifest.versions ?? []).map((v) => v.versionId),
      );
      await pruneOldVersions(binding.id, keptVersionIds);
      await pruneOldConflicts(
        binding.id,
        manifestForPrune?.externalConflictIds ?? new Set<string>(),
      );
    });
  }

  async function isOversizedRegularMemoryFile(binding: Binding): Promise<boolean> {
    try {
      const memPath = NodePath.join(home.directory(binding), "MEMORY.md");
      const stat = await NodeFSP.lstat(memPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false;
      if (stat.size > PAVRA_MEMORY_CHARS * 4) return true;
      const raw = await readPrivateFile(memPath, { maxBytes: PAVRA_MEMORY_CHARS * 4 });
      return (
        raw.length > PAVRA_MEMORY_CHARS ||
        raw.trimEnd().split(/\r\n?|\n/u).length > PAVRA_MEMORY_LINES
      );
    } catch {
      return false;
    }
  }

  async function recover(binding: Binding, nowIso: string): Promise<MemoryManifest> {
    return withBindingMemoryLock(stateDir, binding.id, async () => {
      try {
        const paths = await ensureMemoryDirectoryChain(stateDir, binding.id, false);
        await cleanupTmpInDir(paths.dir).catch(() => {});
        await cleanupTmpInDir(paths.versionsDir).catch(() => {});
        await cleanupTmpInDir(paths.conflictsDir).catch(() => {});
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
      try {
        return await reconcileWithDiskUnlocked(binding, nowIso);
      } catch (cause) {
        // An externally overgrown regular MEMORY.md must stay read-only rather than breaking
        // cold-start Identity listing or unrelated standing-file inspection!
        if (isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(binding))) {
          return (await readManifestRaw(binding.id)) ?? defaultManifest(binding.id, sha256Hex(""));
        }
        throw cause;
      }
    });
  }

  async function syncDriftedVersionSummariesUnlocked(
    binding: Binding,
    manifest: MemoryManifest,
  ): Promise<MemoryManifest> {
    if (manifest.versions.length === 0) return manifest;
    let changed = false;
    let nextCurrentRevision = manifest.currentRevision;
    let diskRevForActive: string | null | undefined;
    const nextVersions: PavraMemoryVersionSummary[] = [];
    for (const summary of manifest.versions) {
      const detail = await readVersionRaw(binding.id, summary.versionId);
      if (!detail) {
        nextVersions.push(summary);
        continue;
      }
      const actualRev = sha256Hex(detail.content);
      const actualLines = countMemoryLines(detail.content);
      const actualChars = detail.content.length;
      const syncedSummary =
        summary.summary === REDACTED_SNAPSHOT_SUMMARY ? REDACTED_SNAPSHOT_SUMMARY : detail.summary;
      if (
        summary.revision !== actualRev ||
        summary.lineCount !== actualLines ||
        summary.charCount !== actualChars ||
        summary.summary !== syncedSummary
      ) {
        changed = true;
        if (
          manifest.activeVersionId === summary.versionId &&
          summary.revision !== actualRev &&
          nextCurrentRevision === summary.revision
        ) {
          if (diskRevForActive === undefined) {
            diskRevForActive = await readDiskMemory(binding)
              .then((d) => d.revision)
              .catch(() => null);
          }
          if (diskRevForActive === actualRev) {
            nextCurrentRevision = actualRev;
          }
        }
        nextVersions.push({
          ...summary,
          revision: actualRev,
          summary: syncedSummary,
          lineCount: actualLines,
          charCount: actualChars,
        });
      } else {
        if (manifest.activeVersionId === summary.versionId && nextCurrentRevision !== actualRev) {
          if (diskRevForActive === undefined) {
            diskRevForActive = await readDiskMemory(binding)
              .then((d) => d.revision)
              .catch(() => null);
          }
          if (diskRevForActive === actualRev) {
            changed = true;
            nextCurrentRevision = actualRev;
          }
        }
        nextVersions.push(summary);
      }
    }
    if (!changed) return manifest;
    const nextManifest: MemoryManifest = {
      ...manifest,
      currentRevision: nextCurrentRevision,
      versions: nextVersions,
    };
    await writeManifestUnlocked(nextManifest);
    return nextManifest;
  }

  async function reconcileWithDiskUnlocked(
    binding: Binding,
    nowIso: string,
  ): Promise<MemoryManifest> {
    // Always complete any staged Dreaming transaction and reconcile any v2.16.0 Forget exclusions
    // before reconciling or mutating MEMORY.md so legacy saves and direct reads stay consistent.
    await recoverPendingTxUnlocked(binding);
    const preSyncManifest = await readManifestRaw(binding.id);
    if (preSyncManifest) {
      await syncDriftedVersionSummariesUnlocked(binding, preSyncManifest);
    }
    await reconcileLiveExclusionsUnlocked(binding);
    const manifestForPrune = await readManifestRawWithHash(binding.id);
    const keptVersionIds = new Set(
      (manifestForPrune?.manifest.versions ?? []).map((v) => v.versionId),
    );
    await pruneOldVersions(binding.id, keptVersionIds);
    await pruneOldConflicts(binding.id, manifestForPrune?.externalConflictIds ?? new Set<string>());
    const disk = await readDiskMemory(binding);
    const existing = await readManifestRaw(binding.id);
    const exclusionsStore = await readExclusions(binding.id);
    const exclusionLookup = buildExclusionLookup(exclusionsStore);
    if (
      existing &&
      existing.currentRevision === disk.revision &&
      (existing.versions.length > 0 || disk.content.length === 0)
    ) {
      return existing;
    }
    // Enforce exclusion tombstones and secret redaction on external disk edits BEFORE importing
    // so external edits (e.g. file tools) can NEVER resurrect forgotten content into MEMORY.md!
    const redactedExternal = redactMemorySecrets(disk.content);
    const filteredExternal = filterExcludedMemoryLines(redactedExternal.text, exclusionLookup);
    const effectiveContent = filteredExternal.content;
    let effectiveRevision = disk.revision;
    if (effectiveContent !== disk.content) {
      const memoryPath = NodePath.join(home.directory(binding), "MEMORY.md");
      await replacePrivateFile(memoryPath, effectiveContent, { syncDir: true });
      effectiveRevision = sha256Hex(effectiveContent);
      if (
        existing &&
        existing.currentRevision === effectiveRevision &&
        (existing.versions.length > 0 || effectiveContent.length === 0)
      ) {
        return existing;
      }
    }

    if (!existing) {
      if (!effectiveContent) {
        return defaultManifest(binding.id, effectiveRevision);
      }
      const versionId = NodeCrypto.randomUUID();
      const summary: PavraMemoryVersionSummary = {
        versionId,
        revision: effectiveRevision,
        createdAt: nowIso,
        actor: "import",
        summary: "Imported existing MEMORY.md",
        lineCount: countMemoryLines(effectiveContent),
        charCount: effectiveContent.length,
      };
      const detail: PavraMemoryVersionDetail = { ...summary, content: effectiveContent };
      await writeVersionSnapshotUnlocked(binding.id, detail);
      const manifest: MemoryManifest = {
        ...defaultManifest(binding.id, effectiveRevision),
        activeVersionId: versionId,
        versions: [summary],
      };
      await writeManifestUnlocked(manifest);
      return manifest;
    }
    if (
      existing.currentRevision === effectiveRevision &&
      (existing.versions.length > 0 || effectiveContent.length === 0)
    ) {
      return existing;
    }
    // External edit (for example via agent file tools): capture it as an immutable version
    // so history stays continuous and subsequent optimistic baseRevision checks match disk.
    const versionId = NodeCrypto.randomUUID();
    const summary: PavraMemoryVersionSummary = {
      versionId,
      revision: effectiveRevision,
      createdAt: nowIso,
      actor: "import",
      summary:
        existing.versions.length === 0
          ? "Imported existing MEMORY.md"
          : "Captured external MEMORY.md edit",
      lineCount: countMemoryLines(effectiveContent),
      charCount: effectiveContent.length,
    };
    await writeVersionSnapshotUnlocked(binding.id, { ...summary, content: effectiveContent });
    const versions = [summary, ...existing.versions].slice(0, PAVRA_MEMORY_VERSIONS_MAX);
    const updated: MemoryManifest = {
      ...existing,
      activeVersionId: versionId,
      currentRevision: effectiveRevision,
      versions,
    };
    await writeManifestUnlocked(updated);
    await pruneOldVersions(binding.id, new Set(versions.map((v) => v.versionId)));
    return updated;
  }

  async function reconcileWithDisk(binding: Binding, nowIso: string): Promise<MemoryManifest> {
    return withBindingMemoryLock(stateDir, binding.id, () =>
      reconcileWithDiskUnlocked(binding, nowIso),
    );
  }

  async function readClaimMetaRaw(bindingId: string): Promise<ReadonlyMap<string, ClaimMetaEntry>> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.claimMetaFile, {
        maxBytes: MAX_CLAIM_META_BYTES,
        privateMode: true,
      });
      const parsed = decodeClaimMeta(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Claim metadata belongs to another binding." });
      }
      return new Map(parsed.entries.map((entry) => [entry.claimId, entry] as const));
    } catch (cause) {
      if (isMissingFileError(cause)) return new Map();
      throw cause;
    }
  }

  async function readClaimMetaEntries(bindingId: string): Promise<readonly ClaimMetaEntry[]> {
    const map = await readClaimMetaRaw(bindingId);
    return Array.from(map.values());
  }

  async function readClaimsOverflowRaw(bindingId: string): Promise<MemoryClaimsOverflowStore> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.claimsOverflowFile, {
        maxBytes: MAX_CLAIMS_OVERFLOW_BYTES,
        privateMode: true,
      });
      const parsed = decodeClaimsOverflow(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({
          message: "Overflow memory claims belong to another binding.",
        });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return { version: 1, bindingId, claims: [] };
      throw cause;
    }
  }

  async function readClaimLifecycleRaw(
    bindingId: string,
  ): Promise<Map<string, ClaimLifecycleEntry>> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.claimLifecycleFile, {
        maxBytes: MAX_CLAIM_LIFECYCLE_BYTES,
        privateMode: true,
      });
      const parsed = decodeClaimLifecycle(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({
          message: "Claim lifecycle metadata belongs to another binding.",
        });
      }
      return new Map(parsed.entries.map((entry) => [entry.claimId, entry] as const));
    } catch (cause) {
      if (isMissingFileError(cause)) return new Map();
      throw cause;
    }
  }

  async function readClaimLifecycle(
    bindingId: string,
  ): Promise<ReadonlyMap<string, ClaimLifecycleEntry>> {
    return readClaimLifecycleRaw(bindingId);
  }

  function enrichClaimsWithMeta(
    claims: readonly PavraMemoryClaim[],
    metaByClaimId: ReadonlyMap<string, ClaimMetaEntry>,
  ): readonly PavraMemoryClaim[] {
    if (metaByClaimId.size === 0) return claims;
    return claims.map((claim) => {
      const meta = metaByClaimId.get(claim.claimId);
      if (!meta) return claim;
      return {
        ...claim,
        ...(claim.memoryLine === undefined && meta.memoryLine !== undefined
          ? { memoryLine: meta.memoryLine }
          : {}),
        ...(claim.validUntil === undefined && meta.validUntil !== undefined
          ? { validUntil: meta.validUntil }
          : {}),
      };
    });
  }

  async function readClaims(bindingId: string): Promise<MemoryClaimsStore> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.claimsFile, {
        maxBytes: MAX_CLAIMS_BYTES,
        privateMode: true,
      });
      const parsed = decodeClaims(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Memory claims belong to another binding." });
      }
      const metaByClaimId = await readClaimMetaRaw(bindingId);
      return {
        ...parsed,
        claims: enrichClaimsWithMeta(parsed.claims, metaByClaimId),
      };
    } catch (cause) {
      if (isMissingFileError(cause)) {
        // Still validate claim-meta.json fail-closed if present and corrupt!
        await readClaimMetaRaw(bindingId);
        return { version: 1, bindingId, claims: [] };
      }
      throw cause;
    }
  }

  async function readAllClaims(bindingId: string): Promise<
    MemoryClaimsStore & {
      readonly primaryCount: number;
      readonly overflowCount: number;
    }
  > {
    const [primary, overflow, metaByClaimId] = await Promise.all([
      readClaims(bindingId),
      readClaimsOverflowRaw(bindingId),
      readClaimMetaRaw(bindingId),
    ]);
    if (overflow.claims.length === 0) {
      return {
        ...primary,
        primaryCount: primary.claims.length,
        overflowCount: 0,
      };
    }
    const primaryIds = new Set(primary.claims.map((c) => c.claimId));
    const dedupedOverflow = enrichClaimsWithMeta(
      overflow.claims.filter((c) => !primaryIds.has(c.claimId)),
      metaByClaimId,
    );
    const merged = [...primary.claims, ...dedupedOverflow].slice(0, PAVRA_MEMORY_CLAIMS_TOTAL_MAX);
    return {
      version: 1,
      bindingId,
      claims: merged,
      primaryCount: primary.claims.length,
      overflowCount: Math.max(0, merged.length - primary.claims.length),
    };
  }

  async function prepareClaimsAndMetaUnlocked(
    store: MemoryClaimsStore,
    options?: {
      readonly purgeClaimMetaIds?: ReadonlySet<string>;
      readonly extraMetaEntries?: readonly ClaimMetaEntry[];
      readonly lifecycleUpdates?: readonly ClaimLifecycleEntry[];
      readonly rankBySalience?: boolean;
      readonly nowMs?: number;
      readonly reserveClaimsAnchorBytes?: number;
      readonly projectedMemoryContent?: string;
      readonly projectedThreadId?: ThreadId;
      readonly projectedDailyEntries?: readonly PendingDailyEntry[];
      readonly projectedReflectionLines?: readonly string[];
      readonly projectedSynthesisLines?: readonly string[];
    },
  ): Promise<{
    readonly paths: ReturnType<typeof memoryStatePaths>;
    readonly primaryClaims: readonly PavraMemoryClaim[];
    readonly overflowClaims: readonly PavraMemoryClaim[];
    readonly encoded: string;
    readonly encodedOverflow: string | null;
    readonly encodedLifecycle: string | null;
    readonly encodedMeta: string | null;
  }> {
    const paths = await ensureMemoryDirectoryChain(stateDir, store.bindingId, true, ["versions"]);
    const existingLifecycle = await readClaimLifecycleRaw(store.bindingId).catch((cause) => {
      if (isMissingFileError(cause)) return new Map<string, ClaimLifecycleEntry>();
      throw cause;
    });
    const mergedLifecycle = new Map<string, ClaimLifecycleEntry>(existingLifecycle);
    for (const upd of options?.lifecycleUpdates ?? []) {
      mergedLifecycle.set(upd.claimId, upd);
    }
    const nowMs =
      options?.nowMs !== undefined && Number.isFinite(options.nowMs)
        ? options.nowMs
        : DateTime.toEpochMillis(DateTime.nowUnsafe());

    const shouldRank =
      options?.rankBySalience === true || store.claims.length > PAVRA_MEMORY_CLAIMS_MAX;
    let primaryClaims: readonly PavraMemoryClaim[];
    let overflowClaims: readonly PavraMemoryClaim[];
    let evictedClaims: readonly PavraMemoryClaim[];
    if (shouldRank) {
      const ranked = rankClaimsForStorage(store.claims, mergedLifecycle, nowMs);
      primaryClaims = ranked.primary;
      overflowClaims = ranked.overflow;
      evictedClaims = ranked.evicted;
    } else {
      primaryClaims = store.claims.slice(0, PAVRA_MEMORY_CLAIMS_MAX);
      overflowClaims = [];
      evictedClaims = [];
    }

    const boundedPrimary: MemoryClaimsStore = {
      ...store,
      claims: primaryClaims,
    };
    const encoded = encodeClaims(boundedPrimary) + "\n";
    if (
      Buffer.byteLength(encoded, "utf8") + (options?.reserveClaimsAnchorBytes ?? 0) >
      MAX_CLAIMS_BYTES
    ) {
      throw new AssistantFileError({ message: "Memory claims store exceeds size limit." });
    }

    const encodedOverflow =
      overflowClaims.length > 0
        ? encodeClaimsOverflow({
            version: 1,
            bindingId: store.bindingId,
            claims: overflowClaims,
          }) + "\n"
        : null;
    if (
      encodedOverflow !== null &&
      Buffer.byteLength(encodedOverflow, "utf8") > MAX_CLAIMS_OVERFLOW_BYTES
    ) {
      throw new AssistantFileError({
        message: "Overflow memory claims store exceeds size limit.",
      });
    }

    const keptClaimsAll = [...primaryClaims, ...overflowClaims];
    const purgeLower =
      options?.purgeClaimMetaIds && options.purgeClaimMetaIds.size > 0
        ? new Set(Array.from(options.purgeClaimMetaIds, (id) => id.toLowerCase()))
        : null;

    // Synchronize claim-lifecycle.json with kept primary + overflow claims, creating baseline
    // lifecycle entries for claims that carry updates or when lifecycle tracking is active.
    const nextLifecycleEntries: ClaimLifecycleEntry[] = [];
    const hasLifecycleUpdates =
      (options?.lifecycleUpdates?.length ?? 0) > 0 ||
      existingLifecycle.size > 0 ||
      overflowClaims.length > 0;
    if (hasLifecycleUpdates) {
      for (const claim of keptClaimsAll) {
        if (purgeLower?.has(claim.claimId.toLowerCase())) continue;
        const existingEntry = mergedLifecycle.get(claim.claimId);
        if (existingEntry) {
          nextLifecycleEntries.push(existingEntry);
        } else {
          nextLifecycleEntries.push({
            claimId: claim.claimId,
            firstSeen: claim.createdAt,
            reinforcedAt: claim.updatedAt,
            reinforcementCount: Math.max(1, claim.evidenceHandles.length),
          });
        }
      }
    }
    const encodedLifecycle =
      nextLifecycleEntries.length > 0
        ? encodeClaimLifecycle({
            version: 1,
            bindingId: store.bindingId,
            entries: nextLifecycleEntries.slice(0, PAVRA_MEMORY_CLAIMS_TOTAL_MAX),
          }) + "\n"
        : null;
    if (
      encodedLifecycle !== null &&
      Buffer.byteLength(encodedLifecycle, "utf8") > MAX_CLAIM_LIFECYCLE_BYTES
    ) {
      throw new AssistantFileError({
        message: "Claim lifecycle store exceeds size limit.",
      });
    }

    // Prepare and validate `claim-meta.json` BEFORE writing `claims.json` (and before staging a
    // Dreaming transaction) so size/count limits NEVER leave `pending-tx.json` stuck or
    // `claims.json` and `claim-meta.json` out of sync!
    const existingMeta = await readClaimMetaRaw(store.bindingId).catch((cause) => {
      if (isMissingFileError(cause)) return new Map<string, ClaimMetaEntry>();
      throw cause;
    });
    const nextMetaMap = new Map<string, ClaimMetaEntry>();
    for (const claim of keptClaimsAll) {
      if (purgeLower?.has(claim.claimId.toLowerCase())) continue;
      const prior = existingMeta.get(claim.claimId);
      const memoryLine = claim.memoryLine ?? prior?.memoryLine;
      const validUntil = claim.validUntil ?? prior?.validUntil;
      const expired = claim.status === "expired" || prior?.expired === true;
      if (memoryLine !== undefined || validUntil !== undefined || expired) {
        const textHashes = fingerprintMemoryContentCandidates(claim.text);
        nextMetaMap.set(claim.claimId, {
          claimId: claim.claimId,
          ...(memoryLine !== undefined ? { memoryLine } : {}),
          ...(validUntil !== undefined ? { validUntil } : {}),
          textHash: textHashes[0]!,
          ...(textHashes.length > 1 ? { bulletTextHash: textHashes[1]! } : {}),
          ...(expired ? { expired: true } : {}),
        });
      }
    }
    // Also preserve evicted claims past the 2,000-claim total cap AND previously persisted
    // timed/expired claims in `claim-meta.json` until explicitly purged by Forget!
    for (const claim of evictedClaims) {
      if (purgeLower?.has(claim.claimId.toLowerCase())) continue;
      if (claim.validUntil !== undefined || claim.status === "expired") {
        const textHashes = fingerprintMemoryContentCandidates(claim.text);
        nextMetaMap.set(claim.claimId, {
          claimId: claim.claimId,
          ...(claim.memoryLine !== undefined ? { memoryLine: claim.memoryLine } : {}),
          ...(claim.validUntil !== undefined ? { validUntil: claim.validUntil } : {}),
          textHash: textHashes[0]!,
          ...(textHashes.length > 1 ? { bulletTextHash: textHashes[1]! } : {}),
          ...(claim.status === "expired" ? { expired: true } : {}),
        });
      }
    }
    const boundedClaims = keptClaimsAll;
    for (const meta of options?.extraMetaEntries ?? []) {
      if (nextMetaMap.has(meta.claimId)) continue;
      if (purgeLower?.has(meta.claimId.toLowerCase())) continue;
      if (meta.validUntil !== undefined || meta.expired === true) {
        nextMetaMap.set(meta.claimId, meta);
      }
    }
    for (const [claimId, meta] of existingMeta) {
      if (nextMetaMap.has(claimId)) continue;
      if (purgeLower?.has(claimId.toLowerCase())) continue;
      if (meta.validUntil !== undefined || meta.expired === true) {
        nextMetaMap.set(claimId, meta);
      }
    }
    const allMetaEntries = Array.from(nextMetaMap.values());
    const encodeMeta = (entries: readonly ClaimMetaEntry[]): string | null =>
      entries.length > 0
        ? encodeClaimMeta({
            version: 1,
            bindingId: store.bindingId,
            entries,
          }) + "\n"
        : null;

    let encodedMeta =
      allMetaEntries.length <= MAX_CLAIM_META_ENTRIES ? encodeMeta(allMetaEntries) : null;
    const needsCompaction =
      allMetaEntries.length > MAX_CLAIM_META_ENTRIES ||
      (encodedMeta !== null && Buffer.byteLength(encodedMeta, "utf8") > MAX_CLAIM_META_BYTES);

    if (needsCompaction) {
      // Protect EVERY expired/timed claim whose linked copy still exists on disk in MEMORY.md,
      // ALIGNMENT_SYNTHESIS.md, nightly reflections, or daily memory logs; prioritize active +
      // standing-file entries first, then daily-backed entries, then compact unbacked history
      // strictly within BOTH MAX_CLAIM_META_ENTRIES and MAX_CLAIM_META_BYTES.
      const standingDiskHashes = new Set<string>();
      const standingDiskClaimIds = new Set<string>();
      const dailyDiskHashes = new Set<string>();
      const dailyDiskClaimIds = new Set<string>();
      const scanDiskText = (text: string, hashTarget: Set<string>, idTarget: Set<string>) => {
        for (const rawLine of text.split(/\r\n?|\n/u)) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          const addHashes = (val: string) => {
            for (const h of fingerprintMemoryContentCandidates(val)) hashTarget.add(h);
          };
          addHashes(trimmed);
          const stripped = trimmed.replace(/\s*<!--[^>]*-->\s*$/u, "").trim();
          if (stripped && stripped !== trimmed) {
            addHashes(stripped);
          }
          const bulletStripped = stripped
            .replace(/^(?:[-*+•]\s+|\d+[.)]\s+)(?:\[\d{2}:\d{2}:\d{2}\]\s+)?(?:\([^)]+\)\s+)?/u, "")
            .trim();
          if (bulletStripped && bulletStripped !== stripped) {
            addHashes(bulletStripped);
          }
          for (const dailyCore of extractDailyCoreCandidates(bulletStripped)) {
            if (dailyCore !== bulletStripped) {
              addHashes(dailyCore);
            }
          }
          for (const match of trimmed.matchAll(/claim:([0-9a-f-]{36})/giu)) {
            idTarget.add(match[1]!.toLowerCase());
          }
        }
      };
      const assistantDir = NodePath.join(stateDir, "pavra", "assistants", store.bindingId);
      const standingFilesToScan: string[] = [];
      if (options?.projectedMemoryContent === undefined) {
        standingFilesToScan.push(NodePath.join(assistantDir, "MEMORY.md"));
      }
      if (options?.projectedSynthesisLines === undefined) {
        standingFilesToScan.push(
          NodePath.join(assistantDir, "dreams", "alignment", "derived", "ALIGNMENT_SYNTHESIS.md"),
        );
      }
      for (const dreamsSubdir of [
        NodePath.join(assistantDir, "dreams"),
        NodePath.join(assistantDir, "dreams", "reflections"),
      ]) {
        try {
          const reflEntries = await NodeFSP.readdir(dreamsSubdir, { withFileTypes: true });
          for (const ent of reflEntries) {
            if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
              standingFilesToScan.push(NodePath.join(dreamsSubdir, ent.name));
            }
          }
        } catch {
          // Ignore missing dreams/ directory safely.
        }
      }
      for (const filePath of standingFilesToScan) {
        try {
          const text = await readPrivateFile(filePath, { maxBytes: 256 * 1024 });
          scanDiskText(text, standingDiskHashes, standingDiskClaimIds);
        } catch {
          // Ignore missing or oversized file safely.
        }
      }
      // Also protect explicit `claim:<uuid>` references inside custom Library notes under
      // assistantDir so compaction at the 16,384 cap never drops Library-only expiry metadata.
      const scanLibraryClaimIds = async (dirPath: string, depth: number): Promise<void> => {
        if (depth > 6) return;
        const entries = await NodeFSP.readdir(dirPath, {
          withFileTypes: true,
          encoding: "utf8",
        }).catch(() => null);
        if (!entries) return;
        for (const ent of entries) {
          if (ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
          const lower = ent.name.toLowerCase();
          if (depth === 0 && lower === "memory.md") {
            continue;
          }
          const full = NodePath.join(dirPath, ent.name);
          if (ent.isDirectory()) {
            await scanLibraryClaimIds(full, depth + 1);
          } else if (ent.isFile()) {
            try {
              const st = await NodeFSP.lstat(full);
              if (
                !st.isFile() ||
                st.isSymbolicLink() ||
                st.size <= 0 ||
                st.size > 2 * 1024 * 1024
              ) {
                continue;
              }
              const buf = await NodeFSP.readFile(full);
              if (buf.includes(0)) continue;
              const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
              for (const match of text.matchAll(/\bclaim:([0-9a-f-]{36})\b/giu)) {
                standingDiskClaimIds.add(match[1]!.toLowerCase());
              }
            } catch {
              // Skip binary or unreadable files safely during compaction scan.
            }
          }
        }
      };
      await scanLibraryClaimIds(assistantDir, 0);
      if (options?.projectedMemoryContent !== undefined) {
        scanDiskText(options.projectedMemoryContent, standingDiskHashes, standingDiskClaimIds);
      }
      if (options?.projectedReflectionLines && options.projectedReflectionLines.length > 0) {
        scanDiskText(
          options.projectedReflectionLines.join("\n"),
          standingDiskHashes,
          standingDiskClaimIds,
        );
      }
      if (
        options?.projectedSynthesisLines !== undefined &&
        options.projectedSynthesisLines.length > 0
      ) {
        scanDiskText(
          options.projectedSynthesisLines.join("\n"),
          standingDiskHashes,
          standingDiskClaimIds,
        );
      }
      const dailyFilesToScan: string[] = [];
      try {
        const memEntries = await NodeFSP.readdir(NodePath.join(assistantDir, "memory"), {
          withFileTypes: true,
        });
        for (const ent of memEntries) {
          if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
            dailyFilesToScan.push(NodePath.join(assistantDir, "memory", ent.name));
          }
        }
      } catch {
        // Ignore missing memory/ directory safely.
      }
      for (const filePath of dailyFilesToScan) {
        try {
          const text = await readPrivateFile(filePath, { maxBytes: 256 * 1024 });
          scanDiskText(text, dailyDiskHashes, dailyDiskClaimIds);
        } catch {
          // Ignore missing or oversized file safely.
        }
      }
      if (options?.projectedDailyEntries && options.projectedDailyEntries.length > 0) {
        const projectedThreadId = (options.projectedThreadId ?? store.bindingId) as ThreadId;
        const projectedDailyText = options.projectedDailyEntries
          .map(
            (e) =>
              formatDailyMemoryLine({
                threadId: projectedThreadId,
                observedAt: e.observedAt,
                speaker: e.speaker,
                kind: e.kind,
                text: e.text,
                ...(e.quote ? { quote: e.quote } : {}),
                handleKey: e.handleKey,
                ...(e.claimId ? { claimId: e.claimId } : {}),
                ...(e.entryId ? { entryId: e.entryId } : {}),
              }).line,
          )
          .join("\n");
        scanDiskText(projectedDailyText, dailyDiskHashes, dailyDiskClaimIds);
      }
      const activeClaimIds = new Set(boundedClaims.map((c) => c.claimId));
      const tier1Standing: ClaimMetaEntry[] = [];
      const tier2Daily: ClaimMetaEntry[] = [];
      const tier3Rest: ClaimMetaEntry[] = [];
      for (const entry of allMetaEntries) {
        const idLower = entry.claimId.toLowerCase();
        const lineHashes =
          entry.memoryLine !== undefined
            ? fingerprintMemoryContentCandidates(entry.memoryLine)
            : [];
        const isStandingBacked =
          standingDiskClaimIds.has(idLower) ||
          lineHashes.some((h) => standingDiskHashes.has(h)) ||
          (entry.textHash !== undefined && standingDiskHashes.has(entry.textHash)) ||
          (entry.bulletTextHash !== undefined && standingDiskHashes.has(entry.bulletTextHash));
        const isDailyBacked =
          dailyDiskClaimIds.has(idLower) ||
          lineHashes.some((h) => dailyDiskHashes.has(h)) ||
          (entry.textHash !== undefined && dailyDiskHashes.has(entry.textHash)) ||
          (entry.bulletTextHash !== undefined && dailyDiskHashes.has(entry.bulletTextHash));
        if (activeClaimIds.has(entry.claimId) || isStandingBacked) {
          tier1Standing.push(entry);
        } else if (isDailyBacked) {
          tier2Daily.push(entry);
        } else {
          tier3Rest.push(entry);
        }
      }
      const requiredBacked = [...tier1Standing, ...tier2Daily];
      if (requiredBacked.length > MAX_CLAIM_META_ENTRIES) {
        throw new AssistantFileError({ message: "Claim metadata store exceeds size limit." });
      }
      const encodedRequired = encodeMeta(requiredBacked);
      if (
        encodedRequired !== null &&
        Buffer.byteLength(encodedRequired, "utf8") > MAX_CLAIM_META_BYTES
      ) {
        throw new AssistantFileError({ message: "Claim metadata store exceeds size limit." });
      }
      const packed: ClaimMetaEntry[] = [...requiredBacked];
      let usedBytes =
        encodedRequired !== null
          ? Buffer.byteLength(encodedRequired, "utf8")
          : Buffer.byteLength(
              JSON.stringify({ version: 1, bindingId: store.bindingId, entries: [] }) + "\n",
              "utf8",
            );
      // Pack unbacked historical entries (tier3Rest) only while BOTH count and byte limits hold.
      for (const entry of tier3Rest) {
        if (packed.length >= MAX_CLAIM_META_ENTRIES) break;
        const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
        if (usedBytes + entryBytes > MAX_CLAIM_META_BYTES) break;
        packed.push(entry);
        usedBytes += entryBytes;
      }
      let candidateEncoded = encodeMeta(packed);
      while (
        candidateEncoded !== null &&
        Buffer.byteLength(candidateEncoded, "utf8") > MAX_CLAIM_META_BYTES &&
        packed.length > requiredBacked.length
      ) {
        packed.pop();
        candidateEncoded = encodeMeta(packed);
      }
      encodedMeta = candidateEncoded;
    }
    if (encodedMeta !== null && Buffer.byteLength(encodedMeta, "utf8") > MAX_CLAIM_META_BYTES) {
      throw new AssistantFileError({ message: "Claim metadata store exceeds size limit." });
    }
    return {
      paths,
      primaryClaims,
      overflowClaims,
      encoded,
      encodedOverflow,
      encodedLifecycle,
      encodedMeta,
    };
  }

  async function writeClaimsUnlocked(
    store: MemoryClaimsStore,
    options?: {
      readonly purgeClaimMetaIds?: ReadonlySet<string>;
      readonly extraMetaEntries?: readonly ClaimMetaEntry[];
      readonly lifecycleUpdates?: readonly ClaimLifecycleEntry[];
      readonly rankBySalience?: boolean;
      readonly nowMs?: number;
      readonly skipMetaWrite?: boolean;
      readonly skipOverflowWrite?: boolean;
      readonly skipLifecycleWrite?: boolean;
    },
  ): Promise<void> {
    return withBindingRevocationWrite(stateDir, store.bindingId, async () => {
      const { paths, encoded, encodedOverflow, encodedLifecycle, encodedMeta } =
        await prepareClaimsAndMetaUnlocked(store, options);
      if (!options?.skipMetaWrite) {
        if (encodedMeta !== null) {
          await replacePrivateFile(paths.claimMetaFile, encodedMeta, { syncDir: true });
        } else {
          await NodeFSP.rm(paths.claimMetaFile, { force: true });
        }
      }
      if (!options?.skipLifecycleWrite) {
        if (encodedLifecycle !== null) {
          await replacePrivateFile(paths.claimLifecycleFile, encodedLifecycle, { syncDir: true });
        } else {
          await NodeFSP.rm(paths.claimLifecycleFile, { force: true });
        }
      }
      if (!options?.skipOverflowWrite) {
        if (encodedOverflow !== null) {
          await replacePrivateFile(paths.claimsOverflowFile, encodedOverflow, { syncDir: true });
        } else {
          await NodeFSP.rm(paths.claimsOverflowFile, { force: true });
        }
      }
      await replacePrivateFile(paths.claimsFile, encoded, { syncDir: true });
    });
  }

  async function writeClaims(
    store: MemoryClaimsStore,
    options?: {
      readonly purgeClaimMetaIds?: ReadonlySet<string>;
      readonly lifecycleUpdates?: readonly ClaimLifecycleEntry[];
      readonly rankBySalience?: boolean;
      readonly nowMs?: number;
    },
  ): Promise<void> {
    return withBindingMemoryLock(stateDir, store.bindingId, () =>
      writeClaimsUnlocked(store, options),
    );
  }

  async function writeAllClaims(
    store: MemoryClaimsStore,
    options?: {
      readonly purgeClaimMetaIds?: ReadonlySet<string>;
      readonly lifecycleUpdates?: readonly ClaimLifecycleEntry[];
      readonly nowMs?: number;
    },
  ): Promise<void> {
    return withBindingMemoryLock(stateDir, store.bindingId, () =>
      writeClaimsUnlocked(store, { ...options, rankBySalience: true }),
    );
  }

  async function readMainExclusionsRaw(bindingId: string): Promise<MemoryExclusionsStore> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.exclusionsFile, {
        maxBytes: MAX_EXCLUSIONS_BYTES,
        privateMode: true,
      });
      const parsed = decodeExclusions(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Memory exclusions belong to another binding." });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return { version: 1, bindingId, exclusions: [] };
      throw cause;
    }
  }

  async function readSideExclusionsRaw(bindingId: string): Promise<SideMemoryExclusionsStore> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.sideExclusionsFile, {
        maxBytes: MAX_EXCLUSIONS_BYTES,
        privateMode: true,
      });
      const parsed = decodeSideExclusions(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({
          message: "Side memory exclusions belong to another binding.",
        });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause))
        return { version: 1, bindingId, sideEpochs: [], exclusions: [] };
      throw cause;
    }
  }

  async function readSideExclusionIndicator(
    bindingId: string,
    sideThreadId: string,
  ): Promise<number> {
    const side = await readSideExclusionsRaw(bindingId);
    const entry = side.sideEpochs?.find((row) => row.threadId === sideThreadId);
    return entry?.epoch ?? 0;
  }

  async function readMainExclusionsOverflowRaw(bindingId: string): Promise<MemoryExclusionsStore> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.exclusionsOverflowFile, {
        maxBytes: MAX_EXCLUSIONS_BYTES,
        privateMode: true,
      });
      const parsed = decodeExclusions(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({
          message: "Overflow memory exclusions belong to another binding.",
        });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return { version: 1, bindingId, exclusions: [] };
      throw cause;
    }
  }

  async function readExclusions(bindingId: string): Promise<MemoryExclusionsStore> {
    const [main, overflow, side] = await Promise.all([
      readMainExclusionsRaw(bindingId),
      readMainExclusionsOverflowRaw(bindingId),
      readSideExclusionsRaw(bindingId),
    ]);
    return {
      version: 1,
      bindingId,
      exclusions: [...main.exclusions, ...overflow.exclusions, ...side.exclusions],
    };
  }

  function dedupeScopedExclusions(
    entries: readonly MemoryExclusionEntry[],
  ): MemoryExclusionEntry[] {
    const seenContentByScope = new Map<string, Set<string>>();
    const seenHandlesByScope = new Map<string, Set<string>>();
    const deduped: MemoryExclusionEntry[] = [];
    for (const entry of entries) {
      let seenContent = seenContentByScope.get(entry.scopeKey);
      if (!seenContent) {
        seenContent = new Set<string>();
        seenContentByScope.set(entry.scopeKey, seenContent);
      }
      let seenHandles = seenHandlesByScope.get(entry.scopeKey);
      if (!seenHandles) {
        seenHandles = new Set<string>();
        seenHandlesByScope.set(entry.scopeKey, seenHandles);
      }
      const keyC = entry.contentHash;
      const keyH = entry.sourceHandleHash;
      if (keyC && seenContent.has(keyC) && (!keyH || seenHandles.has(keyH))) continue;
      if (keyH && seenHandles.has(keyH) && (!keyC || seenContent.has(keyC))) continue;
      if (keyC) seenContent.add(keyC);
      if (keyH) seenHandles.add(keyH);
      deduped.push(entry);
    }
    return deduped;
  }

  function computeNextTotalSideEpochBumps(
    current: SideMemoryExclusionsStore,
    bumpThreadIds: readonly string[] | undefined,
  ): number {
    const existingSum = (current.sideEpochs ?? []).reduce((acc, entry) => acc + entry.epoch, 0);
    const baseline = Math.max(current.totalSideEpochBumps ?? 0, existingSum);
    if (!bumpThreadIds || bumpThreadIds.length === 0) return baseline;
    const uniqueCount = new Set(bumpThreadIds.filter((id) => id.length > 0)).size;
    return baseline + uniqueCount;
  }

  function applySideEpochBumps(
    existingEpochs: SideMemoryExclusionsStore["sideEpochs"],
    bumpThreadIds: readonly string[] | undefined,
  ): SideMemoryExclusionsStore["sideEpochs"] {
    if (!bumpThreadIds || bumpThreadIds.length === 0) {
      return existingEpochs && existingEpochs.length > 0 ? existingEpochs : undefined;
    }
    const nextEpochs = [...(existingEpochs ?? [])];
    const seen = new Set<string>();
    for (const sideThreadId of bumpThreadIds) {
      if (!sideThreadId || seen.has(sideThreadId)) continue;
      seen.add(sideThreadId);
      const idx = nextEpochs.findIndex((entry) => entry.threadId === sideThreadId);
      const nextEpoch = idx >= 0 ? nextEpochs[idx]!.epoch + 1 : 1;
      if (idx >= 0) {
        nextEpochs[idx] = { threadId: sideThreadId, epoch: nextEpoch };
      } else {
        nextEpochs.unshift({ threadId: sideThreadId, epoch: nextEpoch });
      }
    }
    const sliced = nextEpochs.slice(0, 1024);
    return sliced.length > 0 ? sliced : undefined;
  }

  async function prepareExclusionsPayloadsUnlocked(
    store: MemoryExclusionsStore,
    options?: {
      readonly extraProtectedContentHashes?: ReadonlySet<string>;
      readonly allowRecoveryOverflow?: boolean;
      readonly sideOnly?: boolean;
      readonly bumpSideEpochThreadIds?: readonly string[];
    },
  ): Promise<{
    readonly mainPayload: MemoryExclusionsStore;
    readonly mainEncoded: string;
    readonly overflowEncoded: string | null;
    readonly sidePayload: SideMemoryExclusionsStore;
    readonly sideEncoded: string;
    readonly hasSideData: boolean;
  }> {
    const bindingScope = `binding:${store.bindingId}`;
    const mainRaw: MemoryExclusionEntry[] = [];
    const sideRaw: MemoryExclusionEntry[] = [];
    for (const entry of store.exclusions) {
      if (entry.scopeKey === bindingScope) {
        mainRaw.push(entry);
      } else {
        sideRaw.push(entry);
      }
    }

    let finalMain = options?.sideOnly === true ? [] : dedupeScopedExclusions(mainRaw);
    let finalOverflow: MemoryExclusionEntry[] = [];
    if (options?.sideOnly !== true && finalMain.length > MAX_EXCLUSIONS) {
      // Compute ALL matching hashes present in retained versions (including bullet/numbered/legacy
      // variants, reflection bodies, daily quotes, and version summaries) plus any explicit
      // recovery-discovered linked hashes so compaction NEVER drops rollback protection!
      const protectedContentHashes = new Set<string>(options?.extraProtectedContentHashes ?? []);
      const legacyCandidateSet = new Set(
        finalMain
          .filter((e) => e.contentHash !== undefined && e.normalizedV2 !== true)
          .map((e) => e.contentHash!),
      );
      const manifest = await readManifestRaw(store.bindingId);
      if (manifest) {
        for (const versionSummary of manifest.versions) {
          collectLineExclusionProtectionHashes(
            versionSummary.summary,
            protectedContentHashes,
            legacyCandidateSet,
          );
          const detail = await readVersionRaw(store.bindingId, versionSummary.versionId);
          if (!detail) continue;
          for (const line of detail.content.split(/\r\n?|\n/u)) {
            collectLineExclusionProtectionHashes(line, protectedContentHashes, legacyCandidateSet);
          }
        }
        const hydratedConflicts = await hydrateConflicts(
          store.bindingId,
          manifest.pendingConflicts,
        );
        for (const conflict of hydratedConflicts) {
          for (const field of [
            conflict.currentText,
            conflict.candidateText,
            conflict.candidateMemoryContent,
            conflict.summary,
          ]) {
            if (!field) continue;
            for (const line of field.split(/\r\n?|\n/u)) {
              collectLineExclusionProtectionHashes(
                line,
                protectedContentHashes,
                legacyCandidateSet,
              );
            }
          }
        }
      }
      const claimsForProtect = await readAllClaims(store.bindingId).catch(() => null);
      for (const claim of claimsForProtect?.claims ?? []) {
        for (const field of [claim.text, claim.memoryLine, claim.quote]) {
          if (!field) continue;
          collectLineExclusionProtectionHashes(field, protectedContentHashes, legacyCandidateSet);
        }
      }
      const metaForProtect = await readClaimMetaRaw(store.bindingId).catch(() => null);
      for (const entry of metaForProtect?.values() ?? []) {
        if (entry.textHash) protectedContentHashes.add(entry.textHash);
        if (entry.bulletTextHash) protectedContentHashes.add(entry.bulletTextHash);
        if (entry.memoryLine) {
          collectLineExclusionProtectionHashes(
            entry.memoryLine,
            protectedContentHashes,
            legacyCandidateSet,
          );
        }
      }
      const protectedEntries: MemoryExclusionEntry[] = [];
      const optionalEntries: MemoryExclusionEntry[] = [];
      for (const entry of finalMain) {
        if (
          entry.sourceHandleHash !== undefined ||
          (entry.contentHash !== undefined && protectedContentHashes.has(entry.contentHash))
        ) {
          protectedEntries.push(entry);
        } else {
          optionalEntries.push(entry);
        }
      }
      if (protectedEntries.length > MAX_EXCLUSIONS) {
        if (
          options?.allowRecoveryOverflow === true &&
          protectedEntries.length <= MAX_EXCLUSIONS * 2
        ) {
          finalMain = protectedEntries.slice(0, MAX_EXCLUSIONS);
          finalOverflow = protectedEntries.slice(MAX_EXCLUSIONS);
        } else {
          throw new AssistantFileError({
            message:
              "Exclusion tombstone storage limit reached while retaining rollback protection.",
          });
        }
      } else {
        finalMain = [
          ...protectedEntries,
          ...optionalEntries.slice(0, MAX_EXCLUSIONS - protectedEntries.length),
        ];
      }
    }

    const finalSide = dedupeScopedExclusions(sideRaw);
    if (finalSide.length > MAX_EXCLUSIONS) {
      // Never evict any existing side-chat exclusion (handle OR content hash) across chats:
      // doing so would silently resurrect forgotten content in another side chat!
      throw new AssistantFileError({
        message: "Side exclusion tombstone storage limit reached.",
      });
    }

    const existingSide = await readSideExclusionsRaw(store.bindingId);
    const nextSideEpochs = applySideEpochBumps(
      existingSide.sideEpochs,
      options?.bumpSideEpochThreadIds,
    );
    const nextTotalSideBumps = computeNextTotalSideEpochBumps(
      existingSide,
      options?.bumpSideEpochThreadIds,
    );
    const mainPayload: MemoryExclusionsStore = {
      version: 1,
      bindingId: store.bindingId,
      exclusions: finalMain,
    };
    const mainEncoded = options?.sideOnly === true ? "" : encodeExclusions(mainPayload) + "\n";
    if (
      options?.sideOnly !== true &&
      Buffer.byteLength(mainEncoded, "utf8") > MAX_EXCLUSIONS_BYTES
    ) {
      throw new AssistantFileError({
        message: "Exclusion tombstone file exceeds maximum safe size.",
      });
    }
    let overflowEncoded: string | null = null;
    if (options?.sideOnly !== true && finalOverflow.length > 0) {
      const overflowPayload: MemoryExclusionsStore = {
        version: 1,
        bindingId: store.bindingId,
        exclusions: finalOverflow,
      };
      overflowEncoded = encodeExclusions(overflowPayload) + "\n";
      if (Buffer.byteLength(overflowEncoded, "utf8") > MAX_EXCLUSIONS_BYTES) {
        throw new AssistantFileError({
          message: "Overflow exclusion tombstone file exceeds maximum safe size.",
        });
      }
    }

    const sidePayload: SideMemoryExclusionsStore = {
      version: 1,
      bindingId: store.bindingId,
      ...(nextSideEpochs && nextSideEpochs.length > 0 ? { sideEpochs: nextSideEpochs } : {}),
      ...(nextTotalSideBumps > 0 ? { totalSideEpochBumps: nextTotalSideBumps } : {}),
      exclusions: finalSide,
    };
    const sideEncoded = encodeSideExclusions(sidePayload) + "\n";
    if (Buffer.byteLength(sideEncoded, "utf8") > MAX_EXCLUSIONS_BYTES) {
      throw new AssistantFileError({
        message: "Side exclusion tombstone file exceeds maximum safe size.",
      });
    }
    const hasSideData =
      finalSide.length > 0 ||
      nextTotalSideBumps > 0 ||
      (nextSideEpochs !== undefined && nextSideEpochs.length > 0);
    return { mainPayload, mainEncoded, overflowEncoded, sidePayload, sideEncoded, hasSideData };
  }

  /**
   * Pre-validates exclusion capacity under the binding lock before multi-store forget mutations.
   */
  async function validateExclusionsCapacity(
    store: MemoryExclusionsStore,
    options?: {
      readonly extraProtectedContentHashes?: ReadonlySet<string>;
      readonly sideOnly?: boolean;
      readonly bumpSideEpochThreadIds?: readonly string[];
    },
  ): Promise<void> {
    await withBindingMemoryLock(stateDir, store.bindingId, async () => {
      await prepareExclusionsPayloadsUnlocked(store, options);
    });
  }

  /**
   * Deduplicates tombstones per scope (`binding:<id>` vs `thread:<sideId>`) and writes binding-wide
   * exclusions ONLY to `exclusions.json` (2.16.0 rollback-safe!) and side-chat exclusions ONLY to
   * `side-exclusions.json`. Fails closed if capacity would be exceeded.
   */
  async function writeExclusions(
    store: MemoryExclusionsStore,
    options?: {
      readonly extraProtectedContentHashes?: ReadonlySet<string>;
      readonly sideOnly?: boolean;
      readonly bumpSideEpochThreadIds?: readonly string[];
    },
  ): Promise<void> {
    return withBindingMemoryLock(stateDir, store.bindingId, () =>
      withBindingRevocationWrite(stateDir, store.bindingId, async () => {
        const paths = await ensureMemoryDirectoryChain(
          stateDir,
          store.bindingId,
          true,
          options?.sideOnly === true ? [] : ["versions"],
        );
        const { mainEncoded, overflowEncoded, sideEncoded, hasSideData } =
          await prepareExclusionsPayloadsUnlocked(store, options);
        if (options?.sideOnly !== true) {
          await replacePrivateFile(paths.exclusionsFile, mainEncoded, { syncDir: true });
          if (overflowEncoded !== null) {
            await replacePrivateFile(paths.exclusionsOverflowFile, overflowEncoded, {
              syncDir: true,
            });
          } else {
            await NodeFSP.rm(paths.exclusionsOverflowFile, { force: true }).catch(() => {});
          }
        }
        if (hasSideData) {
          await replacePrivateFile(paths.sideExclusionsFile, sideEncoded, { syncDir: true });
        }
      }),
    );
  }

  async function bumpSideExclusionEpochUnlocked(
    bindingId: string,
    sideThreadId: string,
  ): Promise<number> {
    return withBindingRevocationWrite(stateDir, bindingId, async () => {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, true, []);
      const current = await readSideExclusionsRaw(bindingId);
      const nextEpochs = applySideEpochBumps(current.sideEpochs, [sideThreadId]) ?? [];
      const nextEpoch = nextEpochs.find((entry) => entry.threadId === sideThreadId)?.epoch ?? 1;
      const nextTotalSideBumps = computeNextTotalSideEpochBumps(current, [sideThreadId]);
      const nextStore: SideMemoryExclusionsStore = {
        ...current,
        sideEpochs: nextEpochs,
        totalSideEpochBumps: nextTotalSideBumps,
      };
      const encoded = encodeSideExclusions(nextStore) + "\n";
      if (Buffer.byteLength(encoded, "utf8") > MAX_EXCLUSIONS_BYTES) {
        throw new AssistantFileError({
          message: "Side exclusion tombstone file exceeds maximum safe size.",
        });
      }
      await replacePrivateFile(paths.sideExclusionsFile, encoded, {
        syncDir: true,
      });
      return nextEpoch;
    });
  }

  async function removeSideExclusions(bindingId: string, sideThreadId: string): Promise<void> {
    return withBindingMemoryLock(stateDir, bindingId, () =>
      withBindingRevocationWrite(stateDir, bindingId, async () => {
        const targetScope = `thread:${sideThreadId}`;
        const paths = memoryStatePaths(stateDir, bindingId);
        const side = await readSideExclusionsRaw(bindingId);
        const keptSide = side.exclusions.filter((entry) => entry.scopeKey !== targetScope);
        // Always advance and retain a durable per-thread epoch on side-chat deletion (even if the
        // side chat had 0 prior exclusions) so any in-flight semantic reindex/search immediately
        // detects the deletion inside `writeIfFenced` and never restores deleted-side vectors!
        const nextEpochs = applySideEpochBumps(side.sideEpochs, [sideThreadId]) ?? [];
        const nextTotalSideBumps = computeNextTotalSideEpochBumps(side, [sideThreadId]);
        const nextSide: SideMemoryExclusionsStore = {
          version: 1,
          bindingId,
          sideEpochs: nextEpochs,
          totalSideEpochBumps: nextTotalSideBumps,
          exclusions: keptSide,
        };
        const encodedSide = encodeSideExclusions(nextSide) + "\n";
        if (Buffer.byteLength(encodedSide, "utf8") > MAX_EXCLUSIONS_BYTES) {
          throw new AssistantFileError({
            message: "Side exclusion tombstone file exceeds maximum safe size.",
          });
        }
        await ensureMemoryDirectoryChain(stateDir, bindingId, true, []);
        await replacePrivateFile(paths.sideExclusionsFile, encodedSide, {
          syncDir: true,
        });
        // Also strip any legacy thread-scoped entries matching this exact side thread in exclusions.json.
        const main = await readMainExclusionsRaw(bindingId);
        const keptMain = main.exclusions.filter((entry) => entry.scopeKey !== targetScope);
        if (keptMain.length !== main.exclusions.length) {
          await ensureMemoryDirectoryChain(stateDir, bindingId, true, ["versions"]);
          await replacePrivateFile(
            paths.exclusionsFile,
            encodeExclusions({ ...main, exclusions: keptMain }) + "\n",
            { syncDir: true },
          );
        }
      }),
    );
  }

  async function readSideCaptureUnlocked(bindingId: string): Promise<{
    readonly store: SideCaptureStore;
    readonly exists: boolean;
  }> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.sideCaptureFile, {
        maxBytes: MAX_SIDE_CAPTURE_BYTES,
        privateMode: true,
      });
      const parsed = decodeSideCapture(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Side capture state belongs to another binding." });
      }
      return { store: parsed, exists: true };
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return { store: { version: 1, bindingId, chats: [] }, exists: false };
      }
      throw cause;
    }
  }

  async function readSideCapture(bindingId: string): Promise<SideCaptureStore> {
    return (await readSideCaptureUnlocked(bindingId)).store;
  }

  async function writeSideCaptureUnlocked(next: SideCaptureStore): Promise<SideCaptureStore> {
    const paths = await ensureMemoryDirectoryChain(stateDir, next.bindingId, true);
    const bounded: SideCaptureStore = {
      version: 1,
      bindingId: next.bindingId,
      chats: next.chats.slice(-MAX_SIDE_CAPTURE_ENTRIES),
    };
    const encoded = encodeSideCapture(bounded) + "\n";
    if (Buffer.byteLength(encoded, "utf8") > MAX_SIDE_CAPTURE_BYTES) {
      throw new AssistantFileError({ message: "Side capture state exceeds storage limit." });
    }
    await replacePrivateFile(paths.sideCaptureFile, encoded, { syncDir: true });
    return bounded;
  }

  async function updateSideCaptureUnlocked(
    bindingId: string,
    updater: (current: SideCaptureStore) => SideCaptureStore,
  ): Promise<SideCaptureStore> {
    const { store: current } = await readSideCaptureUnlocked(bindingId);
    const next = updater(current);
    if (next === current) return current;
    return writeSideCaptureUnlocked(next);
  }

  async function updateSideCapture(
    bindingId: string,
    updater: (current: SideCaptureStore) => SideCaptureStore,
  ): Promise<SideCaptureStore> {
    return withBindingMemoryLock(stateDir, bindingId, () =>
      updateSideCaptureUnlocked(bindingId, updater),
    );
  }

  async function pruneSideCapture(
    bindingId: string,
    activeThreadIds: ReadonlySet<string>,
  ): Promise<void> {
    await withBindingMemoryLock(stateDir, bindingId, async () => {
      const { store: current, exists } = await readSideCaptureUnlocked(bindingId);
      if (!exists || current.chats.length === 0) return;
      const kept = current.chats.filter((entry) => activeThreadIds.has(entry.threadId));
      if (kept.length === current.chats.length) return;
      await writeSideCaptureUnlocked({ ...current, chats: kept });
    });
  }

  async function removeSideCapture(bindingId: string, threadId: string): Promise<void> {
    await withBindingMemoryLock(stateDir, bindingId, async () => {
      const { store: current, exists } = await readSideCaptureUnlocked(bindingId);
      if (!exists || current.chats.length === 0) return;
      const kept = current.chats.filter((entry) => entry.threadId !== threadId);
      if (kept.length === current.chats.length) return;
      await writeSideCaptureUnlocked({ ...current, chats: kept });
    });
  }

  async function readRetrievalConfig(bindingId: string): Promise<StoredRetrievalConfig> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.retrievalConfigFile, {
        maxBytes: 64 * 1024,
        privateMode: true,
      });
      const parsed = decodeRetrieval(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Retrieval config belongs to another binding." });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultRetrievalConfig(bindingId);
      throw cause;
    }
  }

  async function readRetrievalConfigSafe(bindingId: string): Promise<{
    readonly config: StoredRetrievalConfig;
    readonly corrupted: boolean;
  }> {
    try {
      return { config: await readRetrievalConfig(bindingId), corrupted: false };
    } catch {
      return {
        config: {
          ...defaultRetrievalConfig(bindingId),
          degradedToLexical: true,
          lastError: "Retrieval configuration file is invalid; falling back to lexical search.",
        },
        corrupted: true,
      };
    }
  }

  async function readRetrievalHealth(bindingId: string): Promise<StoredRetrievalHealth | null> {
    try {
      const paths = await ensureMemoryDirectoryChain(stateDir, bindingId, false);
      const raw = await readPrivateFile(paths.retrievalHealthFile, {
        maxBytes: 16 * 1024,
        privateMode: true,
      });
      const parsed = decodeRetrievalHealth(raw);
      if (parsed.bindingId !== bindingId) return null;
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      return null;
    }
  }

  async function writeRetrievalConfig(
    config: StoredRetrievalConfig,
  ): Promise<StoredRetrievalConfig> {
    return withBindingMemoryLock(stateDir, config.bindingId, () =>
      withBindingRevocationWrite(stateDir, config.bindingId, async () => {
        const paths = await ensureMemoryDirectoryChain(stateDir, config.bindingId, true, [
          "versions",
        ]);
        // Use repair-aware safe read so a corrupted retrieval-config.json can always be overwritten
        // cleanly through the UI without throwing on the old malformed file.
        const { config: current, corrupted } = await readRetrievalConfigSafe(config.bindingId);
        const nextRev = corrupted
          ? (current.configRevision ?? 0) + 2
          : (current.configRevision ?? 0) + 1;
        const nextConfig: StoredRetrievalConfig = {
          ...config,
          configRevision: nextRev,
          configEpoch: NodeCrypto.randomUUID(),
          degradedToLexical: false,
        };
        await replacePrivateFile(paths.retrievalConfigFile, encodeRetrieval(nextConfig) + "\n", {
          syncDir: true,
        });
        // Remove stale health sidecar from previous config revision so fresh config starts clean.
        await NodeFSP.rm(paths.retrievalHealthFile, { force: true }).catch(() => {});
        return nextConfig;
      }),
    );
  }

  /**
   * Lists all retained raw historical version details (for Forget preview scanning).
   * Missing version detail files return null from `readVersionRaw`, while non-ENOENT errors
   * (permissions, corruption, symlinks) propagate cleanly instead of being silently skipped.
   */
  async function listRawVersions(bindingId: string): Promise<readonly PavraMemoryVersionDetail[]> {
    const manifest = await readManifestRaw(bindingId);
    if (!manifest || manifest.versions.length === 0) return [];
    const results: PavraMemoryVersionDetail[] = [];
    for (const summary of manifest.versions) {
      const detail = await readVersionRaw(bindingId, summary.versionId);
      if (detail) results.push(detail);
    }
    return results;
  }

  /**
   * Physically scrubs excluded lines and matching summary strings out of EVERY retained
   * `versions/*.json` file and updates `manifest.versions` metadata atomically (must be called
   * under `withBindingMemoryLock`), so even a 2.16.0 downgrade reader cannot recover forgotten text.
   */
  async function scrubHistoricalVersionsUnlocked(input: {
    readonly bindingId: string;
    readonly binding?: Binding;
    readonly manifest: MemoryManifest;
    readonly exclusions: ExclusionLookup;
    readonly scrubSummaryTerms?: readonly string[];
    readonly liveMemoryRevision?: string;
    readonly skipConflictPurge?: boolean;
  }): Promise<{ readonly manifest: MemoryManifest; readonly scrubbedVersions: number }> {
    const allTerms = new Set<string>(input.scrubSummaryTerms ?? []);
    // Pass 1: Read retained version details and collect stripped bodies of any excluded lines
    // so legacy summaries containing forgotten substrings are scrubbed even when claim metadata
    // was already removed.
    const preparedDetails: Array<{
      readonly summary: PavraMemoryVersionSummary;
      readonly detail: PavraMemoryVersionDetail | null;
      readonly redactedDetailContent: string;
      readonly filtered: { readonly content: string; readonly removedCount: number };
    }> = [];
    for (const summary of input.manifest.versions) {
      const detail = await readVersionRaw(input.bindingId, summary.versionId);
      if (!detail) {
        preparedDetails.push({
          summary,
          detail: null,
          redactedDetailContent: "",
          filtered: { content: "", removedCount: 0 },
        });
        continue;
      }
      const redactedDetailContent = redactMemorySecrets(detail.content).text;
      const filtered = filterExcludedMemoryLines(redactedDetailContent, input.exclusions);
      if (filtered.removedCount > 0) {
        for (const line of redactedDetailContent.split(/\r\n?|\n/u)) {
          if (line.trim() && filterExcludedMemoryLines(line, input.exclusions).removedCount > 0) {
            const withoutComment = line
              .trim()
              .replace(/\s*<!--[^>]*-->\s*$/u, "")
              .trim();
            const strippedBullet = withoutComment.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, "").trim();
            if (strippedBullet) allTerms.add(strippedBullet);
          }
        }
      }
      preparedDetails.push({ summary, detail, redactedDetailContent, filtered });
    }
    const lowerTerms = Array.from(allTerms)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => (CJK_RE.test(t) ? t.length >= 2 : t.length >= 3));
    const summaryMatchesExcluded = async (text: string): Promise<boolean> => {
      if (lowerTerms.some((term) => text.toLowerCase().includes(term))) {
        return true;
      }
      return summaryMatchesExclusionHashesAsync(text, input.exclusions);
    };

    const plannedItems: Array<{
      readonly summary: (typeof preparedDetails)[number]["summary"];
      readonly detail: (typeof preparedDetails)[number]["detail"];
      readonly redactedDetailContent: string;
      readonly filtered: (typeof preparedDetails)[number]["filtered"];
      readonly nextSummaryText: string;
    }> = [];
    for (const item of preparedDetails) {
      const { summary, detail, redactedDetailContent, filtered } = item;
      const redactedSummary =
        redactMemorySecrets(summary.summary).text.trim().slice(0, 240) || "Updated MEMORY.md";
      let nextSummaryText =
        summary.summary === REDACTED_SNAPSHOT_SUMMARY ||
        (detail !== null && detail.summary === REDACTED_SNAPSHOT_SUMMARY)
          ? REDACTED_SNAPSHOT_SUMMARY
          : redactedSummary;
      if (
        nextSummaryText !== REDACTED_SNAPSHOT_SUMMARY &&
        (await summaryMatchesExcluded(nextSummaryText))
      ) {
        nextSummaryText = REDACTED_SNAPSHOT_SUMMARY;
      }
      plannedItems.push({ summary, detail, redactedDetailContent, filtered, nextSummaryText });
    }

    let nextDreaming = input.manifest.dreaming;
    if (
      input.manifest.dreaming.lastRunSummary &&
      (await summaryMatchesExcluded(input.manifest.dreaming.lastRunSummary.summary))
    ) {
      nextDreaming = {
        ...input.manifest.dreaming,
        lastRunSummary: {
          ...input.manifest.dreaming.lastRunSummary,
          summary: "Dreaming run (redacted after forget)",
        },
      };
    }

    // Phase 2a: Durably persist summary redaction decisions in manifest.json BEFORE scrubbing any
    // detail content on disk, so an injected I/O failure on any older detail never loses the terms
    // needed to redact its summary on retry!
    const preManifestSummaryChanged =
      nextDreaming !== input.manifest.dreaming ||
      plannedItems.some(
        (item) =>
          item.nextSummaryText === REDACTED_SNAPSHOT_SUMMARY &&
          item.summary.summary !== REDACTED_SNAPSHOT_SUMMARY,
      );
    if (preManifestSummaryChanged) {
      await writeManifestUnlocked({
        ...input.manifest,
        versions: plannedItems.map((item) =>
          item.nextSummaryText === REDACTED_SNAPSHOT_SUMMARY &&
          item.summary.summary !== REDACTED_SNAPSHOT_SUMMARY
            ? { ...item.summary, summary: REDACTED_SNAPSHOT_SUMMARY }
            : item.summary,
        ),
        dreaming: nextDreaming,
      });
    }

    let scrubbedVersions = 0;
    let manifestChanged = preManifestSummaryChanged;
    const nextVersions: PavraMemoryVersionSummary[] = [];
    for (const item of plannedItems) {
      const { summary, detail, redactedDetailContent, filtered, nextSummaryText } = item;
      if (!detail) {
        if (nextSummaryText !== summary.summary) {
          manifestChanged = true;
          scrubbedVersions += 1;
        }
        nextVersions.push({ ...summary, summary: nextSummaryText });
        continue;
      }
      const nextContent = filtered.content;
      const nextRev = sha256Hex(nextContent);
      const nextLineCount = countMemoryLines(nextContent);
      const nextCharCount = nextContent.length;
      const detailNeedsWrite =
        filtered.removedCount > 0 ||
        redactedDetailContent !== detail.content ||
        nextSummaryText !== detail.summary ||
        detail.revision !== nextRev ||
        detail.lineCount !== nextLineCount ||
        detail.charCount !== nextCharCount;
      const summaryMetadataDrifted =
        summary.revision !== nextRev ||
        summary.summary !== nextSummaryText ||
        summary.lineCount !== nextLineCount ||
        summary.charCount !== nextCharCount;
      if (detailNeedsWrite || summaryMetadataDrifted) {
        manifestChanged = true;
        scrubbedVersions += 1;
        if (detailNeedsWrite) {
          const nextDetail: PavraMemoryVersionDetail = {
            ...detail,
            revision: nextRev,
            summary: nextSummaryText,
            content: nextContent,
            lineCount: nextLineCount,
            charCount: nextCharCount,
          };
          await writeVersionSnapshotUnlocked(input.bindingId, nextDetail);
        }
        nextVersions.push({
          ...summary,
          revision: nextRev,
          summary: nextSummaryText,
          lineCount: nextLineCount,
          charCount: nextCharCount,
        });
      } else {
        nextVersions.push(summary);
      }
    }
    // Physically purge excluded pending conflicts (and their external payload files) so v2.16.0
    // downgrade subscriptions never expose forgotten text inside retained concurrent-edit conflicts!
    let nextPendingConflicts = input.manifest.pendingConflicts;
    const removedConflictIds: string[] = [];
    if (input.skipConflictPurge !== true && input.manifest.pendingConflicts.length > 0) {
      const hydratedConflicts = await hydrateConflicts(
        input.bindingId,
        input.manifest.pendingConflicts,
      );
      const excludedConflictIds = new Set<string>();
      for (const c of hydratedConflicts) {
        if (isConflictExcluded(c, input.exclusions)) {
          excludedConflictIds.add(c.conflictId);
        }
      }
      if (excludedConflictIds.size > 0) {
        manifestChanged = true;
        nextPendingConflicts = input.manifest.pendingConflicts.filter(
          (c) => !excludedConflictIds.has(c.conflictId),
        );
        for (const cid of excludedConflictIds) removedConflictIds.push(cid);
      }
    }
    let nextCurrentRevision =
      input.liveMemoryRevision !== undefined
        ? input.liveMemoryRevision
        : input.manifest.currentRevision;
    if (
      input.liveMemoryRevision === undefined &&
      input.manifest.activeVersionId !== null &&
      input.binding !== undefined
    ) {
      const oldActive = input.manifest.versions.find(
        (v) => v.versionId === input.manifest.activeVersionId,
      );
      const newActive = nextVersions.find((v) => v.versionId === input.manifest.activeVersionId);
      if (
        oldActive &&
        newActive &&
        oldActive.revision !== newActive.revision &&
        input.manifest.currentRevision === oldActive.revision
      ) {
        // Only advance `currentRevision` when live MEMORY.md on disk ACTUALLY matches the
        // sanitized active version, so we never sever manifest ownership of an unscrubbed file!
        const liveDiskRev = await readDiskMemory(input.binding)
          .then((d) => d.revision)
          .catch(() => null);
        if (liveDiskRev === newActive.revision) {
          nextCurrentRevision = newActive.revision;
        }
      }
    }
    if (nextCurrentRevision !== input.manifest.currentRevision) {
      manifestChanged = true;
    }
    if (!manifestChanged) {
      return { manifest: input.manifest, scrubbedVersions: 0 };
    }
    const nextManifest: MemoryManifest = {
      ...input.manifest,
      currentRevision: nextCurrentRevision,
      versions: nextVersions,
      pendingConflicts: nextPendingConflicts,
      dreaming: nextDreaming,
    };
    await writeManifestUnlocked(nextManifest);
    if (removedConflictIds.length > 0) {
      const conflictPaths = memoryStatePaths(stateDir, input.bindingId);
      for (const cid of removedConflictIds) {
        await NodeFSP.rm(conflictPaths.conflictFile(cid), { force: true }).catch(() => {});
      }
    }
    return { manifest: nextManifest, scrubbedVersions };
  }

  async function writeRetrievalHealth(health: StoredRetrievalHealth): Promise<boolean> {
    return withBindingMemoryLock(stateDir, health.bindingId, async () => {
      const currentConfig = await readRetrievalConfig(health.bindingId);
      if ((currentConfig.configRevision ?? 0) !== health.configRevision) {
        return false;
      }
      if (
        currentConfig.configEpoch !== undefined &&
        health.configEpoch !== currentConfig.configEpoch
      ) {
        return false;
      }
      if (health.configEpoch !== undefined && currentConfig.configEpoch !== health.configEpoch) {
        return false;
      }
      if (
        health.configFingerprint !== undefined &&
        retrievalConfigFingerprint(currentConfig) !== health.configFingerprint
      ) {
        return false;
      }
      const paths = await ensureMemoryDirectoryChain(stateDir, health.bindingId, true, [
        "versions",
      ]);
      await replacePrivateFile(paths.retrievalHealthFile, encodeRetrievalHealth(health) + "\n", {
        syncDir: true,
      });
      return true;
    });
  }

  /**
   * Single serialized commit entry for EVERY write to MEMORY.md (manual UI save,
   * Dreaming commit, Forget Sweep, and manual rollback).
   */
  async function commitMemoryWrite(input: {
    readonly binding: Binding;
    readonly baseRevision: string;
    readonly content: string;
    readonly actor: PavraMemoryActor;
    readonly operator?: string;
    readonly restoredFromVersionId?: string;
    readonly summary: string;
    readonly nowIso: string;
    readonly enforceExclusions?: boolean;
    readonly deferPrune?: boolean;
    readonly manifestTransform?: (manifest: MemoryManifest) => MemoryManifest;
  }): Promise<{
    readonly conflict: boolean;
    readonly content: string;
    readonly revision: string;
    readonly versionId: string | null;
    readonly manifest: MemoryManifest;
    readonly redactedCount: number;
    readonly excludedLinesRemoved: number;
  }> {
    return withBindingMemoryLock(stateDir, input.binding.id, async () => {
      // Recover pending transactions without destructively reconciling raw external edits before
      // checking optimistic baseRevision!
      await recoverPendingTxUnlocked(input.binding);
      const current = await readDiskMemory(input.binding);
      const loadedManifest = await readManifestRaw(input.binding.id);
      const existingManifest =
        loadedManifest ?? defaultManifest(input.binding.id, current.revision);
      if (input.baseRevision !== current.revision) {
        return {
          conflict: true,
          content: current.content,
          revision: current.revision,
          versionId: existingManifest.activeVersionId,
          manifest: existingManifest,
          redactedCount: 0,
          excludedLinesRemoved: 0,
        };
      }
      if (input.actor === "user" || input.actor === "rollback") {
        const [exclusionsStore, claimsStore, claimMetaEntries] = await Promise.all([
          readExclusions(input.binding.id),
          readAllClaims(input.binding.id),
          readClaimMetaEntries(input.binding.id),
        ]);
        const lookup = buildExclusionLookup(exclusionsStore, input.binding.threadId);
        const parsedNowMs = Date.parse(input.nowIso);
        const effectiveNowMs = Number.isFinite(parsedNowMs)
          ? parsedNowMs
          : DateTime.toEpochMillis(DateTime.nowUnsafe());
        const rawRedacted = redactMemorySecrets(current.content);
        const rawExcluded = filterExcludedMemoryLines(rawRedacted.text, lookup);
        const rawExpired = filterExpiredClaimLines(
          rawExcluded.content,
          claimsStore.claims,
          effectiveNowMs,
          claimMetaEntries,
        );
        if (
          rawRedacted.redactedCount > 0 ||
          rawExcluded.removedCount > 0 ||
          rawExpired.removedCount > 0
        ) {
          return {
            conflict: true,
            content: current.content,
            revision: current.revision,
            versionId: existingManifest.activeVersionId,
            manifest: existingManifest,
            redactedCount: 0,
            excludedLinesRemoved: 0,
          };
        }
      }
      const needsInitialImport =
        current.content.length > 0 && existingManifest.versions.length === 0;
      const manifest =
        input.actor !== "forget" &&
        (needsInitialImport || existingManifest.currentRevision !== current.revision)
          ? await reconcileWithDiskUnlocked(input.binding, input.nowIso)
          : existingManifest;

      const redacted = redactMemorySecrets(input.content);
      let finalContent = redacted.text;
      let excludedLinesRemoved = 0;
      if (input.enforceExclusions !== false) {
        const exclusions = await readExclusions(input.binding.id);
        const filtered = filterExcludedMemoryLines(finalContent, buildExclusionLookup(exclusions));
        finalContent = filtered.content;
        excludedLinesRemoved = filtered.removedCount;
      }

      validateMemoryLimits(finalContent);
      const nextRevision = sha256Hex(finalContent);

      if (
        finalContent === current.content &&
        !input.manifestTransform &&
        input.actor !== "rollback"
      ) {
        return {
          conflict: false,
          content: current.content,
          revision: current.revision,
          versionId: manifest.activeVersionId,
          manifest,
          redactedCount: redacted.redactedCount,
          excludedLinesRemoved,
        };
      }

      const versionId = NodeCrypto.randomUUID();
      const summaryEntry: PavraMemoryVersionSummary = {
        versionId,
        revision: nextRevision,
        createdAt: input.nowIso,
        actor: input.actor,
        ...(input.operator ? { operator: input.operator } : {}),
        ...(input.restoredFromVersionId
          ? { restoredFromVersionId: input.restoredFromVersionId }
          : {}),
        summary:
          redactMemorySecrets(input.summary).text.trim().slice(0, 240) || "Updated MEMORY.md",
        lineCount: countMemoryLines(finalContent),
        charCount: finalContent.length,
      };

      const memoryPath = NodePath.join(home.directory(input.binding), "MEMORY.md");
      const prevMemoryRaw = await readPrivateFile(memoryPath, {
        maxBytes: PAVRA_MEMORY_CHARS * 4 + 4096,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const versions = [summaryEntry, ...manifest.versions].slice(0, PAVRA_MEMORY_VERSIONS_MAX);
      const baseNextManifest: MemoryManifest = {
        ...manifest,
        activeVersionId: versionId,
        currentRevision: nextRevision,
        versions,
      };
      const nextManifest = input.manifestTransform
        ? input.manifestTransform(baseNextManifest)
        : baseNextManifest;
      const { compact, encoded, externalPayloads, keptConflictIds } =
        await prepareCompactManifest(nextManifest);
      const subdirs: ("versions" | "conflicts")[] =
        externalPayloads.length > 0 ? ["versions", "conflicts"] : ["versions"];
      const paths = await ensureMemoryDirectoryChain(stateDir, input.binding.id, true, subdirs);

      const preTxConflictIds = new Set(manifest.pendingConflicts.map((c) => c.conflictId));
      const cleanupStagedConflictPayloads = async () => {
        for (const payload of externalPayloads) {
          if (!preTxConflictIds.has(payload.conflictId)) {
            await NodeFSP.rm(paths.conflictFile(payload.conflictId), { force: true }).catch(
              () => {},
            );
          }
        }
      };

      // 0. Build and size-check pending-tx BEFORE writing any version snapshot or conflict payload
      // to disk so oversized transactions NEVER leave orphan payloads behind!
      const txId = NodeCrypto.randomUUID();
      const pendingTx: PendingDreamingTx = {
        version: 2,
        txId,
        bindingId: input.binding.id,
        expectedBaseRevision: current.revision,
        policy: "rollback_unless_committed",
        manifestHash: sha256Hex(encoded),
        nowIso: input.nowIso,
        memoryContent: finalContent,
        versionId,
        preTxVersionIds: manifest.versions.map((v) => v.versionId),
        rollback: {
          memory:
            prevMemoryRaw !== null ? { state: "file", backupPart: "memory" } : { state: "missing" },
        },
        manifest: compact,
      };
      const pendingRaw = encodePendingTx(pendingTx) + "\n";
      if (Buffer.byteLength(pendingRaw, "utf8") > MAX_PENDING_TX_BYTES) {
        throw new AssistantFileError({ message: "Pending memory transaction exceeds size limit." });
      }

      // 1. Write immutable version snapshot & conflict payloads first; roll back any newly
      // staged artifacts on sync/write failure so orphan plaintext payloads never linger on disk.
      try {
        await writeVersionSnapshotUnlocked(input.binding.id, {
          ...summaryEntry,
          content: finalContent,
        });
        for (const payload of externalPayloads) {
          const payloadRaw = encodeConflictPayload(payload) + "\n";
          if (Buffer.byteLength(payloadRaw, "utf8") > MAX_CONFLICT_PAYLOAD_BYTES) {
            throw new AssistantFileError({
              message: "Memory conflict payload exceeds size limit.",
            });
          }
          await replacePrivateFile(paths.conflictFile(payload.conflictId), payloadRaw, {
            syncDir: true,
          });
        }
      } catch (cause) {
        await cleanupStagedConflictPayloads();
        await NodeFSP.rm(paths.versionFile(versionId), { force: true }).catch(() => {});
        throw cause;
      }

      // 2. Stage undo-by-default v2 transaction & pre-tx memory backup before mutating MEMORY.md.
      const stagedMemoryPath = paths.stagedFile(txId, "memory");
      const stagedMemoryPrevPath = paths.stagedFile(txId, "memory-prev");
      const stagedManifestPath = paths.stagedFile(txId, "manifest");
      try {
        if (prevMemoryRaw !== null) {
          await replacePrivateFile(paths.rollbackFile(txId, "memory"), prevMemoryRaw, {
            syncDir: true,
          });
          await replacePrivateFile(stagedMemoryPrevPath, prevMemoryRaw, { syncDir: true });
        }
        await replacePrivateFile(stagedMemoryPath, finalContent, { syncDir: true });
        await replacePrivateFile(stagedManifestPath, encoded, { syncDir: true });
        await replacePrivateFile(paths.pendingTxV2File, pendingRaw, { syncDir: true });
      } catch (cause) {
        const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
          .then(() => true)
          .catch(() => false);
        if (removedPending) {
          await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
          await NodeFSP.rm(paths.versionFile(versionId), { force: true }).catch(() => {});
          await cleanupStagedConflictPayloads();
        }
        throw cause;
      }

      // Final optimistic revision guard right before publishing live MEMORY.md so external edits
      // written during staging are never silently lost!
      let prePublishDisk: { readonly content: string; readonly revision: string } | null = null;
      try {
        prePublishDisk = await readDiskMemory(input.binding);
      } catch (cause) {
        if (isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(input.binding))) {
          prePublishDisk = null;
        } else {
          throw cause;
        }
      }
      if (prePublishDisk === null || prePublishDisk.revision !== current.revision) {
        const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
          .then(() => true)
          .catch(() => false);
        if (removedPending) {
          await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
          await NodeFSP.rm(paths.versionFile(versionId), { force: true }).catch(() => {});
          await cleanupStagedConflictPayloads();
        }
        return {
          conflict: true,
          content: prePublishDisk?.content ?? current.content,
          revision: prePublishDisk?.revision ?? current.revision,
          versionId: manifest.activeVersionId,
          manifest,
          redactedCount: 0,
          excludedLinesRemoved: 0,
        };
      }

      // 3. Publish pre-staged MEMORY.md and manifest.json via zero-block rename; roll back cleanly.
      let touchedMemory = false;
      try {
        touchedMemory = true;
        await publishStagedFileUnlocked(stagedMemoryPath, memoryPath, finalContent);
        await publishStagedFileUnlocked(stagedManifestPath, paths.manifestFile, encoded);
      } catch (cause) {
        const commitState = await classifyManifestCommit(paths.manifestFile, encoded);
        if (commitState === "committed") {
          const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedPending) {
            await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
          }
          throw cause;
        }
        if (commitState === "uncertain") {
          throw cause;
        }
        let rollbackOk = true;
        if (touchedMemory) {
          try {
            if (prevMemoryRaw !== null) {
              await publishStagedFileUnlocked(stagedMemoryPrevPath, memoryPath, prevMemoryRaw);
            } else {
              await NodeFSP.rm(memoryPath, { force: true });
            }
          } catch {
            try {
              if (prevMemoryRaw !== null) {
                await replacePrivateFile(memoryPath, prevMemoryRaw, { syncDir: true });
              } else {
                await NodeFSP.rm(memoryPath, { force: true });
              }
            } catch {
              rollbackOk = false;
            }
          }
        }
        if (rollbackOk) {
          const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedPending) {
            await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
            await NodeFSP.rm(paths.versionFile(versionId), { force: true }).catch(() => {});
            await cleanupStagedConflictPayloads();
          }
        }
        throw cause;
      }

      // 4. Clear pending marker & prune obsolete snapshots AFTER durable commit; cleanup errors
      // must not report failure for an already-committed version.
      const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
        .then(() => true)
        .catch(() => false);
      if (removedPending) {
        await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
        if (!input.deferPrune) {
          await pruneOldVersions(input.binding.id, new Set(versions.map((v) => v.versionId))).catch(
            () => {},
          );
          await pruneOldConflicts(input.binding.id, keptConflictIds).catch(() => {});
        }
      }

      return {
        conflict: false,
        content: finalContent,
        revision: nextRevision,
        versionId,
        manifest: nextManifest,
        redactedCount: redacted.redactedCount,
        excludedLinesRemoved,
      };
    });
  }

  /**
   * Crash-safe multi-file Dreaming commit transaction:
   * stages pending-tx.json (with immutable version + external conflicts already written),
   * applies MEMORY.md -> claims.json -> manifest.json in order, then removes pending-tx.json.
   * On crash recovery, recover() finishes a staged transaction deterministically or rolls back.
   */
  async function commitDreamingTransaction(input: {
    readonly binding: Binding;
    readonly expectedBaseRevision: string;
    readonly requireBaseRevisionMatch?: boolean;
    readonly nowIso?: string;
    readonly memoryUpdate?: {
      readonly content: string;
      readonly summary: string;
      readonly nowIso: string;
      readonly actor?: PavraMemoryVersionSummary["actor"];
      readonly operator?: string;
    };
    readonly claimsStore?: MemoryClaimsStore;
    readonly claimLifecycleUpdates?: readonly ClaimLifecycleEntry[];
    readonly rankClaimsBySalience?: boolean;
    readonly rolledOffClaimMeta?: readonly ClaimMetaEntry[];
    readonly purgeClaimMetaIds?: ReadonlySet<string>;
    readonly dailyEntries?: readonly PendingDailyEntry[];
    readonly reflectionLines?: readonly string[];
    readonly synthesisLines?: readonly string[];
    readonly synthesisContent?: string;
    readonly resolvedConflictId?: string;
    readonly rollForwardOnCrash?: boolean;
    readonly conflictClaimRollback?: {
      readonly resolvedConflictId?: string;
      readonly addedClaimId: string;
      readonly supersededClaimId?: string;
      readonly rolledOffClaims?: readonly PavraMemoryClaim[];
    };
    readonly buildNextManifest: (base: MemoryManifest) => MemoryManifest;
    readonly simulateCrashAfterStage?: () => Promise<void>;
  }): Promise<{
    readonly conflict: boolean;
    readonly manifest: MemoryManifest;
  }> {
    return withBindingMemoryLock(stateDir, input.binding.id, async () => {
      const nowIso = input.memoryUpdate?.nowIso ?? input.nowIso ?? "";
      await recoverPendingTxUnlocked(input.binding);
      const disk = await readDiskMemory(input.binding);
      const loadedManifest = await readManifestRaw(input.binding.id);
      const existingManifest = loadedManifest ?? defaultManifest(input.binding.id, disk.revision);

      if (
        (input.memoryUpdate || input.requireBaseRevisionMatch) &&
        disk.revision !== input.expectedBaseRevision
      ) {
        return { conflict: true, manifest: existingManifest };
      }

      if (input.memoryUpdate || input.requireBaseRevisionMatch) {
        const [exclusionsStore, claimsStore, claimMetaEntries] = await Promise.all([
          readExclusions(input.binding.id),
          readAllClaims(input.binding.id),
          readClaimMetaEntries(input.binding.id),
        ]);
        const lookup = buildExclusionLookup(exclusionsStore, input.binding.threadId);
        const parsedNowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
        const effectiveNowMs = Number.isFinite(parsedNowMs)
          ? parsedNowMs
          : DateTime.toEpochMillis(DateTime.nowUnsafe());
        const rawRedacted = redactMemorySecrets(disk.content);
        const rawExcluded = filterExcludedMemoryLines(rawRedacted.text, lookup);
        const claimsForExpiryCheck =
          input.purgeClaimMetaIds && input.purgeClaimMetaIds.size > 0
            ? claimsStore.claims.filter((c) => !input.purgeClaimMetaIds!.has(c.claimId))
            : claimsStore.claims;
        const metaForExpiryCheck =
          input.purgeClaimMetaIds && input.purgeClaimMetaIds.size > 0
            ? claimMetaEntries.filter((m) => !input.purgeClaimMetaIds!.has(m.claimId))
            : claimMetaEntries;
        const rawExpired = filterExpiredClaimLines(
          rawExcluded.content,
          claimsForExpiryCheck,
          effectiveNowMs,
          metaForExpiryCheck,
        );
        if (
          rawRedacted.redactedCount > 0 ||
          rawExcluded.removedCount > 0 ||
          rawExpired.removedCount > 0
        ) {
          return { conflict: true, manifest: existingManifest };
        }
      }

      const needsInitialImport = disk.content.length > 0 && existingManifest.versions.length === 0;
      const manifest =
        input.memoryUpdate &&
        nowIso &&
        (needsInitialImport || existingManifest.currentRevision !== disk.revision)
          ? await reconcileWithDiskUnlocked(input.binding, nowIso)
          : existingManifest;
      const postDisk = manifest === existingManifest ? disk : await readDiskMemory(input.binding);
      if (
        (input.memoryUpdate || input.requireBaseRevisionMatch) &&
        postDisk.revision !== input.expectedBaseRevision
      ) {
        return { conflict: true, manifest };
      }

      let finalMemoryContent: string | undefined;
      let versionSummary: PavraMemoryVersionSummary | undefined;
      let baseForManifest = manifest;

      if (input.memoryUpdate) {
        const redacted = redactMemorySecrets(input.memoryUpdate.content);
        const exclusions = await readExclusions(input.binding.id);
        const filtered = filterExcludedMemoryLines(redacted.text, buildExclusionLookup(exclusions));
        validateMemoryLimits(filtered.content);
        if (filtered.content !== postDisk.content) {
          finalMemoryContent = filtered.content;
          const nextRevision = sha256Hex(finalMemoryContent);
          const versionId = NodeCrypto.randomUUID();
          versionSummary = {
            versionId,
            revision: nextRevision,
            createdAt: input.memoryUpdate.nowIso,
            actor: input.memoryUpdate.actor ?? "dreaming",
            operator: input.memoryUpdate.operator ?? "dreaming",
            summary:
              redactMemorySecrets(input.memoryUpdate.summary).text.trim().slice(0, 240) ||
              "Dreaming consolidation",
            lineCount: countMemoryLines(finalMemoryContent),
            charCount: finalMemoryContent.length,
          };
          baseForManifest = {
            ...manifest,
            activeVersionId: versionId,
            currentRevision: nextRevision,
            versions: [versionSummary, ...manifest.versions].slice(0, PAVRA_MEMORY_VERSIONS_MAX),
          };
        }
      }

      const nextManifest = input.buildNextManifest(baseForManifest);
      const { compact, encoded, externalPayloads, keptConflictIds } =
        await prepareCompactManifest(nextManifest);

      const subdirs: ("versions" | "conflicts")[] =
        externalPayloads.length > 0 ? ["versions", "conflicts"] : ["versions"];
      const paths = await ensureMemoryDirectoryChain(stateDir, input.binding.id, true, subdirs);

      // 0. Rank and split claims across primary `claims.json` (<= 200 exact v2.18.1 schema) and
      // `claims-overflow.json` (slots 201..2,000), and pre-validate against projected post-write
      // contents BEFORE staging `pending-tx.json` or writing `MEMORY.md`.
      let boundedClaimsStore: MemoryClaimsStore | undefined;
      let boundedOverflowStore: MemoryClaimsOverflowStore | undefined;
      let allStagedClaimsStore: MemoryClaimsStore | undefined;
      let mergedRolledOffMeta: readonly ClaimMetaEntry[] = input.rolledOffClaimMeta ?? [];
      const parsedTxNowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
      const effectiveTxNowMs = Number.isFinite(parsedTxNowMs)
        ? parsedTxNowMs
        : DateTime.toEpochMillis(DateTime.nowUnsafe());
      if (input.claimsStore) {
        const prepared = await prepareClaimsAndMetaUnlocked(input.claimsStore, {
          ...(mergedRolledOffMeta.length > 0 ? { extraMetaEntries: mergedRolledOffMeta } : {}),
          ...(input.purgeClaimMetaIds && input.purgeClaimMetaIds.size > 0
            ? { purgeClaimMetaIds: input.purgeClaimMetaIds }
            : {}),
          ...(input.claimLifecycleUpdates && input.claimLifecycleUpdates.length > 0
            ? { lifecycleUpdates: input.claimLifecycleUpdates }
            : {}),
          ...(input.rankClaimsBySalience !== undefined
            ? { rankBySalience: input.rankClaimsBySalience }
            : {}),
          nowMs: effectiveTxNowMs,
          reserveClaimsAnchorBytes: (input.dailyEntries?.length ?? 0) * 160,
          projectedThreadId: input.binding.threadId,
          ...(finalMemoryContent !== undefined
            ? { projectedMemoryContent: finalMemoryContent }
            : {}),
          ...(input.dailyEntries && input.dailyEntries.length > 0
            ? { projectedDailyEntries: input.dailyEntries }
            : {}),
          ...(input.reflectionLines && input.reflectionLines.length > 0
            ? { projectedReflectionLines: input.reflectionLines }
            : {}),
          ...(input.synthesisLines !== undefined
            ? { projectedSynthesisLines: input.synthesisLines }
            : {}),
        });
        boundedClaimsStore = { ...input.claimsStore, claims: prepared.primaryClaims };
        if (prepared.overflowClaims.length > 0) {
          boundedOverflowStore = {
            version: 1,
            bindingId: input.claimsStore.bindingId,
            claims: prepared.overflowClaims,
          };
        }
        allStagedClaimsStore = {
          version: 1,
          bindingId: input.claimsStore.bindingId,
          claims: [...prepared.primaryClaims, ...prepared.overflowClaims],
        };
        const keptIdsSet = new Set(allStagedClaimsStore.claims.map((c) => c.claimId));
        const rolledOff = input.claimsStore.claims
          .filter(
            (c) =>
              !keptIdsSet.has(c.claimId) && (c.validUntil !== undefined || c.status === "expired"),
          )
          .map((c) => {
            const hashes = fingerprintMemoryContentCandidates(c.text);
            return {
              claimId: c.claimId,
              ...(c.memoryLine !== undefined ? { memoryLine: c.memoryLine } : {}),
              ...(c.validUntil !== undefined ? { validUntil: c.validUntil } : {}),
              textHash: hashes[0]!,
              ...(hashes.length > 1 ? { bulletTextHash: hashes[1]! } : {}),
              ...(c.status === "expired" ? { expired: true as const } : {}),
            };
          });
        if (rolledOff.length > 0) {
          mergedRolledOffMeta = [...mergedRolledOffMeta, ...rolledOff];
        }
      }

      const prevClaimsRaw = await readPrivateFile(paths.claimsFile, {
        maxBytes: MAX_CLAIMS_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const prevClaimsOverflowRaw = await readPrivateFile(paths.claimsOverflowFile, {
        maxBytes: MAX_CLAIMS_OVERFLOW_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const prevClaimLifecycleRaw = await readPrivateFile(paths.claimLifecycleFile, {
        maxBytes: MAX_CLAIM_LIFECYCLE_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const prevClaimMetaRaw = await readPrivateFile(paths.claimMetaFile, {
        maxBytes: MAX_CLAIM_META_BYTES,
        privateMode: true,
      }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)));
      const homeDir = home.directory(input.binding);
      const memoryPath = NodePath.join(homeDir, "MEMORY.md");
      const prevMemoryRaw =
        finalMemoryContent !== undefined
          ? await readPrivateFile(memoryPath, {
              maxBytes: PAVRA_MEMORY_CHARS * 4 + 4096,
            }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause)))
          : null;
      const prevDailyRawMap = new Map<
        string,
        { readonly relPath: string; readonly raw: string | null }
      >();
      if (input.dailyEntries && input.dailyEntries.length > 0) {
        for (const entry of input.dailyEntries) {
          const fileName = dailyLogFileName(entry.observedAt);
          const relPath = `memory/${fileName}`;
          const dailyPath = NodePath.join(homeDir, "memory", fileName);
          if (!prevDailyRawMap.has(dailyPath)) {
            const raw = await readPrivateFile(dailyPath, { maxBytes: 512 * 1024 }).catch((cause) =>
              isMissingFileError(cause) ? null : Promise.reject(cause),
            );
            prevDailyRawMap.set(dailyPath, { relPath, raw });
          }
        }
      }
      const effectiveDeriveNowIso = nowIso || DateTime.formatIso(DateTime.nowUnsafe());
      const reflectionFileName =
        input.reflectionLines && input.reflectionLines.length > 0
          ? dreamReflectionFileName(effectiveDeriveNowIso)
          : null;
      const reflectionPath =
        reflectionFileName !== null ? NodePath.join(homeDir, "dreams", reflectionFileName) : null;
      const prevReflectionRaw =
        reflectionPath !== null
          ? await readPrivateFile(reflectionPath, { maxBytes: 256 * 1024 }).catch((cause) =>
              isMissingFileError(cause) ? null : Promise.reject(cause),
            )
          : null;
      const synthesisRelPath = "dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md";
      const synthesisPath =
        input.synthesisLines !== undefined || input.synthesisContent !== undefined
          ? NodePath.join(homeDir, "dreams", "alignment", "derived", "ALIGNMENT_SYNTHESIS.md")
          : null;
      const prevSynthesisRaw =
        synthesisPath !== null
          ? await readPrivateFile(synthesisPath, { maxBytes: 64 * 1024 }).catch((cause) =>
              isMissingFileError(cause) ? null : Promise.reject(cause),
            )
          : null;

      const preTxConflictIds = new Set(manifest.pendingConflicts.map((c) => c.conflictId));
      const cleanupStagedConflictPayloads = async () => {
        for (const payload of externalPayloads) {
          if (!preTxConflictIds.has(payload.conflictId)) {
            await NodeFSP.rm(paths.conflictFile(payload.conflictId), { force: true }).catch(
              () => {},
            );
          }
        }
      };
      const preTxManifestHash = (await readManifestRawWithHash(input.binding.id))?.rawHash ?? "";
      const preTxClaimsRawForHash =
        prevClaimsRaw ??
        (await readPrivateFile(paths.claimsFile, {
          maxBytes: MAX_CLAIMS_BYTES,
          privateMode: true,
        }).catch((cause) => (isMissingFileError(cause) ? null : Promise.reject(cause))));
      const preTxClaimsHash =
        preTxClaimsRawForHash !== null ? sha256Hex(preTxClaimsRawForHash) : "";

      // 0. Build and size-check pending-tx BEFORE writing any snapshot or external conflict
      // payload files so oversized transactions NEVER leave orphan payloads behind!
      const txId = NodeCrypto.randomUUID();
      const backupWrites: Array<{ readonly part: string; readonly raw: string }> = [];
      const derivedRollbackFiles: Array<{
        readonly relPath: string;
        readonly state: "file" | "missing";
        readonly backupPart?: string;
      }> = [];
      if (finalMemoryContent !== undefined && prevMemoryRaw !== null) {
        backupWrites.push({ part: "memory", raw: prevMemoryRaw });
      }
      if (boundedClaimsStore) {
        if (prevClaimsRaw !== null) backupWrites.push({ part: "claims", raw: prevClaimsRaw });
        if (prevClaimsOverflowRaw !== null) {
          backupWrites.push({ part: "claims-overflow", raw: prevClaimsOverflowRaw });
        }
        if (prevClaimLifecycleRaw !== null) {
          backupWrites.push({ part: "claim-lifecycle", raw: prevClaimLifecycleRaw });
        }
        if (prevClaimMetaRaw !== null) backupWrites.push({ part: "meta", raw: prevClaimMetaRaw });
      }
      let dailyBackupIdx = 0;
      for (const { relPath, raw } of prevDailyRawMap.values()) {
        if (raw !== null) {
          const part = `daily-${dailyBackupIdx}`;
          dailyBackupIdx += 1;
          backupWrites.push({ part, raw });
          derivedRollbackFiles.push({ relPath, state: "file", backupPart: part });
        } else {
          derivedRollbackFiles.push({ relPath, state: "missing" });
        }
      }
      if (reflectionFileName !== null) {
        const relPath = `dreams/${reflectionFileName}`;
        if (prevReflectionRaw !== null) {
          backupWrites.push({ part: "reflection", raw: prevReflectionRaw });
          derivedRollbackFiles.push({ relPath, state: "file", backupPart: "reflection" });
        } else {
          derivedRollbackFiles.push({ relPath, state: "missing" });
        }
      }
      if (synthesisPath !== null) {
        if (prevSynthesisRaw !== null) {
          backupWrites.push({ part: "synthesis", raw: prevSynthesisRaw });
          derivedRollbackFiles.push({
            relPath: synthesisRelPath,
            state: "file",
            backupPart: "synthesis",
          });
        } else {
          derivedRollbackFiles.push({ relPath: synthesisRelPath, state: "missing" });
        }
      }

      const requestedConflictId =
        input.resolvedConflictId ?? input.conflictClaimRollback?.resolvedConflictId;
      const resolvedConflictId =
        requestedConflictId !== undefined &&
        manifest.pendingConflicts.some((c) => c.conflictId === requestedConflictId)
          ? requestedConflictId
          : undefined;
      const dreamingLastRunAt =
        nextManifest.dreaming.lastRunAt &&
        nextManifest.dreaming.lastRunAt !== manifest.dreaming.lastRunAt
          ? nextManifest.dreaming.lastRunAt
          : undefined;
      const txPolicy = input.rollForwardOnCrash ? "roll_forward" : "rollback_unless_committed";
      const pendingTx: PendingDreamingTx = {
        version: 2,
        txId,
        bindingId: input.binding.id,
        expectedBaseRevision: postDisk.revision,
        policy: txPolicy,
        manifestHash: sha256Hex(encoded),
        expectedBaseManifestHash: preTxManifestHash,
        expectedBaseClaimsHash: preTxClaimsHash,
        ...(nowIso ? { nowIso } : {}),
        ...(finalMemoryContent !== undefined ? { memoryContent: finalMemoryContent } : {}),
        ...(versionSummary ? { versionId: versionSummary.versionId } : {}),
        preTxVersionIds: manifest.versions.map((v) => v.versionId),
        ...(boundedClaimsStore ? { claimsStore: boundedClaimsStore } : {}),
        ...(boundedOverflowStore ? { claimsOverflowStore: boundedOverflowStore } : {}),
        ...(input.claimLifecycleUpdates && input.claimLifecycleUpdates.length > 0
          ? { claimLifecycleUpdates: input.claimLifecycleUpdates.slice(0, 512) }
          : {}),
        ...(mergedRolledOffMeta.length > 0 ? { rolledOffClaimMeta: mergedRolledOffMeta } : {}),
        ...(input.purgeClaimMetaIds && input.purgeClaimMetaIds.size > 0
          ? { purgeClaimMetaIds: Array.from(input.purgeClaimMetaIds) }
          : {}),
        ...(input.dailyEntries && input.dailyEntries.length > 0
          ? { dailyEntries: input.dailyEntries }
          : {}),
        ...(input.reflectionLines && input.reflectionLines.length > 0
          ? { reflectionLines: input.reflectionLines }
          : {}),
        ...(input.synthesisLines !== undefined ? { synthesisLines: input.synthesisLines } : {}),
        ...(input.synthesisContent !== undefined
          ? { synthesisContent: input.synthesisContent.slice(0, 4_000) }
          : {}),
        ...(externalPayloads.length > 0 ? { externalConflictPayloads: externalPayloads } : {}),
        rollback: {
          ...(resolvedConflictId ? { resolvedConflictId } : {}),
          ...(dreamingLastRunAt ? { dreamingLastRunAt } : {}),
          ...(finalMemoryContent !== undefined
            ? {
                memory:
                  prevMemoryRaw !== null
                    ? { state: "file" as const, backupPart: "memory" }
                    : { state: "missing" as const },
              }
            : {}),
          ...(boundedClaimsStore
            ? {
                claims:
                  prevClaimsRaw !== null
                    ? { state: "file" as const, backupPart: "claims" }
                    : { state: "missing" as const },
                claimsOverflow:
                  prevClaimsOverflowRaw !== null
                    ? { state: "file" as const, backupPart: "claims-overflow" }
                    : { state: "missing" as const },
                claimLifecycle:
                  prevClaimLifecycleRaw !== null
                    ? { state: "file" as const, backupPart: "claim-lifecycle" }
                    : { state: "missing" as const },
                claimMeta:
                  prevClaimMetaRaw !== null
                    ? { state: "file" as const, backupPart: "meta" }
                    : { state: "missing" as const },
              }
            : {}),
          ...(derivedRollbackFiles.length > 0 ? { derivedFiles: derivedRollbackFiles } : {}),
        },
        ...(input.conflictClaimRollback
          ? { conflictClaimRollback: input.conflictClaimRollback }
          : {}),
        manifest: compact,
      };
      const pendingRaw = encodePendingTx(pendingTx) + "\n";
      if (Buffer.byteLength(pendingRaw, "utf8") > MAX_PENDING_TX_BYTES) {
        throw new AssistantFileError({ message: "Pending memory transaction exceeds size limit." });
      }

      // 1. Write immutable snapshot artifacts first; clean up newly staged artifacts on any
      // sync/write failure so orphan conflict payload files never remain on disk.
      try {
        if (versionSummary && finalMemoryContent !== undefined) {
          await writeVersionSnapshotUnlocked(input.binding.id, {
            ...versionSummary,
            content: finalMemoryContent,
          });
        }
        for (const payload of externalPayloads) {
          const payloadRaw = encodeConflictPayload(payload) + "\n";
          if (Buffer.byteLength(payloadRaw, "utf8") > MAX_CONFLICT_PAYLOAD_BYTES) {
            throw new AssistantFileError({
              message: "Memory conflict payload exceeds size limit.",
            });
          }
          await replacePrivateFile(paths.conflictFile(payload.conflictId), payloadRaw, {
            syncDir: true,
          });
        }
      } catch (cause) {
        await cleanupStagedConflictPayloads();
        if (versionSummary) {
          await NodeFSP.rm(paths.versionFile(versionSummary.versionId), { force: true }).catch(
            () => {},
          );
        }
        throw cause;
      }

      // 2. Stage durable rollback backups + pending transaction manifest before publishing files.
      const stagedMemoryPath = paths.stagedFile(txId, "memory");
      const stagedMemoryPrevPath = paths.stagedFile(txId, "memory-prev");
      const stagedClaimsPrevPath = paths.stagedFile(txId, "claims-prev");
      const stagedMetaPrevPath = paths.stagedFile(txId, "meta-prev");
      const stagedManifestPath = paths.stagedFile(txId, "manifest");
      try {
        for (const backup of backupWrites) {
          await replacePrivateFile(paths.rollbackFile(txId, backup.part), backup.raw, {
            syncDir: true,
          });
        }
        if (finalMemoryContent !== undefined) {
          if (prevMemoryRaw !== null) {
            await replacePrivateFile(stagedMemoryPrevPath, prevMemoryRaw, { syncDir: true });
          }
          await replacePrivateFile(stagedMemoryPath, finalMemoryContent, { syncDir: true });
        }
        if (boundedClaimsStore) {
          if (prevClaimsRaw !== null) {
            await replacePrivateFile(stagedClaimsPrevPath, prevClaimsRaw, { syncDir: true });
          }
          if (prevClaimMetaRaw !== null) {
            await replacePrivateFile(stagedMetaPrevPath, prevClaimMetaRaw, { syncDir: true });
          }
        }
        await replacePrivateFile(stagedManifestPath, encoded, { syncDir: true });
        await replacePrivateFile(paths.pendingTxV2File, pendingRaw, { syncDir: true });
      } catch (cause) {
        const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
          .then(() => true)
          .catch(() => false);
        if (removedPending) {
          await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
          if (versionSummary) {
            await NodeFSP.rm(paths.versionFile(versionSummary.versionId), { force: true }).catch(
              () => {},
            );
          }
          await cleanupStagedConflictPayloads();
        } else if (txPolicy === "roll_forward") {
          await replacePrivateFile(paths.rollbackAbortFile(txId), "abort\n", {
            syncDir: true,
          }).catch(() => {});
        }
        throw cause;
      }

      if (input.simulateCrashAfterStage) {
        await input.simulateCrashAfterStage();
      }

      // Final optimistic revision guard right before publishing live files so external edits
      // written during staging are never silently lost!
      if (finalMemoryContent !== undefined || input.requireBaseRevisionMatch) {
        let prePublishDisk: { readonly content: string; readonly revision: string } | null = null;
        try {
          prePublishDisk = await readDiskMemory(input.binding);
        } catch (cause) {
          if (isAssistantFileError(cause) && (await isOversizedRegularMemoryFile(input.binding))) {
            prePublishDisk = null;
          } else {
            throw cause;
          }
        }
        if (prePublishDisk === null || prePublishDisk.revision !== postDisk.revision) {
          const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedPending) {
            await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
            if (versionSummary) {
              await NodeFSP.rm(paths.versionFile(versionSummary.versionId), { force: true }).catch(
                () => {},
              );
            }
            await cleanupStagedConflictPayloads();
          } else if (txPolicy === "roll_forward") {
            await replacePrivateFile(paths.rollbackAbortFile(txId), "abort\n", {
              syncDir: true,
            }).catch(() => {});
          }
          return { conflict: true, manifest };
        }
      }

      // 3. Apply committed targets in order; roll back pre-manifest writes only when uncommitted.
      let touchedMemory = false;
      let touchedDaily = false;
      let touchedReflection = false;
      let touchedSynthesis = false;
      let touchedClaims = false;
      try {
        if (finalMemoryContent !== undefined) {
          touchedMemory = true;
          await publishStagedFileUnlocked(stagedMemoryPath, memoryPath, finalMemoryContent);
        }
        const anchors = new Map<
          string,
          { readonly sourcePath: string; readonly sourceLine: number }
        >();
        if (input.dailyEntries && input.dailyEntries.length > 0) {
          touchedDaily = true;
          for (const entry of input.dailyEntries) {
            const anchored = await appendDailyMemoryEntry({
              stateDir,
              binding: input.binding,
              threadId: input.binding.threadId,
              observedAt: entry.observedAt,
              speaker: entry.speaker,
              kind: entry.kind,
              text: entry.text,
              ...(entry.quote ? { quote: entry.quote } : {}),
              handleKey: entry.handleKey,
              ...(entry.claimId ? { claimId: entry.claimId } : {}),
              ...(entry.entryId ? { entryId: entry.entryId } : {}),
            });
            if (entry.claimId) anchors.set(entry.claimId, anchored);
          }
        }
        if (input.reflectionLines && input.reflectionLines.length > 0) {
          touchedReflection = true;
          await writeDreamReflectionFiles({
            stateDir,
            binding: input.binding,
            nowIso: effectiveDeriveNowIso,
            reflectionLines: input.reflectionLines,
            synthesisLines: [],
          });
        }
        if (input.synthesisLines !== undefined || input.synthesisContent !== undefined) {
          touchedSynthesis = true;
          await rebuildAlignmentSynthesis({
            stateDir,
            binding: input.binding,
            nowIso: effectiveDeriveNowIso,
            synthesisLines: input.synthesisLines ?? [],
            ...(input.synthesisContent !== undefined
              ? { synthesisContent: input.synthesisContent }
              : {}),
          });
        }
        if (allStagedClaimsStore) {
          const anchoredClaims: MemoryClaimsStore =
            anchors.size > 0
              ? {
                  ...allStagedClaimsStore,
                  claims: allStagedClaimsStore.claims.map((claim) => {
                    const anchor = anchors.get(claim.claimId);
                    return anchor && !claim.sourcePath
                      ? { ...claim, sourcePath: anchor.sourcePath, sourceLine: anchor.sourceLine }
                      : claim;
                  }),
                }
              : allStagedClaimsStore;
          touchedClaims = true;
          await writeClaimsUnlocked(anchoredClaims, {
            ...(mergedRolledOffMeta.length > 0 ? { extraMetaEntries: mergedRolledOffMeta } : {}),
            ...(input.purgeClaimMetaIds && input.purgeClaimMetaIds.size > 0
              ? { purgeClaimMetaIds: input.purgeClaimMetaIds }
              : {}),
            ...(input.claimLifecycleUpdates && input.claimLifecycleUpdates.length > 0
              ? { lifecycleUpdates: input.claimLifecycleUpdates }
              : {}),
            ...(input.rankClaimsBySalience !== undefined
              ? { rankBySalience: input.rankClaimsBySalience }
              : {}),
            nowMs: effectiveTxNowMs,
          });
        }
        await publishStagedFileUnlocked(stagedManifestPath, paths.manifestFile, encoded);
      } catch (cause) {
        const commitState = await classifyManifestCommit(paths.manifestFile, encoded);
        if (commitState === "committed") {
          const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedPending) {
            await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
          }
          throw cause;
        }
        if (commitState === "uncertain") {
          throw cause;
        }
        let rollbackOk = true;
        const restoreFile = async (
          filePath: string,
          prev: string | null,
          stagedPrevPath?: string,
        ) => {
          if (prev !== null && stagedPrevPath !== undefined) {
            try {
              await publishStagedFileUnlocked(stagedPrevPath, filePath, prev);
              return;
            } catch {
              // Fall through to replacePrivateFile fallback.
            }
          }
          try {
            if (prev !== null) {
              await replacePrivateFile(filePath, prev, { syncDir: true });
            } else {
              await NodeFSP.rm(filePath, { force: true });
            }
          } catch {
            rollbackOk = false;
          }
        };
        if (touchedClaims) {
          await restoreFile(paths.claimsFile, prevClaimsRaw, stagedClaimsPrevPath);
          await restoreFile(paths.claimsOverflowFile, prevClaimsOverflowRaw);
          await restoreFile(paths.claimLifecycleFile, prevClaimLifecycleRaw);
          await restoreFile(paths.claimMetaFile, prevClaimMetaRaw, stagedMetaPrevPath);
        }
        if (touchedSynthesis && synthesisPath !== null) {
          await restoreFile(synthesisPath, prevSynthesisRaw);
        }
        if (touchedReflection && reflectionPath !== null) {
          await restoreFile(reflectionPath, prevReflectionRaw);
        }
        if (touchedDaily) {
          for (const [dailyPath, entry] of prevDailyRawMap) {
            await restoreFile(dailyPath, entry.raw);
          }
        }
        if (touchedMemory) {
          await restoreFile(memoryPath, prevMemoryRaw, stagedMemoryPrevPath);
        }
        if (rollbackOk) {
          const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
            .then(() => true)
            .catch(() => false);
          if (removedPending) {
            await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
            if (versionSummary) {
              await NodeFSP.rm(paths.versionFile(versionSummary.versionId), { force: true }).catch(
                () => {},
              );
            }
            await cleanupStagedConflictPayloads();
          } else if (txPolicy === "roll_forward") {
            await replacePrivateFile(paths.rollbackAbortFile(txId), "abort\n", {
              syncDir: true,
            }).catch(() => {});
          }
        } else if (txPolicy === "roll_forward") {
          await replacePrivateFile(paths.rollbackAbortFile(txId), "abort\n", {
            syncDir: true,
          }).catch(() => {});
        }
        throw cause;
      }

      // 4. Clear pending marker & prune obsolete snapshots AFTER durable commit; cleanup errors
      // must not report failure for an already-committed transaction.
      const removedPending = await NodeFSP.rm(paths.pendingTxV2File, { force: true })
        .then(() => true)
        .catch(() => false);
      if (removedPending) {
        await cleanupRollbackFilesUnlocked(paths, txId).catch(() => {});
        await pruneOldVersions(
          input.binding.id,
          new Set(nextManifest.versions.map((v) => v.versionId)),
        ).catch(() => {});
        await pruneOldConflicts(input.binding.id, keptConflictIds).catch(() => {});
      }

      return { conflict: false, manifest: nextManifest };
    });
  }

  /**
   * Manual rollback creates a NEW immutable version and re-applies exclusion tombstones
   * so forgotten content NEVER resurrects on rollback.
   */
  async function hydratePendingConflictsUnlocked(
    bindingId: string,
    conflicts: readonly PavraMemoryConflict[],
  ): Promise<readonly PavraMemoryConflict[]> {
    return hydrateConflicts(bindingId, conflicts);
  }

  async function pruneConflictsForManifestUnlocked(
    bindingId: string,
    manifest: MemoryManifest,
  ): Promise<void> {
    const keptVersionIds = new Set(manifest.versions.map((v) => v.versionId));
    await pruneOldVersions(bindingId, keptVersionIds).catch(() => {});
    const keptConflictIds = new Set(manifest.pendingConflicts.map((c) => c.conflictId));
    await pruneOldConflicts(bindingId, keptConflictIds).catch(() => {});
  }

  async function revertForgetMemoryWriteUnlocked(input: {
    readonly binding: Binding;
    readonly expectedRevision: string;
    readonly previousContent: string;
    readonly previousManifest: MemoryManifest;
    readonly versionId: string | null;
  }): Promise<void> {
    const paths = memoryStatePaths(stateDir, input.binding.id);
    const liveDisk = await readDiskMemory(input.binding).catch(() => null);
    if (liveDisk !== null && liveDisk.revision === input.expectedRevision) {
      const memoryPath = NodePath.join(home.directory(input.binding), "MEMORY.md");
      await replacePrivateFile(memoryPath, input.previousContent, { syncDir: true });
    }
    await writeManifestUnlocked(input.previousManifest);
    if (
      input.versionId &&
      !input.previousManifest.versions.some((v) => v.versionId === input.versionId)
    ) {
      await NodeFSP.rm(paths.versionFile(input.versionId), { force: true }).catch(() => {});
    }
  }

  async function rollbackMemoryVersion(input: {
    readonly binding: Binding;
    readonly versionId: string;
    readonly baseRevision: string;
    readonly expectedVersionRevision?: string;
    readonly operator?: string;
    readonly summary?: string;
    readonly nowIso: string;
  }) {
    return withBindingMemoryLock(stateDir, input.binding.id, async () => {
      await recoverPendingTxUnlocked(input.binding);
      await reconcileLiveExclusionsUnlocked(input.binding);
      const target = await readVersionRaw(input.binding.id, input.versionId);
      if (!target) {
        throw new AssistantFileError({
          message: "Selected memory version is no longer available.",
        });
      }
      if (
        input.expectedVersionRevision !== undefined &&
        target.revision !== input.expectedVersionRevision
      ) {
        const disk = await readDiskMemory(input.binding);
        const manifest = await readManifestOrDefault(input.binding.id);
        return {
          conflict: true,
          content: disk.content,
          revision: disk.revision,
          versionId: manifest.activeVersionId,
          manifest,
          redactedCount: 0,
          excludedLinesRemoved: 0,
        };
      }
      return commitMemoryWrite({
        binding: input.binding,
        baseRevision: input.baseRevision,
        content: target.content,
        actor: "rollback",
        operator: input.operator ?? "owner",
        restoredFromVersionId: target.versionId,
        summary:
          input.summary?.trim() ||
          `Restored version from ${target.createdAt.slice(0, 16).replace("T", " ")}`,
        nowIso: input.nowIso,
        enforceExclusions: true,
      });
    });
  }

  return {
    readDiskMemory,
    readManifestRaw,
    readManifestOrDefault,
    hasPendingTx,
    writeManifest,
    hydratePendingConflictsUnlocked,
    pruneConflictsForManifestUnlocked,
    revertForgetMemoryWriteUnlocked,
    readVersion,
    listRawVersions,
    scrubHistoricalVersionsUnlocked,
    recover,
    recoverPendingOnly,
    reconcileWithDisk,
    readClaimMetaEntries,
    readClaimLifecycle,
    readClaimsOverflow: readClaimsOverflowRaw,
    readClaims,
    readAllClaims,
    writeClaims,
    writeAllClaims,
    readExclusions,
    readSideExclusions: readSideExclusionsRaw,
    readSideExclusionIndicator,
    validateExclusionsCapacity,
    writeExclusions,
    bumpSideExclusionEpochUnlocked,
    removeSideExclusions,
    readSideCapture,
    updateSideCaptureUnlocked,
    updateSideCapture,
    pruneSideCapture,
    removeSideCapture,
    readRetrievalConfig,
    readRetrievalConfigSafe,
    readRetrievalHealth,
    writeRetrievalConfig,
    writeRetrievalHealth,
    commitMemoryWrite,
    commitDreamingTransaction,
    rollbackMemoryVersion,
  };
}
