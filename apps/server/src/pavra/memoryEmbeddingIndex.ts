// oxlint-disable effecttsgo/node-builtin-import -- Persistent Float32 base64 embedding index sidecar for 100% corpus semantic recall (Muse 05-vm-memory-db §2).
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { PavraRetrievalIndexStats } from "@t3tools/contracts/pavraMemory";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { memoryStatePaths } from "./memoryVersioning.ts";
import { withBindingMemoryLock } from "./memoryWriteCoordinator.ts";

const MAX_EMBEDDING_INDEX_BYTES = 96 * 1024 * 1024;
const MAX_INDEX_ENTRIES = 20_000;

const IndexedVectorEntrySchema = Schema.Struct({
  contentHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  dim: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_192 })),
  vectorB64: Schema.String.check(Schema.isMinLength(4), Schema.isMaxLength(64 * 1024)),
  updatedAt: Schema.String.check(Schema.isMaxLength(64)),
  originThreadIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(Schema.isMaxLength(16)),
  ),
  sourceHandles: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(32)),
  ),
  active: Schema.optionalKey(Schema.Boolean),
});

const StoredEmbeddingIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: Schema.String.check(Schema.isUUID()),
  modelKey: Schema.String.check(Schema.isMaxLength(700)),
  embeddingModel: Schema.String.check(Schema.isMaxLength(160)),
  embeddingDim: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_192 })),
  lastReindexedAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  totalEntries: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  activeIndexedEntries: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  entries: Schema.Array(IndexedVectorEntrySchema).check(Schema.isMaxLength(MAX_INDEX_ENTRIES)),
});
export type StoredEmbeddingIndex = typeof StoredEmbeddingIndexSchema.Type;
export type IndexedVectorEntry = typeof IndexedVectorEntrySchema.Type;

const decodeIndex = Schema.decodeUnknownSync(Schema.fromJsonString(StoredEmbeddingIndexSchema));
const encodeIndex = Schema.encodeSync(Schema.fromJsonString(StoredEmbeddingIndexSchema));

export function buildEmbeddingModelKey(baseUrl: string, model: string): string {
  return `${baseUrl.trim().replace(/\/+$/u, "")}\0${model.trim() || "default"}`;
}

export function encodeFloat32Vector(vector: readonly number[]): string {
  const f32 = new Float32Array(vector.length);
  let normSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    f32[i] = v;
    normSq += v * v;
  }
  // Store unit-normalized float32 vectors so cosine similarity is a single fast dot product.
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < f32.length; i += 1) {
      f32[i] = f32[i]! * invNorm;
    }
  }
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString("base64");
}

export function decodeFloat32Vector(base64: string, expectedDim: number): Float32Array | null {
  try {
    const buf = Buffer.from(base64, "base64");
    if (buf.byteLength !== expectedDim * 4) return null;
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Float32Array(copy.buffer);
  } catch {
    return null;
  }
}

export function dotCosineNormalized(
  queryNormalized: Float32Array,
  docNormalized: Float32Array,
): number {
  if (queryNormalized.length === 0 || queryNormalized.length !== docNormalized.length) return 0;
  let dot = 0;
  for (let i = 0; i < queryNormalized.length; i += 1) {
    dot += queryNormalized[i]! * docNormalized[i]!;
  }
  return Number.isFinite(dot) ? Math.max(0, Math.min(1, dot)) : 0;
}

export function normalizeQueryVector(vector: readonly number[]): Float32Array {
  const f32 = new Float32Array(vector.length);
  let normSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    f32[i] = v;
    normSq += v * v;
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < f32.length; i += 1) {
      f32[i] = f32[i]! * invNorm;
    }
  }
  return f32;
}

function embeddingIndexPath(stateDir: string, bindingId: string): string {
  return NodePath.join(memoryStatePaths(stateDir, bindingId).dir, "embeddings-index.json");
}
void embeddingIndexPath;

async function ensureIndexDirs(stateDir: string, bindingId: string, create: boolean) {
  const paths = memoryStatePaths(stateDir, bindingId);
  for (const dir of [paths.pavraRoot, paths.memoryStateRoot, paths.dir]) {
    await ensureLocalDirectory(dir, create, { privateMode: true });
  }
  return NodePath.join(paths.dir, "embeddings-index.json");
}

export function memoryEmbeddingIndexStore(stateDir: string) {
  async function read(bindingId: string): Promise<StoredEmbeddingIndex | null> {
    try {
      const filePath = await ensureIndexDirs(stateDir, bindingId, false);
      const raw = await readPrivateFile(filePath, {
        maxBytes: MAX_EMBEDDING_INDEX_BYTES,
        privateMode: true,
      });
      const parsed = decodeIndex(raw);
      if (parsed.bindingId !== bindingId) return null;
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return null;
      // Treat a corrupted cache sidecar as disposable (can always be rebuilt from Markdown files).
      return null;
    }
  }

  async function write(index: StoredEmbeddingIndex): Promise<void> {
    await writeIfFenced(index);
  }

  /**
   * Atomically persists the embedding index under the per-binding write lock ONLY if
   * `shouldCommit()` still approves (e.g. !memoryPaused, exclusionEpoch unchanged,
   * configRevision unchanged). Returns `{ written, persistedCount }` honestly.
   */
  async function writeIfFenced(
    index: StoredEmbeddingIndex,
    shouldCommit?: () => Promise<boolean>,
    activeHashes?: ReadonlySet<string>,
  ): Promise<{ readonly written: boolean; readonly persistedCount: number }> {
    return withBindingMemoryLock(stateDir, index.bindingId, async () => {
      if (shouldCommit && !(await shouldCommit())) {
        return { written: false, persistedCount: 0 };
      }
      const filePath = await ensureIndexDirs(stateDir, index.bindingId, true);
      const boundedEntries = index.entries
        .slice(0, MAX_INDEX_ENTRIES)
        .map((entry) =>
          activeHashes !== undefined
            ? { ...entry, active: activeHashes.has(entry.contentHash) }
            : entry,
        );
      const actualActivePersisted = activeHashes
        ? boundedEntries.reduce((acc, entry) => acc + (entry.active === true ? 1 : 0), 0)
        : index.activeIndexedEntries !== undefined
          ? Math.min(index.activeIndexedEntries, boundedEntries.length)
          : boundedEntries.length;
      const bounded: StoredEmbeddingIndex = {
        ...index,
        ...(index.activeIndexedEntries !== undefined || activeHashes !== undefined
          ? { activeIndexedEntries: actualActivePersisted }
          : {}),
        entries: boundedEntries,
      };
      const encoded = encodeIndex(bounded) + "\n";
      if (Buffer.byteLength(encoded, "utf8") > MAX_EMBEDDING_INDEX_BYTES) {
        throw new AssistantFileError({ message: "Embedding index exceeds maximum size." });
      }
      await replacePrivateFile(filePath, encoded, { syncDir: true });
      return { written: true, persistedCount: actualActivePersisted };
    });
  }

  async function scrubContentHashes(
    bindingId: string,
    excludedHashes: ReadonlySet<string>,
    options?: {
      readonly sourceHandles?: ReadonlySet<string>;
      readonly originThreadId?: string;
    },
  ): Promise<number> {
    const hasHandles = Boolean(options?.sourceHandles && options.sourceHandles.size > 0);
    const originExact = options?.originThreadId;
    if (excludedHashes.size === 0 && !hasHandles && !originExact) return 0;
    return withBindingMemoryLock(stateDir, bindingId, async () => {
      const filePath = await ensureIndexDirs(stateDir, bindingId, false).catch((cause) => {
        if (isMissingFileError(cause)) return null;
        throw cause;
      });
      if (!filePath) return 0;
      let current: StoredEmbeddingIndex;
      try {
        const raw = await readPrivateFile(filePath, {
          maxBytes: MAX_EMBEDDING_INDEX_BYTES,
          privateMode: true,
        });
        const parsed = decodeIndex(raw);
        if (parsed.bindingId !== bindingId) {
          await NodeFSP.unlink(filePath).catch((unlinkErr) => {
            if (!isMissingFileError(unlinkErr)) throw unlinkErr;
          });
          return 0;
        }
        current = parsed;
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        // Disposable cache unreadable or corrupt: unlink it so stale private vectors can NEVER
        // reappear if permissions recover later; propagate if unlink also fails!
        try {
          await NodeFSP.unlink(filePath);
          return 0;
        } catch (unlinkErr) {
          if (isMissingFileError(unlinkErr)) return 0;
          throw new AssistantFileError({
            message: "Could not clear unreadable embedding index during memory cleanup.",
          });
        }
      }
      const kept = current.entries.filter((entry) => {
        if (excludedHashes.has(entry.contentHash)) return false;
        if (
          originExact &&
          (!entry.originThreadIds ||
            entry.originThreadIds.length === 0 ||
            entry.originThreadIds.includes(originExact))
        ) {
          return false;
        }
        if (
          hasHandles &&
          entry.sourceHandles?.some((handle) => options!.sourceHandles!.has(handle))
        ) {
          return false;
        }
        return true;
      });
      const removed = current.entries.length - kept.length;
      if (removed === 0) return 0;
      const trackedActive = current.entries.some((entry) => entry.active !== undefined);
      const nextActiveIndexed = trackedActive
        ? kept.filter((entry) => entry.active === true).length
        : current.activeIndexedEntries !== undefined
          ? Math.max(0, Math.min(current.activeIndexedEntries - removed, kept.length))
          : undefined;
      const next: StoredEmbeddingIndex = {
        ...current,
        ...(nextActiveIndexed !== undefined ? { activeIndexedEntries: nextActiveIndexed } : {}),
        entries: kept,
      };
      await replacePrivateFile(filePath, encodeIndex(next) + "\n", { syncDir: true });
      return removed;
    });
  }

  async function clear(bindingId: string): Promise<void> {
    return withBindingMemoryLock(stateDir, bindingId, async () => {
      try {
        const filePath = await ensureIndexDirs(stateDir, bindingId, false);
        await NodeFSP.rm(filePath, { force: true });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw cause;
      }
    });
  }

  async function readStats(bindingId: string): Promise<PavraRetrievalIndexStats | null> {
    const current = await read(bindingId);
    if (!current) return null;
    const totalEntries = current.totalEntries ?? current.entries.length;
    const indexedEntries =
      current.activeIndexedEntries !== undefined
        ? Math.min(current.activeIndexedEntries, current.entries.length, totalEntries)
        : Math.min(current.entries.length, totalEntries);
    return {
      indexedEntries,
      totalEntries,
      ...(current.embeddingModel ? { embeddingModel: current.embeddingModel } : {}),
      ...(current.embeddingDim > 0 ? { embeddingDim: current.embeddingDim } : {}),
      ...(current.lastReindexedAt ? { lastReindexedAt: current.lastReindexedAt } : {}),
    };
  }

  return { read, write, writeIfFenced, scrubContentHashes, clear, readStats };
}
