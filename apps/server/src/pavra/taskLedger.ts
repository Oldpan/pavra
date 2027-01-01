// oxlint-disable effecttsgo/node-builtin-import -- Commit delivery intents with fsync and atomic rename before starting a native run.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_DELIVERY_MAX_BYTES,
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORKER_NAME_MAX,
  PavraTaskDelivery,
  PavraTaskHistoryEntry,
  PavraTaskId,
  PavraTaskPendingAttention,
  PavraTaskPendingRequest,
  PavraTaskRespondAnswers,
  PavraTaskRespondDecision,
  PavraTaskStatus,
  PavraWorkerAutonomy,
  PavraWorkerKind,
  PavraWorkerName,
  isPavraTaskSettled,
} from "@t3tools/contracts/pavraAssistant";
import * as Schema from "effect/Schema";

export const PAVRA_TASK_DELIVERY_CHUNK_BYTES = 512 * 1024;
const PAVRA_TASK_DELIVERY_MAX_CHUNK_BASE64_CHARS =
  Math.ceil(PAVRA_TASK_DELIVERY_CHUNK_BYTES / 3) * 4;
const PAVRA_TASK_DELIVERY_MAX_BLOCKS = Math.ceil(
  PAVRA_TASK_DELIVERY_MAX_BYTES / PAVRA_TASK_DELIVERY_CHUNK_BYTES,
);

export const taskText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000));
// Room-triggered worker prompts carry bounded post-join room history + safety framing (<= 24,000 chars).
const directSendText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(24_000));
const briefItemText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const briefItemList = Schema.Array(briefItemText).check(Schema.isMaxLength(20));
const providerIdText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const modelSlugText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160));
const requestKeyText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150));
const taskHistory = Schema.Array(PavraTaskHistoryEntry).check(
  Schema.isMaxLength(PAVRA_TASK_HISTORY_MAX),
);
export const taskDeliveries = Schema.Array(PavraTaskDelivery).check(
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
const DirectWorkerFollowUpOrigin = Schema.Literals(["personal", "room"]);
export type DirectWorkerFollowUpOrigin = typeof DirectWorkerFollowUpOrigin.Type;
const DirectWorkerRoomTrigger = Schema.Struct({
  authorKind: Schema.Literals(["owner", "member"]),
  roomTitle: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
});
export type DirectWorkerRoomTrigger = typeof DirectWorkerRoomTrigger.Type;
const DirectWorkerFollowUp = Schema.Struct({
  requestId: requestKeyText,
  key: PavraTaskId,
  // Kept <= 8,000 chars for rollback compatibility with 2.12.0 ledger decoding.
  text: taskText,
  // SHA-256 of the full follow-up prompt so >8,000-char room prompts keep exact idempotency.
  textDigest: Schema.optionalKey(PavraTaskId),
  origin: Schema.optionalKey(DirectWorkerFollowUpOrigin),
  roomTrigger: Schema.optionalKey(DirectWorkerRoomTrigger),
  sentAt: IsoDateTime,
});
export type DirectWorkerFollowUp = typeof DirectWorkerFollowUp.Type;
const DirectWorkerRecord = Schema.Struct({
  id: PavraTaskId,
  workerName: PavraWorkerName,
  requestedWorkerName: Schema.optionalKey(PavraWorkerName),
  threadId: ThreadId,
  projectId: ProjectId,
  kind: PavraWorkerKind,
  text: taskText,
  verbatimUserExcerpt: Schema.optionalKey(taskText),
  constraints: Schema.optionalKey(briefItemList),
  acceptance: Schema.optionalKey(briefItemList),
  requestedProviderInstanceId: Schema.optionalKey(providerIdText),
  requestedModel: Schema.optionalKey(modelSlugText),
  requestedAutonomy: Schema.optionalKey(PavraWorkerAutonomy),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  origin: Schema.optionalKey(Schema.Literals(["user", "routine"])),
  routine: Schema.optionalKey(Schema.Literal(true)),
  status: PavraTaskStatus,
  pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
  activeRequestKey: PavraTaskId,
  runGeneration: Schema.optionalKey(NonNegativeInt),
  followUps: Schema.optionalKey(Schema.Array(DirectWorkerFollowUp).check(Schema.isMaxLength(64))),
  started: Schema.Boolean,
  archivedAfterSettle: Schema.optionalKey(Schema.Boolean),
  result: Schema.optionalKey(taskText),
  deliveries: Schema.optionalKey(taskDeliveries),
  deliverySources: Schema.optionalKey(
    Schema.Array(DeliverySource).check(Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX)),
  ),
  updatedAt: Schema.optionalKey(IsoDateTime),
  history: Schema.optionalKey(taskHistory),
});
export type DirectWorkerRecord = typeof DirectWorkerRecord.Type;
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
  // 2-tier direct named worker metadata (optional for backward compatibility with legacy records).
  direct: Schema.optionalKey(Schema.Literal(true)),
  workerName: Schema.optionalKey(PavraWorkerName),
  workerThreadId: Schema.optionalKey(ThreadId),
  workerProjectId: Schema.optionalKey(ProjectId),
  workerKind: Schema.optionalKey(PavraWorkerKind),
  requestedAutonomy: Schema.optionalKey(PavraWorkerAutonomy),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
  turnSeq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  activeGeneration: Schema.optionalKey(NonNegativeInt),
  activeRequestKey: Schema.optionalKey(PavraTaskId),
  pendingSendKey: Schema.optionalKey(PavraTaskId),
  pendingSendMinGeneration: Schema.optionalKey(NonNegativeInt),
  // When matching `activeRequestKey`, suppresses posting completion back into the owner's personal chat
  // because the follow-up originated from a family/collaboration room `@workerName` invocation.
  silentReturnKey: Schema.optionalKey(PavraTaskId),
  // Tracks an unconfirmed Main Chat hub completion/failure briefing for a side-chat turn so
  // temporarily missing hub storage cannot be mistaken for a drained queue.
  pendingHubEventKey: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(260)),
  ),
  verbatimUserExcerpt: Schema.optionalKey(taskText),
  constraints: Schema.optionalKey(briefItemList),
  acceptance: Schema.optionalKey(briefItemList),
  requestedProviderInstanceId: Schema.optionalKey(providerIdText),
  requestedModel: Schema.optionalKey(modelSlugText),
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
  directWorkers: Schema.optionalKey(Schema.Array(DirectWorkerRecord)),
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

export const directDispatchRequestSchema = Schema.Struct({
  action: Schema.Literal("directDispatch"),
  id: PavraTaskId,
  workerName: PavraWorkerName,
  text: taskText,
  projectId: Schema.optionalKey(ProjectId),
  verbatimUserExcerpt: Schema.optionalKey(taskText),
  constraints: Schema.optionalKey(briefItemList),
  acceptance: Schema.optionalKey(briefItemList),
  providerInstanceId: Schema.optionalKey(providerIdText),
  model: Schema.optionalKey(modelSlugText),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  routine: Schema.optionalKey(Schema.Literal(true)),
});
export type DirectDispatchRequest = typeof directDispatchRequestSchema.Type;

export const directSendRequestSchema = Schema.Struct({
  action: Schema.Literal("directSend"),
  id: PavraTaskId,
  requestId: requestKeyText,
  text: directSendText,
  origin: Schema.optionalKey(DirectWorkerFollowUpOrigin),
  roomTrigger: Schema.optionalKey(DirectWorkerRoomTrigger),
  requireNonTerminal: Schema.optionalKey(Schema.Boolean),
});
export type DirectSendRequest = typeof directSendRequestSchema.Type;

export const directStatusRequestSchema = Schema.Struct({
  action: Schema.Literal("directStatus"),
  id: PavraTaskId,
});
export type DirectStatusRequest = typeof directStatusRequestSchema.Type;

export const directCancelRequestSchema = Schema.Struct({
  action: Schema.Literal("directCancel"),
  id: PavraTaskId,
  expectedRequestKey: Schema.optionalKey(PavraTaskId),
});
export type DirectCancelRequest = typeof directCancelRequestSchema.Type;

export const directRespondRequestSchema = Schema.Struct({
  action: Schema.Literal("directRespond"),
  id: PavraTaskId,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  decision: Schema.optionalKey(PavraTaskRespondDecision),
  answers: Schema.optionalKey(PavraTaskRespondAnswers),
}).check(
  Schema.makeFilter((value) => {
    const hasDecision = value.decision !== undefined;
    const hasAnswers = value.answers !== undefined;
    return hasDecision !== hasAnswers
      ? undefined
      : "Provide either decision or answers, but not both.";
  }),
);
export type DirectRespondRequest = typeof directRespondRequestSchema.Type;

export const listProjectsRequestSchema = Schema.Struct({
  action: Schema.Literal("listProjects"),
});

export const capabilitiesRequestSchema = Schema.Struct({
  action: Schema.Literal("capabilities"),
});

export const probeRequestSchema = Schema.Struct({
  action: Schema.Literal("probe"),
});

export const readNotesRequestSchema = Schema.Struct({
  action: Schema.Literal("readNotes"),
});

export const writeNotesRequestSchema = Schema.Struct({
  action: Schema.Literal("writeNotes"),
  content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  expectedRevision: Schema.optionalKey(PavraTaskId),
});

export const requestSchema = Schema.Union([
  Schema.Struct({
    id: PavraTaskId,
    action: Schema.Literals(["notify", "status", "cancel"]),
    text: Schema.optionalKey(taskText),
    projectId: Schema.optionalKey(ProjectId),
    workerName: Schema.optionalKey(PavraWorkerName),
    autonomy: Schema.optionalKey(PavraWorkerAutonomy),
    routine: Schema.optionalKey(Schema.Literal(true)),
  }),
  deliveryRequestSchema,
  capabilitiesRequestSchema,
  listProjectsRequestSchema,
  probeRequestSchema,
  readNotesRequestSchema,
  writeNotesRequestSchema,
  directDispatchRequestSchema,
  directSendRequestSchema,
  directStatusRequestSchema,
  directCancelRequestSchema,
  directRespondRequestSchema,
]);
export type Request = typeof requestSchema.Type;

export const replySchema = Schema.Struct({
  id: PavraTaskId,
  status: PavraTaskStatus,
  result: Schema.optionalKey(taskText),
  deliveries: Schema.optionalKey(taskDeliveries),
  // Optional 2-tier direct worker metadata (omitted by older r11 supervisor members).
  pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
  pendingRequest: Schema.optionalKey(PavraTaskPendingRequest),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  workerName: Schema.optionalKey(PavraWorkerName),
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  kind: Schema.optionalKey(PavraWorkerKind),
  runGeneration: Schema.optionalKey(NonNegativeInt),
  activeRequestKey: Schema.optionalKey(PavraTaskId),
});
export type Reply = typeof replySchema.Type;

const peerErrorCode = Schema.Literals([
  "invalid_request",
  "capability_denied",
  "orchestration_error",
]);
const peerErrorReply = Schema.Struct({
  ok: Schema.Literal(false),
  code: peerErrorCode,
  message: Schema.String.check(Schema.isMaxLength(1000)),
});

export const peerCapabilitiesReplySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    directWorkers: Schema.Boolean,
    machineNotes: Schema.Boolean,
    probe: Schema.Boolean,
    roomWorkerPrompts: Schema.optionalKey(Schema.Boolean),
    directCancelFenced: Schema.optionalKey(Schema.Boolean),
    directSendGuarded: Schema.optionalKey(Schema.Boolean),
    directRespond: Schema.optionalKey(Schema.Boolean),
  }),
  peerErrorReply,
]);

export const peerProjectsReplySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    projects: Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        title: Schema.String.check(Schema.isMaxLength(200)),
      }),
    ).check(Schema.isMaxLength(256)),
  }),
  peerErrorReply,
]);

export const peerProbeReplySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    probe: Schema.Struct({
      machineId: PavraTaskId,
      machineName: Schema.String.check(Schema.isMaxLength(120)),
      role: Schema.Literals(["coordinator", "member"]),
      platform: Schema.Struct({
        os: Schema.String.check(Schema.isMaxLength(64)),
        arch: Schema.String.check(Schema.isMaxLength(64)),
        release: Schema.String.check(Schema.isMaxLength(120)),
        hostname: Schema.String.check(Schema.isMaxLength(120)),
      }),
      uptimeSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      cpus: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      memory: Schema.Struct({
        totalBytes: Schema.Number,
        freeBytes: Schema.Number,
      }),
      disk: Schema.Array(
        Schema.Struct({
          label: Schema.String.check(Schema.isMaxLength(120)),
          availableBytes: Schema.Number,
          totalBytes: Schema.Number,
        }),
      ).check(Schema.isMaxLength(16)),
      projects: Schema.Array(
        Schema.Struct({
          projectId: ProjectId,
          title: Schema.String.check(Schema.isMaxLength(200)),
          branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
        }),
      ).check(Schema.isMaxLength(64)),
      providers: Schema.Array(
        Schema.Struct({
          instanceId: Schema.String.check(Schema.isMaxLength(120)),
          driver: Schema.String.check(Schema.isMaxLength(64)),
          available: Schema.Boolean,
          models: Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(
            Schema.isMaxLength(64),
          ),
        }),
      ).check(Schema.isMaxLength(32)),
    }),
  }),
  peerErrorReply,
]);

export const peerNotesReplySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    notes: Schema.Struct({
      content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
      revision: PavraTaskId,
      conflict: Schema.Boolean,
    }),
  }),
  peerErrorReply,
]);

export const directWorkerReplySchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    id: PavraTaskId,
    workerName: PavraWorkerName,
    threadId: ThreadId,
    projectId: ProjectId,
    kind: PavraWorkerKind,
    status: PavraTaskStatus,
    autonomy: Schema.optionalKey(PavraWorkerAutonomy),
    pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
    pendingRequest: Schema.optionalKey(PavraTaskPendingRequest),
    runGeneration: Schema.optionalKey(NonNegativeInt),
    activeRequestKey: Schema.optionalKey(PavraTaskId),
    result: Schema.optionalKey(taskText),
    deliveries: Schema.optionalKey(taskDeliveries),
    fencedRejectRecorded: Schema.optionalKey(Schema.Boolean),
  }),
  peerErrorReply,
]);
export type DirectWorkerReply = typeof directWorkerReplySchema.Type;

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
export function directFollowUpTextDigest(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}
export function truncateTaskTextSafely(value: string, maxUnits = 8000): string {
  if (value.length <= maxUnits) return value;
  const sliced = value.slice(0, maxUnits);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff ? sliced.slice(0, -1) : sliced;
}
export const DIRECT_WORKER_FOLLOWUPS_MAX = 64;
const isRoomFollowUpRecord = (entry: DirectWorkerFollowUp): boolean =>
  entry.origin === "room" || entry.requestId.startsWith("family-room-");
/**
 * Prunes the oldest settled room-originated follow-up records when a worker's follow-up ledger
 * reaches capacity so repeated room `@workerName` mentions never exhaust the 64-entry cap,
 * while preserving all personal follow-ups, the active turn key, and recent room idempotency keys.
 */
export function pruneRoomFollowUpsForCapacity(
  followUps: readonly DirectWorkerFollowUp[],
  activeRequestKey: string,
  maxEntries = DIRECT_WORKER_FOLLOWUPS_MAX,
): readonly DirectWorkerFollowUp[] {
  if (followUps.length < maxEntries) return followUps;
  const neededDrops = followUps.length - (maxEntries - 1);
  const dropIndices = new Set<number>();
  for (let index = 0; index < followUps.length && dropIndices.size < neededDrops; index += 1) {
    const entry = followUps[index]!;
    if (entry.key !== activeRequestKey && isRoomFollowUpRecord(entry)) {
      dropIndices.add(index);
    }
  }
  if (dropIndices.size === 0) return followUps;
  return followUps.filter((_, index) => !dropIndices.has(index));
}
export function upsert<T extends { readonly id: string }>(rows: readonly T[], entry: T) {
  return rows.some((r) => r.id === entry.id)
    ? rows.map((r) => (r.id === entry.id ? entry : r))
    : [...rows, entry];
}

const isValidWorkerName = Schema.is(PavraWorkerName);
const UNSAFE_WORKER_NAME_CHARS =
  /[\p{Cc}\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}/\\]/u;

export function normalizeWorkerName(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const nfc = raw.normalize("NFC");
  if (UNSAFE_WORKER_NAME_CHARS.test(raw) || UNSAFE_WORKER_NAME_CHARS.test(nfc)) return null;
  const stripped = nfc.trim().replace(/^@+/, "").replace(/\s+/g, " ").trim();
  if (
    !stripped ||
    stripped.length > PAVRA_WORKER_NAME_MAX ||
    Array.from(stripped).length > PAVRA_WORKER_NAME_MAX
  ) {
    return null;
  }
  return isValidWorkerName(stripped) ? stripped : null;
}

export function deriveFallbackWorkerName(text: string, taskId: string): string {
  const firstLine = text.normalize("NFC").trim().split(/\r?\n/)[0] ?? "";
  const cleaned = firstLine
    .replace(
      /[\p{Cc}\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}/\\@]+/gu,
      " ",
    )
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  const truncated = Array.from(cleaned)
    .slice(0, 32)
    .join("")
    .replace(/^-+|-+$/g, "");
  const candidate = truncated || `task-${taskId.slice(0, 8)}`;
  return normalizeWorkerName(candidate) ?? `task-${taskId.slice(0, 8)}`;
}

function truncateCodepointSafe(value: string, maxCodeUnits: number): string {
  let out = "";
  for (const ch of value) {
    if (out.length + ch.length > maxCodeUnits) break;
    out += ch;
  }
  return out;
}

export function deduplicateWorkerName(desired: string, existingNames: Iterable<string>): string {
  const normalizedDesired = desired.normalize("NFC");
  const taken = new Set<string>();
  for (const name of existingNames) {
    taken.add(name.normalize("NFC").trim().toLowerCase());
  }
  if (!taken.has(normalizedDesired.toLowerCase())) return normalizedDesired;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tag = `-${suffix}`;
    const maxBase = PAVRA_WORKER_NAME_MAX - tag.length;
    const base = truncateCodepointSafe(normalizedDesired, maxBase).trimEnd();
    const candidate = `${base || "worker"}${tag}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `worker-${NodeCrypto.randomBytes(4).toString("hex")}`;
}

const MAX_SETTLED_ROUTINE_DIRECT_WORKERS = 32;
const MAX_SETTLED_ROUTINE_OUTBOX = 64;

const isRoutineDirectWorker = (row: Pick<DirectWorkerRecord, "origin" | "routine">): boolean =>
  row.origin === "routine" || row.routine === true;

const updatedAtTimestampMs = (iso: string | undefined): number => {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
};

/**
 * Caps settled routine-spawned direct worker records oldest-first by `updatedAt` so recurring
 * runs do not grow the ledger or sandbox project table unbounded, while NEVER pruning
 * user-dispatched named workers (even past 128 settled workers). Returns the kept rows and the
 * pruned records so callers can clean up orphaned routine sandbox project shells/directories.
 */
export function pruneSettledDirectWorkers(
  rows: readonly DirectWorkerRecord[],
  limits: {
    readonly maxSettledRoutine?: number;
  } = {},
): {
  readonly kept: readonly DirectWorkerRecord[];
  readonly pruned: readonly DirectWorkerRecord[];
} {
  const maxRoutine = limits.maxSettledRoutine ?? MAX_SETTLED_ROUTINE_DIRECT_WORKERS;
  const prunedIds = new Set<string>();

  const settledRoutine = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => isRoutineDirectWorker(row) && terminal(row.status));
  if (settledRoutine.length > maxRoutine) {
    settledRoutine.sort(
      (a, b) =>
        updatedAtTimestampMs(a.row.updatedAt) - updatedAtTimestampMs(b.row.updatedAt) ||
        a.index - b.index,
    );
    for (const { row } of settledRoutine.slice(0, settledRoutine.length - maxRoutine)) {
      prunedIds.add(row.id);
    }
  }

  if (prunedIds.size === 0) return { kept: rows, pruned: [] };
  return {
    kept: rows.filter((row) => !prunedIds.has(row.id)),
    pruned: rows.filter((row) => prunedIds.has(row.id)),
  };
}

/** Caps settled, returned routine outbox rows oldest-first by `updatedAt` so recurring schedules stay bounded. */
export function pruneSettledRoutineOutbox(
  rows: readonly Outbox[],
  maxSettledRoutine = MAX_SETTLED_ROUTINE_OUTBOX,
): readonly Outbox[] {
  const settledRoutine = rows
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row }) =>
        row.routine === true &&
        row.returned &&
        row.pendingSendKey === undefined &&
        terminal(row.status),
    );
  if (settledRoutine.length <= maxSettledRoutine) return rows;
  settledRoutine.sort(
    (a, b) =>
      updatedAtTimestampMs(a.row.updatedAt) - updatedAtTimestampMs(b.row.updatedAt) ||
      a.index - b.index,
  );
  const dropIds = new Set(
    settledRoutine.slice(0, settledRoutine.length - maxSettledRoutine).map(({ row }) => row.id),
  );
  return rows.filter((row) => !dropIds.has(row.id));
}

/**
 * Clears retired legacy coordinator supervisor `inbox` rows if present from older profiles,
 * while preserving coordinator-targeted `outbox` and 2-tier `directWorkers` records.
 */
export function pruneCoordinatorLocalTasks(ledger: Ledger): Ledger {
  if (ledger.inbox.length === 0) return ledger;
  return { ...ledger, inbox: [] };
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

export function withTaskTransition<T extends Inbox | Outbox | DirectWorkerRecord>(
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
