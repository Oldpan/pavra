// oxlint-disable effecttsgo/node-builtin-import -- Commit delivery intents with fsync and atomic rename before starting a native run.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_DELIVERY_MAX_BYTES,
  PAVRA_TASK_HISTORY_MAX,
  PavraTaskDelivery,
  PavraTaskHistoryEntry,
  PavraTaskId,
  PavraTaskStatus,
  ProjectId,
  ThreadId,
  isPavraTaskSettled,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const PAVRA_TASK_DELIVERY_CHUNK_BYTES = 512 * 1024;
const PAVRA_TASK_DELIVERY_MAX_CHUNK_BASE64_CHARS =
  Math.ceil(PAVRA_TASK_DELIVERY_CHUNK_BYTES / 3) * 4;
const PAVRA_TASK_DELIVERY_MAX_BLOCKS = Math.ceil(
  PAVRA_TASK_DELIVERY_MAX_BYTES / PAVRA_TASK_DELIVERY_CHUNK_BYTES,
);

const taskText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000));
const taskHistory = Schema.Array(PavraTaskHistoryEntry).check(
  Schema.isMaxLength(PAVRA_TASK_HISTORY_MAX),
);
const taskDeliveries = Schema.Array(PavraTaskDelivery).check(
  Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX),
  Schema.makeFilter((items: readonly PavraTaskDelivery[]) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const item of items) {
      if (ids.has(item.id) || names.has(item.name)) {
        return "Task deliveries must have unique ids and names.";
      }
      ids.add(item.id);
      names.add(item.name);
    }
    return undefined;
  }),
);
const DeliverySource = Schema.Struct({
  id: PavraTaskId,
  workerRequest: PavraTaskId,
  kind: Schema.Literals(["output", "attachment"]),
  attachmentId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  ),
  dev: Schema.String.check(Schema.isPattern(/^\d+$/)),
  ino: Schema.String.check(Schema.isPattern(/^\d+$/)),
  mtimeNs: Schema.String.check(Schema.isPattern(/^-?\d+$/)),
  ctimeNs: Schema.String.check(Schema.isPattern(/^-?\d+$/)),
  blockSha256s: Schema.optionalKey(
    Schema.Array(PavraTaskId).check(Schema.isMaxLength(PAVRA_TASK_DELIVERY_MAX_BLOCKS)),
  ),
});
export type DeliverySource = typeof DeliverySource.Type;
const Worker = Schema.Struct({
  request: PavraTaskId,
  threadId: ThreadId,
  projectId: ProjectId,
  text: taskText,
  started: Schema.Boolean,
  returned: Schema.Boolean,
});
export type Worker = typeof Worker.Type;
const Inbox = Schema.Struct({
  id: PavraTaskId,
  text: taskText,
  status: PavraTaskStatus,
  supervisor: ThreadId,
  notified: Schema.Boolean,
  result: Schema.optionalKey(taskText),
  deliveries: Schema.optionalKey(taskDeliveries),
  deliverySources: Schema.optionalKey(
    Schema.Array(DeliverySource).check(Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX)),
  ),
  updatedAt: Schema.optionalKey(IsoDateTime),
  history: Schema.optionalKey(taskHistory),
  workers: Schema.Array(Worker),
});
export type Inbox = typeof Inbox.Type;
const Outbox = Schema.Struct({
  id: PavraTaskId,
  text: taskText,
  machineId: PavraTaskId,
  status: PavraTaskStatus,
  assistant: ThreadId,
  attempted: Schema.Boolean,
  returned: Schema.Boolean,
  routine: Schema.optionalKey(Schema.Literal(true)),
  result: Schema.optionalKey(taskText),
  deliveries: Schema.optionalKey(taskDeliveries),
  updatedAt: Schema.optionalKey(IsoDateTime),
  history: Schema.optionalKey(taskHistory),
});
export type Outbox = typeof Outbox.Type;
const Ledger = Schema.Struct({
  version: Schema.Literal(1),
  machineId: PavraTaskId,
  inbox: Schema.Array(Inbox),
  outbox: Schema.Array(Outbox),
});
export type Ledger = typeof Ledger.Type;
export const deliveryRequestSchema = Schema.Struct({
  id: PavraTaskId,
  action: Schema.Literal("delivery"),
  deliveryId: PavraTaskId,
  offset: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: PAVRA_TASK_DELIVERY_MAX_BYTES - 1 }),
  ),
});
export type DeliveryRequest = typeof deliveryRequestSchema.Type;
export const requestSchema = Schema.Union([
  Schema.Struct({
    id: PavraTaskId,
    action: Schema.Literals(["notify", "status", "cancel"]),
    text: Schema.optionalKey(taskText),
  }),
  deliveryRequestSchema,
]);
export type Request = typeof requestSchema.Type;
export const replySchema = Schema.Struct({
  id: PavraTaskId,
  status: PavraTaskStatus,
  result: Schema.optionalKey(taskText),
  deliveries: Schema.optionalKey(taskDeliveries),
});
export type Reply = typeof replySchema.Type;
export const deliveryReplySchema = Schema.Struct({
  id: PavraTaskId,
  file: PavraTaskDelivery,
  offset: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: PAVRA_TASK_DELIVERY_MAX_BYTES - 1 }),
  ),
  dataBase64: Schema.String.check(
    Schema.isMinLength(4),
    Schema.isMaxLength(PAVRA_TASK_DELIVERY_MAX_CHUNK_BASE64_CHARS),
  ),
});

export const terminal = isPavraTaskSettled;
export function taskKey(...parts: readonly string[]) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export function upsert<T extends { readonly id: string }>(rows: readonly T[], entry: T) {
  return rows.some((r) => r.id === entry.id)
    ? rows.map((r) => (r.id === entry.id ? entry : r))
    : [...rows, entry];
}

export function pruneCoordinatorLocalTasks(ledger: Ledger): Ledger {
  const outbox = ledger.outbox.filter((row) => row.machineId !== ledger.machineId);
  if (ledger.inbox.length === 0 && outbox.length === ledger.outbox.length) return ledger;
  return { ...ledger, inbox: [], outbox };
}

function recordTaskHistory(
  previous: readonly PavraTaskHistoryEntry[] | undefined,
  status: PavraTaskStatus,
  at: IsoDateTime,
): readonly PavraTaskHistoryEntry[] {
  const existing = previous ?? [];
  if (existing.at(-1)?.status === status) return existing;
  const next = [...existing, { status, at }];
  return next.length > PAVRA_TASK_HISTORY_MAX
    ? next.slice(next.length - PAVRA_TASK_HISTORY_MAX)
    : next;
}

export function withTaskTransition<T extends Inbox | Outbox>(
  previous: T | undefined,
  entry: T,
  at?: IsoDateTime,
): T {
  const statusChanged = previous === undefined || previous.status !== entry.status;
  const history =
    statusChanged && at !== undefined
      ? recordTaskHistory(previous?.history, entry.status, at)
      : previous?.history;
  const next = {
    ...entry,
    ...(at !== undefined ? { updatedAt: at } : {}),
    ...(history?.length ? { history } : {}),
  };
  if (!history?.length && "history" in next) {
    delete (next as { history?: readonly PavraTaskHistoryEntry[] }).history;
  }
  return next;
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Ledger));
const encode = Schema.encodeSync(Schema.fromJsonString(Ledger));
const MAX_BYTES = 16 * 1024 * 1024;

export function taskLedger(secretsDir: string, machineId: string) {
  const path = NodePath.join(secretsDir, "pavra-tasks.json");
  const checkDir = async () => {
    const directory = await NodeFSP.lstat(secretsDir);
    if (!directory.isDirectory()) throw new TypeError("Invalid task directory.");
  };
  async function read(): Promise<Ledger> {
    await checkDir();
    const handle = await NodeFSP.open(
      path,
      NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_RDONLY,
    ).catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;
      throw cause;
    });
    if (!handle) return { version: 1, machineId, inbox: [], outbox: [] };
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > MAX_BYTES ||
        (process.getuid !== undefined &&
          (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
      )
        throw new TypeError("Unsafe task ledger.");
      const data = decode(await handle.readFile("utf8"));
      if (data.machineId !== machineId) throw new TypeError("Foreign task ledger.");
      return data;
    } finally {
      await handle.close();
    }
  }
  async function write(data: Ledger) {
    await checkDir();
    const body = encode(data);
    if (data.machineId !== machineId || Buffer.byteLength(body) > MAX_BYTES)
      throw new TypeError("Invalid or full task ledger.");
    const tmp = path + "." + NodeCrypto.randomUUID() + ".tmp";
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
  return { read, write };
}
