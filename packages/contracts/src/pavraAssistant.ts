import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";

// MEMORY.md is the short index. Longer notes stay in the assistant's private home.
export const PAVRA_MEMORY_LINES = 200;
export const PAVRA_MEMORY_CHARS = 16_000;
// A UI hint only. The server verifies the stored identity, project, thread and working folder.
export const PAVRA_ASSISTANT_PROJECT_PREFIX = "pavra-home-";
export function isPavraAssistantProject(id: string): boolean {
  return id.startsWith(PAVRA_ASSISTANT_PROJECT_PREFIX);
}
export const PAVRA_ASSISTANT_THREAD_PREFIX = "pavra-assistant-";
export const PAVRA_SUPERVISOR_THREAD_PREFIX = "pavra-supervisor-";
export function isPavraPersonalThread(id: string): boolean {
  return id.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX);
}
export function isPavraAgentThread(id: string): boolean {
  return isPavraPersonalThread(id) || id.startsWith(PAVRA_SUPERVISOR_THREAD_PREFIX);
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
});
export type PavraTaskSummary = typeof PavraTaskSummary.Type;

// Keep the full request and report out of the live list. Only the owning supervisor
// can link to its local project threads. Optional metadata lets linked tasks outside
// the recent summary list render status and history without breaking older clients.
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
