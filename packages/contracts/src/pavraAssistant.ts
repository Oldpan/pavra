import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";
import { RuntimeMode } from "./providerPolicy.ts";

// MEMORY.md is the short index. Longer notes stay in the assistant's private home.
export const PAVRA_MEMORY_LINES = 200;
export const PAVRA_MEMORY_CHARS = 16_000;
// A UI hint only. The server verifies the stored identity, project, thread and working folder.
export const PAVRA_ASSISTANT_PROJECT_PREFIX = "pavra-home-";
export const PAVRA_WORKER_PROJECT_PREFIX = "pavra-worker-";
export function isPavraAssistantProject(id: string): boolean {
  return id.startsWith(PAVRA_ASSISTANT_PROJECT_PREFIX);
}
export function isPavraWorkerProject(id: string): boolean {
  return id.startsWith(PAVRA_WORKER_PROJECT_PREFIX);
}
export function isPavraInternalProject(id: string): boolean {
  return isPavraAssistantProject(id) || isPavraWorkerProject(id);
}
export const PAVRA_ASSISTANT_THREAD_PREFIX = "pavra-assistant-";
export const PAVRA_SUPERVISOR_THREAD_PREFIX = "pavra-supervisor-";
export const PAVRA_WORKER_THREAD_PREFIX = "pavra-worker-";
export function isPavraPersonalThread(id: string): boolean {
  return id.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX);
}
export function isPavraAgentThread(id: string): boolean {
  return isPavraPersonalThread(id) || id.startsWith(PAVRA_SUPERVISOR_THREAD_PREFIX);
}
export function isPavraWorkerThread(id: string): boolean {
  return id.startsWith(PAVRA_WORKER_THREAD_PREFIX);
}
const role = Schema.optionalKey(Schema.Literals(["personal", "supervisor"]));

export const PavraAssistantRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("open"),
    role,
    // Only applied to a newly created thread. All devices then see the user's chosen title.
    initialTitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  }),
  Schema.Struct({ action: Schema.Literal("read"), role }),
  Schema.Struct({
    action: Schema.Literal("save"),
    role,
    id: Schema.String.check(Schema.isUUID()),
    revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  }),
]);
export type PavraAssistantRequest = typeof PavraAssistantRequest.Type;

export const PavraAssistantSnapshot = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  name: Schema.String,
  projectId: ProjectId,
  threadId: ThreadId,
  content: Schema.String,
  revision: Schema.String,
  // A stale edit returns the current version without overwriting either editor.
  conflict: Schema.Boolean,
  truncated: Schema.optionalKey(Schema.Boolean),
  readOnly: Schema.optionalKey(Schema.Boolean),
});
export type PavraAssistantSnapshot = typeof PavraAssistantSnapshot.Type;

export const PavraTaskId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const PavraTaskStatus = Schema.Literals([
  "pending",
  "received",
  "working",
  "waiting",
  "cancelling",
  "cancelled",
  "completed",
  "failed",
]);
export type PavraTaskStatus = typeof PavraTaskStatus.Type;

export function isPavraTaskSettled(status: PavraTaskStatus) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export const PAVRA_TASK_HISTORY_MAX = 12;
export const PAVRA_TASK_DELIVERIES_MAX = 6;
export const PAVRA_TASK_DELIVERY_MAX_BYTES = 256 * 1024 * 1024;
export const PAVRA_WORKER_NAME_MAX = 48;
export const PavraWorkerName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(PAVRA_WORKER_NAME_MAX),
  Schema.isPattern(
    /^(?!\s)(?!.*\s$)[^\p{Cc}\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}/\\]+$/u,
  ),
);
export type PavraWorkerName = typeof PavraWorkerName.Type;

export const PavraWorkerKind = Schema.Literals(["project", "sandbox"]);
export type PavraWorkerKind = typeof PavraWorkerKind.Type;

export const PavraWorkerAutonomy = RuntimeMode;
export type PavraWorkerAutonomy = typeof PavraWorkerAutonomy.Type;

export const PavraTaskPendingAttention = Schema.Literals(["approval", "input"]);
export type PavraTaskPendingAttention = typeof PavraTaskPendingAttention.Type;

export const PavraTaskPendingRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "user-input",
  "mcp-elicitation",
  "other",
]);
export type PavraTaskPendingRequestKind = typeof PavraTaskPendingRequestKind.Type;

export const PavraTaskPendingQuestionOption = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
});
export type PavraTaskPendingQuestionOption = typeof PavraTaskPendingQuestionOption.Type;

export const PavraTaskPendingQuestion = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  header: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(600)),
  options: Schema.optionalKey(
    Schema.Array(PavraTaskPendingQuestionOption).check(Schema.isMaxLength(12)),
  ),
  multiSelect: Schema.optionalKey(Schema.Boolean),
});
export type PavraTaskPendingQuestion = typeof PavraTaskPendingQuestion.Type;

export const PavraTaskPendingRequest = Schema.Struct({
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  attention: PavraTaskPendingAttention,
  kind: PavraTaskPendingRequestKind,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  summary: Schema.String.check(Schema.isMaxLength(1_500)),
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_200))),
  filePaths: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(260))).check(
      Schema.isMaxLength(16),
    ),
  ),
  questions: Schema.optionalKey(
    Schema.Array(PavraTaskPendingQuestion).check(Schema.isMaxLength(8)),
  ),
  /** False when a user_input request has empty/truncated questions and must be answered in the worker thread. */
  inlineSubmitSupported: Schema.optionalKey(Schema.Boolean),
});
export type PavraTaskPendingRequest = typeof PavraTaskPendingRequest.Type;

export const PavraTaskRespondDecision = Schema.Literals(["approve", "approve_for_task", "deny"]);
export type PavraTaskRespondDecision = typeof PavraTaskRespondDecision.Type;

export const PavraTaskRespondAnswerValue = Schema.Union([
  Schema.String.check(Schema.isMaxLength(2_000)),
  Schema.Array(Schema.String.check(Schema.isMaxLength(500))).check(Schema.isMaxLength(16)),
]);
export type PavraTaskRespondAnswerValue = typeof PavraTaskRespondAnswerValue.Type;

export const PavraTaskRespondAnswers = Schema.Record(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  PavraTaskRespondAnswerValue,
).check(
  Schema.makeFilter((record) => {
    const count = Object.keys(record).length;
    return count >= 1 && count <= 16 ? undefined : "Provide between 1 and 16 answers.";
  }),
);
export type PavraTaskRespondAnswers = typeof PavraTaskRespondAnswers.Type;

export const PavraTaskRespondInput = Schema.Struct({
  threadId: ThreadId,
  taskId: PavraTaskId,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  decision: Schema.optionalKey(PavraTaskRespondDecision),
  answers: Schema.optionalKey(PavraTaskRespondAnswers),
  assistantThreadId: Schema.optionalKey(ThreadId),
}).check(
  Schema.makeFilter((value) => {
    const hasDecision = value.decision !== undefined;
    const hasAnswers = value.answers !== undefined;
    return hasDecision !== hasAnswers
      ? undefined
      : "Provide either decision or answers, but not both.";
  }),
);
export type PavraTaskRespondInput = typeof PavraTaskRespondInput.Type;

export const PavraWorkerHandoffMode = Schema.Literals(["immediate", "silent", "batch"]);
export type PavraWorkerHandoffMode = typeof PavraWorkerHandoffMode.Type;

export const PavraMachineNotesRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("read"),
    machineId: PavraTaskId,
  }),
  Schema.Struct({
    action: Schema.Literal("save"),
    machineId: PavraTaskId,
    revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    content: Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)),
  }),
]);
export type PavraMachineNotesRequest = typeof PavraMachineNotesRequest.Type;

export const PavraMachineNotesSnapshot = Schema.Struct({
  machineId: PavraTaskId,
  machineName: Schema.String,
  content: Schema.String,
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  conflict: Schema.Boolean,
});
export type PavraMachineNotesSnapshot = typeof PavraMachineNotesSnapshot.Type;
export const PavraTaskHistoryEntry = Schema.Struct({
  status: PavraTaskStatus,
  at: IsoDateTime,
});
export type PavraTaskHistoryEntry = typeof PavraTaskHistoryEntry.Type;

export const PavraTaskDeliveryName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
  Schema.isPattern(
    /^(?!\.)(?!\s)(?!.*\s$)(?!.*\.$)[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF/\\:*?"<>|]+$/u,
  ),
);

const taskDeliveryMimeType = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/),
);

export const PavraTaskDelivery = Schema.Struct({
  id: PavraTaskId,
  name: PavraTaskDeliveryName,
  mimeType: taskDeliveryMimeType,
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: PAVRA_TASK_DELIVERY_MAX_BYTES }),
  ),
  sha256: PavraTaskId,
});
export type PavraTaskDelivery = typeof PavraTaskDelivery.Type;

const taskTitle = Schema.String.check(Schema.isMaxLength(120));
const taskText = Schema.String.check(Schema.isMaxLength(8_000));
const taskHistory = Schema.Array(PavraTaskHistoryEntry).check(
  Schema.isMaxLength(PAVRA_TASK_HISTORY_MAX),
);
const taskDeliveries = Schema.Array(PavraTaskDelivery).check(
  Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX),
);
export const PavraTaskSummary = Schema.Struct({
  id: PavraTaskId,
  machineId: PavraTaskId,
  machineName: Schema.NullOr(Schema.String),
  title: taskTitle,
  reportPreview: Schema.optionalKey(taskTitle),
  status: PavraTaskStatus,
  updatedAt: Schema.NullOr(IsoDateTime),
  unreachable: Schema.Boolean,
  // Oldest to newest status transitions recorded by the serving host.
  history: Schema.optionalKey(taskHistory),
  // One recent report can suggest review. The full instruction stays in details.
  recurringCandidate: Schema.optionalKey(Schema.Literal(true)),
  deliveryCount: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: PAVRA_TASK_DELIVERIES_MAX })),
  ),
  workerName: Schema.optionalKey(PavraWorkerName),
  workerThreadId: Schema.optionalKey(ThreadId),
  workerKind: Schema.optionalKey(PavraWorkerKind),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
  pendingRequest: Schema.optionalKey(PavraTaskPendingRequest),
  handoffMode: Schema.optionalKey(PavraWorkerHandoffMode),
  // Populated when main chat views a task originated by an active side chat.
  originChatId: Schema.optionalKey(ThreadId),
  originChatTitle: Schema.optionalKey(taskTitle),
});
export type PavraTaskSummary = typeof PavraTaskSummary.Type;

// Keep the full request and report out of the live list. Optional metadata lets linked
// tasks outside the recent summary list and 2-tier direct workers render status, worker
// identity, and history without breaking older clients.
export const PavraTaskDetails = Schema.Struct({
  id: PavraTaskId,
  machineId: Schema.optionalKey(PavraTaskId),
  machineName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(PavraTaskStatus),
  updatedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  history: Schema.optionalKey(taskHistory),
  text: taskText,
  result: Schema.NullOr(taskText),
  workers: Schema.Array(Schema.Struct({ threadId: ThreadId, title: taskTitle })),
  deliveries: Schema.optionalKey(taskDeliveries),
  workerName: Schema.optionalKey(PavraWorkerName),
  workerThreadId: Schema.optionalKey(ThreadId),
  workerProjectId: Schema.optionalKey(ProjectId),
  workerKind: Schema.optionalKey(PavraWorkerKind),
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  pendingAttention: Schema.optionalKey(PavraTaskPendingAttention),
  pendingRequest: Schema.optionalKey(PavraTaskPendingRequest),
  handoffMode: Schema.optionalKey(PavraWorkerHandoffMode),
  originChatId: Schema.optionalKey(ThreadId),
  originChatTitle: Schema.optionalKey(taskTitle),
});
export type PavraTaskDetails = typeof PavraTaskDetails.Type;

export const PAVRA_WORK_REPORTS_PAGE_SIZE = 24;

export const PavraWorkQuery = Schema.Struct({
  threadId: ThreadId,
  beforeTaskId: Schema.optionalKey(PavraTaskId),
});
export type PavraWorkQuery = typeof PavraWorkQuery.Type;

const workMachine = Schema.Struct({
  id: PavraTaskId,
  name: Schema.String,
  // "contacted" reflects the last successful sync in this chat, not live online presence.
  state: Schema.Literals(["local", "unknown", "contacted", "unreachable"]),
  lastContactAt: Schema.NullOr(IsoDateTime),
});

export const PavraWorkOverview = Schema.Struct({
  threadId: ThreadId,
  machines: Schema.Array(workMachine),
  reports: Schema.Array(PavraTaskSummary).check(Schema.isMaxLength(PAVRA_WORK_REPORTS_PAGE_SIZE)),
  nextBeforeTaskId: Schema.NullOr(PavraTaskId),
});
export type PavraWorkOverview = typeof PavraWorkOverview.Type;
