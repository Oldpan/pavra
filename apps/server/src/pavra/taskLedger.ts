// oxlint-disable effecttsgo/node-builtin-import -- Commit delivery intents with fsync and atomic rename before starting a native run.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  PAVRA_TASK_HISTORY_MAX,
  PavraTaskHistoryEntry,
  PavraTaskId,
  PavraTaskStatus,
  ProjectId,
  ThreadId,
  isPavraTaskSettled,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const taskText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000));
const taskHistory = Schema.Array(PavraTaskHistoryEntry).check(
  Schema.isMaxLength(PAVRA_TASK_HISTORY_MAX),
);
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
  result: Schema.optionalKey(taskText),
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
export const requestSchema = Schema.Struct({
  id: PavraTaskId,
  action: Schema.Literals(["notify", "status", "cancel"]),
  text: Schema.optionalKey(taskText),
});
export type Request = typeof requestSchema.Type;
export const replySchema = Schema.Struct({
  id: PavraTaskId,
  status: PavraTaskStatus,
  result: Schema.optionalKey(taskText),
});
export type Reply = typeof replySchema.Type;

export const terminal = isPavraTaskSettled;
export function taskKey(...parts: readonly string[]) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export function upsert<T extends { readonly id: string }>(rows: readonly T[], entry: T) {
  return rows.some((r) => r.id === entry.id)
    ? rows.map((r) => (r.id === entry.id ? entry : r))
    : [...rows, entry];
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
