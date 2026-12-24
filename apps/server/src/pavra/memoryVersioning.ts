// oxlint-disable effecttsgo/node-builtin-import -- Server-owned versioned memory store outside the agent home, using O_NOFOLLOW and atomic rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_CLAIMS_MAX,
  PAVRA_MEMORY_CONFLICTS_MAX,
  PAVRA_MEMORY_LINES,
  PAVRA_MEMORY_VERSIONS_MAX,
  PavraDreamRunSummary,
  PavraMemoryActor,
  PavraMemoryClaim,
  PavraMemoryConflict,
  PavraMemoryVersionDetail,
  PavraMemoryVersionSummary,
  type PavraRetrievalConfigPublic,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  assistantHome,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  canonicalEvidenceHandleKey,
  filterExcludedMemoryLines,
  fingerprintMemoryContent,
  fingerprintSourceHandle,
  redactMemorySecrets,
  sha256Hex,
  type ExclusionLookup,
} from "./memoryRedaction.ts";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());

const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_REJECTED_CANDIDATES = 128;
const MAX_EXCLUSIONS = 512;

const RejectedCandidate = Schema.Struct({
  fingerprint: hex64,
  rejectedAt: IsoDateTime,
});

const DreamingCursorState = Schema.Struct({
  cursorAt: Schema.NullOr(IsoDateTime),
  cursorSeq: NonNegativeInt,
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunSummary: Schema.NullOr(PavraDreamRunSummary),
  dailyRunDate: Schema.NullOr(Schema.String.check(Schema.isMaxLength(16))),
  dailyRunCount: NonNegativeInt,
  rejectedCandidates: Schema.Array(RejectedCandidate).check(
    Schema.isMaxLength(MAX_REJECTED_CANDIDATES),
  ),
});

export const MemoryManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  memoryPaused: Schema.Boolean,
  activeVersionId: Schema.NullOr(uuid),
  currentRevision: hex64,
  versions: Schema.Array(PavraMemoryVersionSummary).check(
    Schema.isMaxLength(PAVRA_MEMORY_VERSIONS_MAX),
  ),
  dreaming: DreamingCursorState,
  pendingConflicts: Schema.Array(PavraMemoryConflict).check(
    Schema.isMaxLength(PAVRA_MEMORY_CONFLICTS_MAX),
  ),
});
export type MemoryManifest = typeof MemoryManifestSchema.Type;

export const MemoryClaimsStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  claims: Schema.Array(PavraMemoryClaim).check(Schema.isMaxLength(PAVRA_MEMORY_CLAIMS_MAX)),
});
export type MemoryClaimsStore = typeof MemoryClaimsStoreSchema.Type;

export const MemoryExclusionEntrySchema = Schema.Struct({
  id: uuid,
  scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceHandleHash: Schema.optionalKey(hex64),
  contentHash: Schema.optionalKey(hex64),
  createdAt: IsoDateTime,
});
export type MemoryExclusionEntry = typeof MemoryExclusionEntrySchema.Type;

export const MemoryExclusionsStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  exclusions: Schema.Array(MemoryExclusionEntrySchema).check(Schema.isMaxLength(MAX_EXCLUSIONS)),
});
export type MemoryExclusionsStore = typeof MemoryExclusionsStoreSchema.Type;

const StoredRetrievalEndpointSchema = Schema.Struct({
  enabled: Schema.Boolean,
  baseUrl: Schema.String.check(Schema.isMaxLength(512)),
  model: Schema.String.check(Schema.isMaxLength(160)),
  apiKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
});

export const StoredRetrievalConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  embedding: StoredRetrievalEndpointSchema,
  rerank: StoredRetrievalEndpointSchema,
  degradedToLexical: Schema.Boolean,
  lastError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
});
export type StoredRetrievalConfig = typeof StoredRetrievalConfigSchema.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(MemoryManifestSchema));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(MemoryManifestSchema));
const decodeVersion = Schema.decodeUnknownSync(Schema.fromJsonString(PavraMemoryVersionDetail));
const encodeVersion = Schema.encodeSync(Schema.fromJsonString(PavraMemoryVersionDetail));
const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(MemoryClaimsStoreSchema));
const encodeClaims = Schema.encodeSync(Schema.fromJsonString(MemoryClaimsStoreSchema));
const decodeExclusions = Schema.decodeUnknownSync(
  Schema.fromJsonString(MemoryExclusionsStoreSchema),
);
const encodeExclusions = Schema.encodeSync(Schema.fromJsonString(MemoryExclusionsStoreSchema));
const decodeRetrieval = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredRetrievalConfigSchema),
);
const encodeRetrieval = Schema.encodeSync(Schema.fromJsonString(StoredRetrievalConfigSchema));

const EMPTY_REVISION = sha256Hex("");

export function memoryStatePaths(stateDir: string, bindingId: string) {
  if (!isUuid(bindingId)) {
    throw new AssistantFileError({ message: "Invalid assistant binding identifier." });
  }
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const memoryStateRoot = NodePath.join(pavraRoot, "memory-state");
  const dir = NodePath.join(memoryStateRoot, bindingId);
  const versionsDir = NodePath.join(dir, "versions");
  return {
    pavraRoot,
    memoryStateRoot,
    dir,
    versionsDir,
    manifestFile: NodePath.join(dir, "manifest.json"),
    claimsFile: NodePath.join(dir, "claims.json"),
    exclusionsFile: NodePath.join(dir, "exclusions.json"),
    retrievalConfigFile: NodePath.join(dir, "retrieval-config.json"),
    versionFile: (versionId: string) => {
      if (!isUuid(versionId)) {
        throw new AssistantFileError({ message: "Invalid memory version identifier." });
      }
      return NodePath.join(versionsDir, `${versionId}.json`);
    },
  };
}

function defaultManifest(bindingId: string, revision = EMPTY_REVISION): MemoryManifest {
  return {
    version: 1,
    bindingId,
    memoryPaused: false,
    activeVersionId: null,
    currentRevision: revision,
    versions: [],
    dreaming: {
      cursorAt: null,
      cursorSeq: 0,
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
    embedding: { enabled: false, baseUrl: "", model: "" },
    rerank: { enabled: false, baseUrl: "", model: "" },
    degradedToLexical: false,
  };
}

export function toPublicRetrievalConfig(stored: StoredRetrievalConfig): PavraRetrievalConfigPublic {
  const hybridConfigured =
    (stored.embedding.enabled && Boolean(stored.embedding.baseUrl.trim())) ||
    (stored.rerank.enabled && Boolean(stored.rerank.baseUrl.trim()));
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
    activeMode: hybridConfigured && !stored.degradedToLexical ? "hybrid" : "lexical",
    degradedToLexical: stored.degradedToLexical,
    ...(stored.lastError ? { lastError: stored.lastError } : {}),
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

export function buildExclusionLookup(store: MemoryExclusionsStore): ExclusionLookup {
  const contentHashes = new Set<string>();
  const sourceHandleHashes = new Set<string>();
  for (const entry of store.exclusions) {
    if (entry.contentHash) contentHashes.add(entry.contentHash);
    if (entry.sourceHandleHash) sourceHandleHashes.add(entry.sourceHandleHash);
  }
  return { contentHashes, sourceHandleHashes };
}

export function isClaimExcluded(claim: PavraMemoryClaim, lookup: ExclusionLookup): boolean {
  if (lookup.contentHashes.has(fingerprintMemoryContent(claim.text))) return true;
  if (lookup.sourceHandleHashes.has(fingerprintSourceHandle(`claim:${claim.claimId}`))) return true;
  for (const handle of claim.evidenceHandles) {
    if (
      lookup.sourceHandleHashes.has(fingerprintSourceHandle(canonicalEvidenceHandleKey(handle)))
    ) {
      return true;
    }
  }
  return false;
}

async function ensureMemoryDirs(stateDir: string, bindingId: string, create: boolean) {
  const paths = memoryStatePaths(stateDir, bindingId);
  for (const dir of [paths.pavraRoot, paths.memoryStateRoot, paths.dir, paths.versionsDir]) {
    await ensureLocalDirectory(dir, create, { privateMode: true });
  }
  return paths;
}

/** Fast check used by turnContext, journalSchedule, and Dreaming without mutating disk. */
export async function readMemoryPaused(stateDir: string, bindingId: string): Promise<boolean> {
  if (!isUuid(bindingId)) return false;
  const paths = memoryStatePaths(stateDir, bindingId);
  try {
    const raw = await readPrivateFile(paths.manifestFile, {
      maxBytes: MAX_STATE_BYTES,
      privateMode: true,
    });
    const manifest = decodeManifest(raw);
    return manifest.bindingId === bindingId ? manifest.memoryPaused : false;
  } catch (cause) {
    if (isMissingFileError(cause)) return false;
    return false;
  }
}

async function cleanupTmpInDir(dir: string): Promise<void> {
  try {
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

export function memoryVersionStore(stateDir: string) {
  const home = assistantHome(stateDir, "personal");

  async function readDiskMemory(binding: Binding) {
    const { content, revision } = await home.readMemory(binding);
    return { content, revision };
  }

  async function readManifestRaw(bindingId: string): Promise<MemoryManifest | null> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
      await ensureLocalDirectory(paths.dir, false, { privateMode: true });
      const raw = await readPrivateFile(paths.manifestFile, {
        maxBytes: MAX_STATE_BYTES,
        privateMode: true,
      });
      const parsed = decodeManifest(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Memory manifest belongs to another binding." });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      throw cause;
    }
  }

  async function writeManifest(manifest: MemoryManifest): Promise<void> {
    const paths = await ensureMemoryDirs(stateDir, manifest.bindingId, true);
    await replacePrivateFile(paths.manifestFile, encodeManifest(manifest) + "\n", {
      syncDir: true,
    });
  }

  async function readVersion(
    bindingId: string,
    versionId: string,
  ): Promise<PavraMemoryVersionDetail | null> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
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

  async function writeVersionSnapshot(
    bindingId: string,
    detail: PavraMemoryVersionDetail,
  ): Promise<void> {
    const paths = await ensureMemoryDirs(stateDir, bindingId, true);
    await replacePrivateFile(paths.versionFile(detail.versionId), encodeVersion(detail) + "\n", {
      syncDir: true,
    });
  }

  async function pruneOldVersions(bindingId: string, keptIds: ReadonlySet<string>): Promise<void> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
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

  async function recover(binding: Binding, nowIso: string): Promise<MemoryManifest> {
    const paths = memoryStatePaths(stateDir, binding.id);
    await cleanupTmpInDir(paths.dir);
    await cleanupTmpInDir(paths.versionsDir);
    return reconcileWithDisk(binding, nowIso);
  }

  async function reconcileWithDisk(binding: Binding, nowIso: string): Promise<MemoryManifest> {
    const disk = await readDiskMemory(binding);
    const existing = await readManifestRaw(binding.id);
    if (!existing) {
      if (!disk.content) {
        return defaultManifest(binding.id, disk.revision);
      }
      const versionId = NodeCrypto.randomUUID();
      const summary: PavraMemoryVersionSummary = {
        versionId,
        revision: disk.revision,
        createdAt: nowIso,
        actor: "import",
        summary: "Imported existing MEMORY.md",
        lineCount: countMemoryLines(disk.content),
        charCount: disk.content.length,
      };
      const detail: PavraMemoryVersionDetail = { ...summary, content: disk.content };
      await writeVersionSnapshot(binding.id, detail);
      const manifest: MemoryManifest = {
        ...defaultManifest(binding.id, disk.revision),
        activeVersionId: versionId,
        versions: [summary],
      };
      await writeManifest(manifest);
      return manifest;
    }
    if (existing.currentRevision === disk.revision) {
      return existing;
    }
    // External edit (for example via agent file tools): capture it as an immutable version
    // so history stays continuous and subsequent optimistic baseRevision checks match disk.
    const versionId = NodeCrypto.randomUUID();
    const summary: PavraMemoryVersionSummary = {
      versionId,
      revision: disk.revision,
      createdAt: nowIso,
      actor: "import",
      summary: "Captured external MEMORY.md edit",
      lineCount: countMemoryLines(disk.content),
      charCount: disk.content.length,
    };
    await writeVersionSnapshot(binding.id, { ...summary, content: disk.content });
    const versions = [summary, ...existing.versions].slice(0, PAVRA_MEMORY_VERSIONS_MAX);
    const updated: MemoryManifest = {
      ...existing,
      activeVersionId: versionId,
      currentRevision: disk.revision,
      versions,
    };
    await writeManifest(updated);
    await pruneOldVersions(binding.id, new Set(versions.map((v) => v.versionId)));
    return updated;
  }

  async function readClaims(bindingId: string): Promise<MemoryClaimsStore> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
      const raw = await readPrivateFile(paths.claimsFile, {
        maxBytes: MAX_STATE_BYTES,
        privateMode: true,
      });
      const parsed = decodeClaims(raw);
      if (parsed.bindingId !== bindingId) {
        throw new AssistantFileError({ message: "Memory claims belong to another binding." });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return { version: 1, bindingId, claims: [] };
      throw cause;
    }
  }

  async function writeClaims(store: MemoryClaimsStore): Promise<void> {
    const paths = await ensureMemoryDirs(stateDir, store.bindingId, true);
    const bounded: MemoryClaimsStore = {
      ...store,
      claims: store.claims.slice(0, PAVRA_MEMORY_CLAIMS_MAX),
    };
    await replacePrivateFile(paths.claimsFile, encodeClaims(bounded) + "\n", { syncDir: true });
  }

  async function readExclusions(bindingId: string): Promise<MemoryExclusionsStore> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
      const raw = await readPrivateFile(paths.exclusionsFile, {
        maxBytes: MAX_STATE_BYTES,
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

  async function writeExclusions(store: MemoryExclusionsStore): Promise<void> {
    const paths = await ensureMemoryDirs(stateDir, store.bindingId, true);
    const bounded: MemoryExclusionsStore = {
      ...store,
      exclusions: store.exclusions.slice(0, MAX_EXCLUSIONS),
    };
    await replacePrivateFile(paths.exclusionsFile, encodeExclusions(bounded) + "\n", {
      syncDir: true,
    });
  }

  async function readRetrievalConfig(bindingId: string): Promise<StoredRetrievalConfig> {
    const paths = memoryStatePaths(stateDir, bindingId);
    try {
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

  async function writeRetrievalConfig(config: StoredRetrievalConfig): Promise<void> {
    const paths = await ensureMemoryDirs(stateDir, config.bindingId, true);
    await replacePrivateFile(paths.retrievalConfigFile, encodeRetrieval(config) + "\n", {
      syncDir: true,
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
    const manifest = await reconcileWithDisk(input.binding, input.nowIso);
    const current = await readDiskMemory(input.binding);
    if (input.baseRevision !== current.revision) {
      return {
        conflict: true,
        content: current.content,
        revision: current.revision,
        versionId: manifest.activeVersionId,
        manifest,
        redactedCount: 0,
        excludedLinesRemoved: 0,
      };
    }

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
      summary: input.summary.trim().slice(0, 240) || "Updated MEMORY.md",
      lineCount: countMemoryLines(finalContent),
      charCount: finalContent.length,
    };

    // 1. Write immutable version snapshot first with dir sync.
    await writeVersionSnapshot(input.binding.id, { ...summaryEntry, content: finalContent });

    // 2. Atomically replace MEMORY.md with dir sync.
    const memoryPath = NodePath.join(home.directory(input.binding), "MEMORY.md");
    await replacePrivateFile(memoryPath, finalContent, { syncDir: true });

    // 3. Atomically swap manifest.json retaining up to 24 versions.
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
    await writeManifest(nextManifest);

    // 4. Prune oldest immutable version files safely AFTER manifest commit.
    await pruneOldVersions(input.binding.id, new Set(versions.map((v) => v.versionId)));

    return {
      conflict: false,
      content: finalContent,
      revision: nextRevision,
      versionId,
      manifest: nextManifest,
      redactedCount: redacted.redactedCount,
      excludedLinesRemoved,
    };
  }

  /**
   * Manual rollback creates a NEW immutable version and re-applies exclusion tombstones
   * so forgotten content NEVER resurrects on rollback.
   */
  async function rollbackMemoryVersion(input: {
    readonly binding: Binding;
    readonly versionId: string;
    readonly baseRevision: string;
    readonly operator?: string;
    readonly summary?: string;
    readonly nowIso: string;
  }) {
    const target = await readVersion(input.binding.id, input.versionId);
    if (!target) {
      throw new AssistantFileError({ message: "Selected memory version is no longer available." });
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
  }

  return {
    readDiskMemory,
    readManifestRaw,
    writeManifest,
    readVersion,
    recover,
    reconcileWithDisk,
    readClaims,
    writeClaims,
    readExclusions,
    writeExclusions,
    readRetrievalConfig,
    writeRetrievalConfig,
    commitMemoryWrite,
    rollbackMemoryVersion,
  };
}
