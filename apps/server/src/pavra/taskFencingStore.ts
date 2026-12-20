// oxlint-disable effecttsgo/node-builtin-import -- Persist Phase-2 fencing tombstones and room delivery receipts in private 0600 sibling files so 2.12.0 rollback never breaks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  PavraTaskId,
  PavraWorkerKind,
  PavraWorkerName,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { taskDeliveries, taskText } from "./taskLedger.ts";

const MAX_CANCELLED_REQUEST_KEYS_PER_WORKER = 64;
const MAX_ROOM_DELIVERY_RECEIPTS = 512;
const MAX_FENCING_BYTES = 2 * 1024 * 1024;
const MAX_ROOM_DELIVERIES_BYTES = 8 * 1024 * 1024;

const PendingSendTimestampSchema = Schema.Struct({
  key: PavraTaskId,
  recordedAtMs: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
});

const TaskFencingStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  machineId: PavraTaskId,
  pendingSendTimestamps: Schema.Record(PavraTaskId, PendingSendTimestampSchema),
  cancelledRequestKeys: Schema.Record(
    PavraTaskId,
    Schema.Array(PavraTaskId).check(Schema.isMaxLength(MAX_CANCELLED_REQUEST_KEYS_PER_WORKER)),
  ),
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

export function withCancelledRequestKey(
  state: TaskFencingState,
  workerId: string,
  requestKey: string,
): TaskFencingState {
  const existing = state.cancelledRequestKeys[workerId] ?? [];
  const filtered = existing.filter((key) => key !== requestKey);
  const nextKeys = [...filtered, requestKey];
  const bounded =
    nextKeys.length > MAX_CANCELLED_REQUEST_KEYS_PER_WORKER
      ? nextKeys.slice(nextKeys.length - MAX_CANCELLED_REQUEST_KEYS_PER_WORKER)
      : nextKeys;
  return {
    ...state,
    cancelledRequestKeys: {
      ...state.cancelledRequestKeys,
      [workerId]: bounded,
    },
  };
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
  for (const workerId of removedWorkerIds) {
    if (Object.hasOwn(nextCancelled, workerId)) {
      delete nextCancelled[workerId];
      changed = true;
    }
  }
  return changed ? { ...state, cancelledRequestKeys: nextCancelled } : state;
}

export function withRoomWorkerDeliveryReceipt(
  state: RoomWorkerDeliveriesState,
  receipt: RoomWorkerDeliveryReceipt,
): RoomWorkerDeliveriesState {
  const entries = Object.entries({
    ...state.receipts,
    [receipt.requestKey]: receipt,
  });
  if (entries.length <= MAX_ROOM_DELIVERY_RECEIPTS) {
    return {
      ...state,
      receipts: Object.fromEntries(entries),
    };
  }
  entries.sort(([, left], [, right]) => Date.parse(left.finishedAt) - Date.parse(right.finishedAt));
  return {
    ...state,
    receipts: Object.fromEntries(entries.slice(entries.length - MAX_ROOM_DELIVERY_RECEIPTS)),
  };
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
        info.size > MAX_FENCING_BYTES ||
        (process.getuid !== undefined &&
          (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
      ) {
        throw new TypeError("Unsafe task fencing ledger.");
      }
      const data = decodeFencing(await handle.readFile("utf8"));
      if (data.machineId !== machineId) throw new TypeError("Foreign task fencing ledger.");
      return data;
    } finally {
      await handle.close();
    }
  }

  async function write(data: TaskFencingState): Promise<void> {
    await checkDir();
    await assertSafeExistingPrivateFile(path);
    const body = encodeFencing(data);
    if (data.machineId !== machineId || Buffer.byteLength(body, "utf8") > MAX_FENCING_BYTES) {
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
