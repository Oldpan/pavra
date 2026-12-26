// oxlint-disable effecttsgo/node-builtin-import -- Persist Phase-2 fencing tombstones and room delivery receipts in private 0600 sibling files so 2.12.0 rollback never breaks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PavraTaskId, PavraWorkerKind, PavraWorkerName } from "@t3tools/contracts/pavraAssistant";
import * as Schema from "effect/Schema";
import {
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { taskDeliveries, taskText } from "./taskLedger.ts";

export const MAX_CANCELLED_REQUEST_KEYS_PER_WORKER = 64;
export const MAX_ROOM_DELIVERY_RECEIPTS = 512;
const DEFAULT_TOMBSTONE_RETENTION_MS = 15 * 60_000;
const MAX_FENCING_BYTES = 2 * 1024 * 1024;
// Strictly bounded headroom reserved exclusively for stamping the ~42-byte top-level
// `legacyTombstoneObservedAt` timestamp onto a legacy ledger already within `MAX_FENCING_BYTES`.
const MAX_FENCING_MIGRATION_HEADROOM_BYTES = 256;
const MAX_ROOM_DELIVERIES_BYTES = 8 * 1024 * 1024;

export function resolveTombstoneRetentionMs(uncertaintyWindowMs: number): number {
  return Math.max(uncertaintyWindowMs * 4, DEFAULT_TOMBSTONE_RETENTION_MS);
}

const PendingSendTimestampSchema = Schema.Struct({
  key: PavraTaskId,
  recordedAtMs: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
});

export const PendingDispatchSchema = Schema.Struct({
  requestKey: PavraTaskId,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
  generation: NonNegativeInt,
  startedAt: IsoDateTime,
  text: taskText,
  textDigest: Schema.optionalKey(PavraTaskId),
  origin: Schema.optionalKey(Schema.Literals(["personal", "room"])),
  roomTrigger: Schema.optionalKey(
    Schema.Struct({
      authorKind: Schema.Literals(["owner", "member"]),
      roomTitle: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    }),
  ),
  cancelRequested: Schema.optionalKey(Schema.Boolean),
});
export type PendingDispatch = typeof PendingDispatchSchema.Type;

export const CancelledRequestKeyEntrySchema = Schema.Struct({
  key: PavraTaskId,
  recordedAt: IsoDateTime,
});
export type CancelledRequestKeyEntry = typeof CancelledRequestKeyEntrySchema.Type;

export const StoredCancelledRequestKeySchema = Schema.Union([
  CancelledRequestKeyEntrySchema,
  PavraTaskId,
]);
export type StoredCancelledRequestKey = typeof StoredCancelledRequestKeySchema.Type;

const TaskFencingStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  machineId: PavraTaskId,
  pendingSendTimestamps: Schema.Record(PavraTaskId, PendingSendTimestampSchema),
  // Preserve all unexpired tombstones on read/write; capacity is enforced via backpressure on new
  // room sends rather than silently dropping active tombstones.
  cancelledRequestKeys: Schema.Record(PavraTaskId, Schema.Array(StoredCancelledRequestKeySchema)),
  // Compact top-level observation timestamp (epoch ms) for legacy plain-string tombstones so
  // large ledgers never blow past the 2 MiB cap by expanding strings into per-entry objects.
  legacyTombstoneObservedAt: Schema.optionalKey(
    Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  pendingDispatches: Schema.optionalKey(Schema.Record(PavraTaskId, PendingDispatchSchema)),
});
export type TaskFencingState = typeof TaskFencingStateSchema.Type;

const RoomWorkerDeliveryReceiptSchema = Schema.Struct({
  workerId: PavraTaskId,
  requestKey: PavraTaskId,
  generation: NonNegativeInt,
  status: Schema.Literals(["completed", "failed", "cancelled"]),
  assistant: ThreadId,
  machineId: PavraTaskId,
  workerName: Schema.optionalKey(PavraWorkerName),
  workerThreadId: Schema.optionalKey(ThreadId),
  workerProjectId: Schema.optionalKey(ProjectId),
  workerKind: Schema.optionalKey(PavraWorkerKind),
  reply: Schema.optionalKey(taskText),
  error: Schema.optionalKey(taskText),
  deliverables: Schema.optionalKey(taskDeliveries),
  finishedAt: IsoDateTime,
});
export type RoomWorkerDeliveryReceipt = typeof RoomWorkerDeliveryReceiptSchema.Type;

const RoomWorkerDeliveriesStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  machineId: PavraTaskId,
  receipts: Schema.Record(PavraTaskId, RoomWorkerDeliveryReceiptSchema),
});
export type RoomWorkerDeliveriesState = typeof RoomWorkerDeliveriesStateSchema.Type;

const fencingJson = Schema.fromJsonString(TaskFencingStateSchema);
const decodeFencing = Schema.decodeUnknownSync(fencingJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeFencing = Schema.encodeSync(fencingJson);

const deliveriesJson = Schema.fromJsonString(RoomWorkerDeliveriesStateSchema);
const decodeDeliveries = Schema.decodeUnknownSync(deliveriesJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeDeliveries = Schema.encodeSync(deliveriesJson);

function emptyTaskFencingState(machineId: string): TaskFencingState {
  return {
    version: 1,
    machineId,
    pendingSendTimestamps: {},
    cancelledRequestKeys: {},
  };
}

function emptyRoomWorkerDeliveriesState(machineId: string): RoomWorkerDeliveriesState {
  return {
    version: 1,
    machineId,
    receipts: {},
  };
}

function cancelledRequestKeyOf(entry: StoredCancelledRequestKey): string {
  return typeof entry === "string" ? entry : entry.key;
}

function hasAnyLegacyPlainStringTombstones(
  cancelledRequestKeys: Readonly<Record<string, readonly StoredCancelledRequestKey[]>>,
): boolean {
  for (const entries of Object.values(cancelledRequestKeys)) {
    for (const entry of entries) {
      if (typeof entry === "string") return true;
    }
  }
  return false;
}

function isCancelledRequestKeyExpired(
  entry: StoredCancelledRequestKey,
  nowMs: number,
  retentionMs: number,
  legacyTombstoneObservedAt?: number,
): boolean {
  if (typeof entry === "string") {
    return (
      legacyTombstoneObservedAt !== undefined &&
      Number.isFinite(legacyTombstoneObservedAt) &&
      nowMs - legacyTombstoneObservedAt >= retentionMs
    );
  }
  const recordedMs = Date.parse(entry.recordedAt);
  return Number.isFinite(recordedMs) && nowMs - recordedMs >= retentionMs;
}

export function hasCancelledRequestKey(
  state: TaskFencingState,
  workerId: string,
  requestKey: string,
): boolean {
  const existing = state.cancelledRequestKeys[workerId];
  if (!existing || existing.length === 0) return false;
  return existing.some((entry) => cancelledRequestKeyOf(entry) === requestKey);
}

export function countUnexpiredCancelledRequestKeys(
  state: TaskFencingState,
  workerId: string,
  nowMs: number,
  retentionMs: number,
): number {
  const existing = state.cancelledRequestKeys[workerId];
  if (!existing || existing.length === 0) return 0;
  let count = 0;
  for (const entry of existing) {
    if (!isCancelledRequestKeyExpired(entry, nowMs, retentionMs, state.legacyTombstoneObservedAt)) {
      count += 1;
    }
  }
  return count;
}

export function migrateLegacyCancelledRequestKeys(
  state: TaskFencingState,
  observedAtMs: number,
): TaskFencingState {
  const hasLegacy = hasAnyLegacyPlainStringTombstones(state.cancelledRequestKeys);
  if (hasLegacy) {
    if (state.legacyTombstoneObservedAt !== undefined) {
      return state;
    }
    return {
      ...state,
      legacyTombstoneObservedAt: observedAtMs,
    };
  }
  if (state.legacyTombstoneObservedAt !== undefined) {
    const { legacyTombstoneObservedAt: _cleared, ...rest } = state;
    return rest;
  }
  return state;
}

export function pruneExpiredCancelledRequestKeys(
  state: TaskFencingState,
  nowMs: number,
  retentionMs: number,
  workerId?: string,
): TaskFencingState {
  const workerIds =
    workerId !== undefined
      ? Object.hasOwn(state.cancelledRequestKeys, workerId)
        ? [workerId]
        : []
      : Object.keys(state.cancelledRequestKeys);
  let changed = false;
  const nextCancelled = { ...state.cancelledRequestKeys };
  for (const id of workerIds) {
    const entries = nextCancelled[id];
    if (!entries) continue;
    const kept = entries.filter(
      (entry) =>
        !isCancelledRequestKeyExpired(entry, nowMs, retentionMs, state.legacyTombstoneObservedAt),
    );
    if (kept.length !== entries.length) {
      changed = true;
      if (kept.length === 0) {
        delete nextCancelled[id];
      } else {
        nextCancelled[id] = kept;
      }
    }
  }
  const shouldClearLegacyObservedAt =
    state.legacyTombstoneObservedAt !== undefined &&
    !hasAnyLegacyPlainStringTombstones(nextCancelled);
  if (!changed && !shouldClearLegacyObservedAt) return state;
  if (shouldClearLegacyObservedAt) {
    const { legacyTombstoneObservedAt: _cleared, ...rest } = state;
    return { ...rest, cancelledRequestKeys: nextCancelled };
  }
  return { ...state, cancelledRequestKeys: nextCancelled };
}

export function withCancelledRequestKey(
  state: TaskFencingState,
  workerId: string,
  requestKey: string,
  recordedAt: IsoDateTime,
  retentionMs: number = DEFAULT_TOMBSTONE_RETENTION_MS,
): TaskFencingState {
  const nowMs = Date.parse(recordedAt);
  const existing = state.cancelledRequestKeys[workerId] ?? [];
  const retained = existing.filter(
    (entry) =>
      cancelledRequestKeyOf(entry) !== requestKey &&
      (!Number.isFinite(nowMs) ||
        !isCancelledRequestKeyExpired(entry, nowMs, retentionMs, state.legacyTombstoneObservedAt)),
  );
  // Never silently evict unexpired tombstones; backpressure rejects new room sends at capacity.
  const nextCancelled: Record<string, readonly StoredCancelledRequestKey[]> = {
    ...state.cancelledRequestKeys,
    [workerId]: [...retained, { key: requestKey, recordedAt }],
  };
  if (
    state.legacyTombstoneObservedAt !== undefined &&
    !hasAnyLegacyPlainStringTombstones(nextCancelled)
  ) {
    const { legacyTombstoneObservedAt: _cleared, ...rest } = state;
    return {
      ...rest,
      cancelledRequestKeys: nextCancelled,
    };
  }
  return {
    ...state,
    cancelledRequestKeys: nextCancelled,
  };
}

export function withPendingDispatch(
  state: TaskFencingState,
  workerId: string,
  dispatch: PendingDispatch,
): TaskFencingState {
  return {
    ...state,
    pendingDispatches: {
      ...state.pendingDispatches,
      [workerId]: dispatch,
    },
  };
}

export function markPendingDispatchCancelRequested(
  state: TaskFencingState,
  workerId: string,
  expectedRequestKey?: string,
): TaskFencingState {
  const current = state.pendingDispatches?.[workerId];
  if (!current) return state;
  if (expectedRequestKey !== undefined && current.requestKey !== expectedRequestKey) return state;
  if (current.cancelRequested === true) return state;
  return {
    ...state,
    pendingDispatches: {
      ...state.pendingDispatches,
      [workerId]: { ...current, cancelRequested: true },
    },
  };
}

export function withoutPendingDispatch(
  state: TaskFencingState,
  workerId: string,
  expectedRequestKey?: string,
): TaskFencingState {
  const current = state.pendingDispatches?.[workerId];
  if (!current) return state;
  if (expectedRequestKey !== undefined && current.requestKey !== expectedRequestKey) return state;
  const next = { ...state.pendingDispatches };
  delete next[workerId];
  const { pendingDispatches: _old, ...rest } = state;
  return Object.keys(next).length > 0 ? { ...rest, pendingDispatches: next } : rest;
}

export function withPendingSendTimestamp(
  state: TaskFencingState,
  taskId: string,
  key: string,
  recordedAtMs: number,
): TaskFencingState {
  return {
    ...state,
    pendingSendTimestamps: {
      ...state.pendingSendTimestamps,
      [taskId]: { key, recordedAtMs },
    },
  };
}

export function withoutPendingSendTimestamp(
  state: TaskFencingState,
  taskId: string,
): TaskFencingState {
  if (!Object.hasOwn(state.pendingSendTimestamps, taskId)) return state;
  const next = { ...state.pendingSendTimestamps };
  delete next[taskId];
  return {
    ...state,
    pendingSendTimestamps: next,
  };
}

export function pruneFencingForRemovedWorkers(
  state: TaskFencingState,
  removedWorkerIds: ReadonlySet<string>,
): TaskFencingState {
  if (removedWorkerIds.size === 0) return state;
  let changed = false;
  const nextCancelled = { ...state.cancelledRequestKeys };
  const nextPendingDispatches = state.pendingDispatches
    ? { ...state.pendingDispatches }
    : undefined;
  for (const workerId of removedWorkerIds) {
    if (Object.hasOwn(nextCancelled, workerId)) {
      delete nextCancelled[workerId];
      changed = true;
    }
    if (nextPendingDispatches && Object.hasOwn(nextPendingDispatches, workerId)) {
      delete nextPendingDispatches[workerId];
      changed = true;
    }
  }
  if (!changed) return state;
  const clearLegacyObservedAt =
    state.legacyTombstoneObservedAt !== undefined &&
    !hasAnyLegacyPlainStringTombstones(nextCancelled);
  const { pendingDispatches: _old, legacyTombstoneObservedAt: _oldLegacy, ...rest } = state;
  return {
    ...rest,
    cancelledRequestKeys: nextCancelled,
    ...(!clearLegacyObservedAt && state.legacyTombstoneObservedAt !== undefined
      ? { legacyTombstoneObservedAt: state.legacyTombstoneObservedAt }
      : {}),
    ...(nextPendingDispatches && Object.keys(nextPendingDispatches).length > 0
      ? { pendingDispatches: nextPendingDispatches }
      : {}),
  };
}

/**
 * Persists an unacknowledged room delivery receipt without EVER silently evicting existing
 * unresolved receipts. Capacity is enforced via backpressure when enqueueing new room turns.
 */
export function withRoomWorkerDeliveryReceipt(
  state: RoomWorkerDeliveriesState,
  receipt: RoomWorkerDeliveryReceipt,
): RoomWorkerDeliveriesState {
  return {
    ...state,
    receipts: {
      ...state.receipts,
      [receipt.requestKey]: receipt,
    },
  };
}

export function countRoomWorkerDeliveryReceipts(state: RoomWorkerDeliveriesState): number {
  return Object.keys(state.receipts).length;
}

export function withoutRoomWorkerDeliveryReceipt(
  state: RoomWorkerDeliveriesState,
  requestKey: string,
): RoomWorkerDeliveriesState {
  if (!Object.hasOwn(state.receipts, requestKey)) return state;
  const next = { ...state.receipts };
  delete next[requestKey];
  return {
    ...state,
    receipts: next,
  };
}

async function assertSafeExistingPrivateFile(targetPath: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(targetPath);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new TypeError("Unsafe private Pavra sidecar file.");
    }
  } catch (cause) {
    if (isMissingFileError(cause)) return;
    throw cause;
  }
}

export function taskFencingStore(secretsDir: string, machineId: string) {
  const path = NodePath.join(secretsDir, "pavra-tasks-fencing.json");
  const checkDir = async () => {
    const directory = await NodeFSP.lstat(secretsDir);
    if (!directory.isDirectory()) throw new TypeError("Invalid task fencing directory.");
  };

  async function read(): Promise<TaskFencingState> {
    await checkDir();
    const handle = await NodeFSP.open(
      path,
      NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_RDONLY,
    ).catch((cause: unknown) => {
      if (isMissingFileError(cause)) return null;
      throw cause;
    });
    if (!handle) return emptyTaskFencingState(machineId);
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > MAX_FENCING_BYTES + MAX_FENCING_MIGRATION_HEADROOM_BYTES ||
        (process.getuid !== undefined &&
          (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
      ) {
        throw new TypeError("Unsafe task fencing ledger.");
      }
      const raw = await handle.readFile("utf8");
      const data = decodeFencing(raw);
      if (data.machineId !== machineId) throw new TypeError("Foreign task fencing ledger.");
      if (
        Buffer.byteLength(raw, "utf8") > MAX_FENCING_BYTES &&
        (data.legacyTombstoneObservedAt === undefined ||
          !hasAnyLegacyPlainStringTombstones(data.cancelledRequestKeys))
      ) {
        throw new TypeError("Unsafe task fencing ledger.");
      }
      return data;
    } finally {
      await handle.close();
    }
  }

  async function write(
    data: TaskFencingState,
    options?: { readonly allowLegacyMigrationHeadroom?: boolean },
  ): Promise<void> {
    await checkDir();
    await assertSafeExistingPrivateFile(path);
    const body = encodeFencing(data);
    const maxBytes =
      options?.allowLegacyMigrationHeadroom === true &&
      data.legacyTombstoneObservedAt !== undefined &&
      hasAnyLegacyPlainStringTombstones(data.cancelledRequestKeys)
        ? MAX_FENCING_BYTES + MAX_FENCING_MIGRATION_HEADROOM_BYTES
        : MAX_FENCING_BYTES;
    if (data.machineId !== machineId || Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new TypeError("Invalid or full task fencing ledger.");
    }
    const tmp = `${path}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFSP.writeFile(tmp, body, { flag: "wx", mode: 0o600, flush: true });
      await NodeFSP.rename(tmp, path);
      if (process.getuid !== undefined) {
        const dir = await NodeFSP.open(
          secretsDir,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
        );
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
    } finally {
      await NodeFSP.rm(tmp, { force: true });
    }
  }

  return { path, read, write };
}

export function roomWorkerDeliveriesStore(stateDir: string, machineId: string) {
  const path = NodePath.join(stateDir, "pavra-room-deliveries.json");

  async function read(): Promise<RoomWorkerDeliveriesState> {
    try {
      await ensureLocalDirectory(stateDir, false);
      const raw = await readPrivateFile(path, {
        maxBytes: MAX_ROOM_DELIVERIES_BYTES,
        privateMode: true,
      });
      const data = decodeDeliveries(raw);
      if (data.machineId !== machineId) {
        throw new TypeError("Foreign room worker deliveries ledger.");
      }
      for (const [key, receipt] of Object.entries(data.receipts)) {
        if (receipt.requestKey !== key) {
          throw new TypeError("Mismatched room worker delivery receipt key.");
        }
      }
      return data;
    } catch (cause) {
      if (isMissingFileError(cause)) return emptyRoomWorkerDeliveriesState(machineId);
      throw cause;
    }
  }

  async function write(data: RoomWorkerDeliveriesState): Promise<void> {
    await ensureLocalDirectory(stateDir, true);
    await assertSafeExistingPrivateFile(path);
    const body = encodeDeliveries(data);
    if (
      data.machineId !== machineId ||
      Buffer.byteLength(body, "utf8") > MAX_ROOM_DELIVERIES_BYTES
    ) {
      throw new TypeError("Invalid or full room worker deliveries ledger.");
    }
    await replacePrivateFile(path, body, { syncDir: true });
  }

  return { path, read, write };
}
