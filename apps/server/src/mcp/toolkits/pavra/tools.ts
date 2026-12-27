import { NonBlankString, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PAVRA_MEMORY_CHARS, PavraWorkerHandoffMode } from "@t3tools/contracts/pavraAssistant";
import { PavraRoutineSchedule, PavraRoutineSpec } from "@t3tools/contracts/pavraRoutines";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PavraMemoryService from "../../../pavra/PavraMemoryService.ts";
import * as PavraPlanning from "../../../pavra/PavraPlanning.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  PAVRA_GOAL_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_REMINDER_TOOL_NAME,
  PAVRA_ROUTINE_TOOL_NAME,
  PAVRA_TASK_TOOL_NAME,
} from "../../pavraPolicy.ts";

const PavraTaskAction = Schema.Literals([
  "machines",
  "projects",
  "probe",
  "readNotes",
  "writeNotes",
  "dispatch",
  "send",
  "notify",
  "status",
  "cancel",
]);

const PavraGoalAction = Schema.Literals([
  "list",
  "create",
  "createTracked",
  "track",
  "update",
  "complete",
  "reopen",
  "linkTask",
  "unlinkTask",
]);

const PavraReminderAction = Schema.Literals([
  "list",
  "set",
  "pause",
  "resume",
  "cancel",
  "snooze",
  "acknowledge",
]);

const PavraReminderRepeat = Schema.Literals(["once", "daily", "weekly"]);

const PavraTaskIdField = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

const PavraTaskTool = Tool.make(PAVRA_TASK_TOOL_NAME, {
  description:
    "Multi-machine worker gateway for ALL host/coding/shell tasks on local coordinator (`isLocal: true`) and remote members. Actions: `machines`, `projects` (`machineId`), `probe` (`machineId`), `readNotes`/`writeNotes`, `dispatch` (`machineId`, `requestId`, `workerName`, `text`, optional `projectId`/sandbox, `verbatimUserExcerpt`/`constraints`/`acceptance`, explicit `providerInstanceId`/`model`, `handoffMode`), `send`, `notify`, `status` (optional `taskId`, `scope`: `'all'` default in main chat or `'this_chat'`), `cancel`.",
  parameters: Schema.Struct({
    action: PavraTaskAction,
    machineId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Machine id from `machines`.",
      }),
    ),
    requestId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Idempotency key for `dispatch`, `send`, or `notify`.",
      }),
    ),
    taskId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Task id for `send`, `status`, or `cancel`.",
      }),
    ),
    projectId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Authorized project id from `projects`; omit for sandbox.",
      }),
    ),
    workerName: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
        description: "Worker handle (1-48 safe chars, no path separators/control chars).",
      }),
    ),
    verbatimUserExcerpt: Schema.optional(
      NonBlankString.check(Schema.isMaxLength(8000)).annotate({
        description: "Verbatim user request excerpt for `dispatch`.",
      }),
    ),
    constraints: Schema.optional(
      Schema.Array(NonBlankString.check(Schema.isMaxLength(1000)))
        .check(Schema.isMaxLength(20))
        .annotate({
          description: "Hard constraints for `dispatch`.",
        }),
    ),
    acceptance: Schema.optional(
      Schema.Array(NonBlankString.check(Schema.isMaxLength(1000)))
        .check(Schema.isMaxLength(20))
        .annotate({
          description: "Acceptance criteria for `dispatch`.",
        }),
    ),
    providerInstanceId: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120)).annotate({
        description: "Explicit provider id when user requested one.",
      }),
    ),
    model: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(160)).annotate({
        description: "Explicit model slug when user requested one.",
      }),
    ),
    content: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)).annotate({
        description: "Full replacement text for `writeNotes` (<=200 lines/16k chars; no secrets).",
      }),
    ),
    expectedRevision: Schema.optional(
      PavraTaskIdField.annotate({
        description: "SHA-256 revision from `readNotes` (required when updating non-empty notes).",
      }),
    ),
    text: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
        description: "Task brief (`dispatch`/`notify`) or follow-up (`send`).",
      }),
    ),
    handoffMode: Schema.optional(
      PavraWorkerHandoffMode.annotate({
        description: "Optional completion handoff for `dispatch`: immediate, batch, or silent.",
      }),
    ),
    scope: Schema.optional(
      Schema.Literals(["all", "this_chat"]).annotate({
        description: "`status` scope in main chat: `'all'` (default) or `'this_chat'`.",
      }),
    ),
  }),
  success: Schema.Struct({
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraDispatch.PavraDispatch,
  ],
})
  .annotate(Tool.Title, "Pavra task dispatch")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraAgentThreadsOnly);

const planFields = {
  requestId: Schema.optional(
    PavraTaskIdField.annotate({ description: "Required for changes. Reuse only for retries." }),
  ),
  goalId: Schema.optional(
    PavraTaskIdField.annotate({
      description: "Existing goal from list. Omit for list, create and createTracked.",
    }),
  ),
  startAt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  timeZone: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  repeat: Schema.optional(PavraReminderRepeat),
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
};

const planTool = {
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraPlanning.PavraPlanning,
  ],
};

const reviewGuidance =
  "Each change needs a requestId and only creates a pending confirmation proposal here. Never self-confirm or claim it was applied. " +
  "For a schedule supply startAt (future ISO 8601 with offset or Z), IANA timeZone and repeat together. Clarify ambiguous times first. " +
  "Machine tasks are separate (pavra_task).";

const PavraGoalTool = Tool.make(PAVRA_GOAL_TOOL_NAME, {
  ...planTool,
  description:
    "Goals are shared by all personal chats. Keep private text out of titles and details. " +
    "Use list (query, offset, 20 per page), create (title, optional detail, parentId or spaceId, taskId and schedule), " +
    "update (title or detail), complete, reopen, linkTask or unlinkTask. " +
    "For progress checks use track (existing goalId) or createTracked (new title). Both require a daily or weekly schedule. Optional staleDays is 1, 3 (default) or 7. Only new issues are flagged here. " +
    reviewGuidance,
  parameters: Schema.Struct({
    action: PavraGoalAction,
    staleDays: Schema.optional(Schema.Literals([1, 3, 7])),
    ...planFields,
    title: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120)).annotate({
        description:
          "Shared goal title (required for `create` or `createTracked`, optional for `update`).",
      }),
    ),
    detail: Schema.optional(
      Schema.String.check(Schema.isMaxLength(500)).annotate({
        description: "Optional shared text. Use an empty string to clear it on `update`.",
      }),
    ),
    parentId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Active parent goal id for creating a subgoal (omit `spaceId`).",
      }),
    ),
    spaceId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Space id for creating a top-level goal (omit `parentId`).",
      }),
    ),
    taskId: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Task from this chat. Required for `linkTask` and `unlinkTask`, optional for `create` or `createTracked`.",
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Pavra goals")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

const PavraReminderTool = Tool.make(PAVRA_REMINDER_TOOL_NAME, {
  ...planTool,
  description:
    "Reminders stay in this chat and never start work. Use list (query, offset, 20 per page) or provide goalId for " +
    "set (schedule required), pause, resume, cancel, snooze by one hour or acknowledge. For a new goal with a reminder use pavra_goal create. " +
    reviewGuidance,
  parameters: Schema.Struct({
    action: PavraReminderAction,
    ...planFields,
  }),
})
  .annotate(Tool.Title, "Pavra goal reminders")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

const PavraRoutineTool = Tool.make(PAVRA_ROUTINE_TOOL_NAME, {
  description:
    "Propose recurring machine work for the user to authorize here. This never runs or confirms work. " +
    "Use a machineId from pavra_task machines, stable requestId, minimal task text, optional projectId (omit for sandbox) and workerName, future startAt with offset or Z, IANA timeZone and daily or weekly repeat. " +
    "Clarify ambiguous times. For a reminder use pavra_reminder. For a read-only progress check use pavra_goal track.",
  parameters: Schema.Struct({
    requestId: PavraTaskIdField,
    machineId: PavraRoutineSpec.fields.machineId,
    text: PavraRoutineSpec.fields.text,
    projectId: Schema.optional(
      ProjectId.annotate({
        description: "Optional authorized project id from `pavra_task projects`; omit for sandbox.",
      }),
    ),
    workerName: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
        description: "Optional worker handle for recurring runs (1-48 safe chars).",
      }),
    ),
    goalId: Schema.optional(
      Schema.String.check(Schema.isUUID()).annotate({
        description: "Optional existing shared goal UUID to link this recurring routine to.",
      }),
    ),
    startAt: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    timeZone: PavraRoutineSchedule.fields.timeZone,
    repeat: PavraRoutineSchedule.fields.repeat,
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraPlanning.PavraRoutineProposals,
  ],
})
  .annotate(Tool.Title, "Propose recurring machine work")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

const PavraMemoryAction = Schema.Literals(["search", "get", "explain"]);
const PavraMemorySourceKind = Schema.Literals([
  "memory",
  "claim",
  "home_note",
  "daily_note",
  "private_note",
  "shared_summary",
  "saved_excerpt",
  "goal",
  "result",
  "chat_history",
]);

const PavraMemoryTool = Tool.make(PAVRA_MEMORY_TOOL_NAME, {
  description:
    "Scoped memory lookup: `search` (`query`, `limit` 1-10, `kinds`), `get` (`ref`, `startLine`/`endLine`, <=4k), `explain` (`claimId`/`query`). Main and active side chats can search non-forgotten, non-expired MEMORY.md, standing files, daily logs, claims, notes, shared summaries, goals, and active personal chat history.",
  parameters: Schema.Struct({
    action: PavraMemoryAction,
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
    kinds: Schema.optional(Schema.Array(PavraMemorySourceKind).check(Schema.isMaxLength(10))),
    ref: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    startLine: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    endLine: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    claimId: Schema.optional(Schema.String.check(Schema.isUUID())),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraMemoryService.PavraMemoryMcp,
  ],
})
  .annotate(Tool.Title, "Pavra memory lookup")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

export const PavraToolkit = Toolkit.make(
  PavraTaskTool,
  PavraGoalTool,
  PavraReminderTool,
  PavraRoutineTool,
  PavraMemoryTool,
);
