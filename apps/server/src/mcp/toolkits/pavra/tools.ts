import {
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  PAVRA_MEMORY_CHARS,
  PAVRA_TASK_DELIVERIES_MAX,
  PavraTaskDeliveryName,
  PavraRoutineSpec,
  PavraRoutineSchedule,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PavraPlanning from "../../../pavra/PavraPlanning.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  PAVRA_GOAL_TOOL_NAME,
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
  "assign",
  "status",
  "cancel",
  "report",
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
    "Pavra 2-tier direct multi-machine task gateway. Caller identity is verified server-side from the calling local thread. Personal assistant (main or side chat): `machines` (list all bound machines including this local host `isLocal: true` and linked members), `projects` (`machineId`: list authorized projects on that machine), `probe` (`machineId`: read-only host facts), `readNotes` (`machineId`: read machine-notes.md), `writeNotes` (`machineId`, `content`, optional `expectedRevision`: save reusable host facts/preferences, never credentials), `dispatch` (`machineId`, `requestId`, `workerName`, `text`, optional `projectId` (omit for isolated sandbox dir), optional lossless `verbatimUserExcerpt`, `constraints`, `acceptance`, optional explicit `providerInstanceId`/`model`), `send` (`taskId`, `requestId`, `text`: follow up or resume an existing named worker preserving workerName and history), `status` (optional `taskId`), `cancel` (`taskId`), and legacy `notify` (`machineId`, `requestId`, `text`). Never include private MEMORY.md, private chats, or credentials in worker briefs. Reuse `requestId` only when retrying the exact same intent.",
  parameters: Schema.Struct({
    action: PavraTaskAction,
    machineId: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Target machine id from `machines` (for `projects`, `probe`, `readNotes`, `writeNotes`, `dispatch`, or `notify`).",
      }),
    ),
    requestId: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Idempotency key for `dispatch`, `send`, `notify`, and `assign`. Reuse the same `requestId` only when retrying the exact same intent.",
      }),
    ),
    taskId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Task id for `send`, `status`, `cancel`, `assign`, or `report`.",
      }),
    ),
    projectId: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Authorized project id from `projects` (for `dispatch` or `assign`). Omit on `dispatch` for an isolated non-code sandbox directory.",
      }),
    ),
    workerName: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
        description:
          "Human-readable worker handle for `dispatch` (1-48 safe characters, no control/bidi chars or path separators; deduplicated per host).",
      }),
    ),
    verbatimUserExcerpt: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(8000)).annotate({
        description:
          "Optional verbatim excerpt of the user's request passed directly to the worker on `dispatch` without rewriting.",
      }),
    ),
    constraints: Schema.optional(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1000)))
        .check(Schema.isMaxLength(20))
        .annotate({
          description:
            "Optional list of hard constraints passed directly to the worker on `dispatch`.",
        }),
    ),
    acceptance: Schema.optional(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1000)))
        .check(Schema.isMaxLength(20))
        .annotate({
          description:
            "Optional list of acceptance criteria passed directly to the worker on `dispatch`.",
        }),
    ),
    providerInstanceId: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120)).annotate({
        description:
          "Optional explicit provider instance id on the target machine (only when requested by the user; fails explicitly if unavailable).",
      }),
    ),
    model: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(160)).annotate({
        description:
          "Optional explicit model slug on the target machine (only when requested by the user; fails explicitly if unavailable).",
      }),
    ),
    content: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS)).annotate({
        description:
          "Full replacement text for `writeNotes` (up to 200 lines / 16,000 characters; empty string clears notes). Never store credentials.",
      }),
    ),
    expectedRevision: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Optional SHA-256 revision from `readNotes` for optimistic conflict protection on `writeNotes`.",
      }),
    ),
    fileNames: Schema.optional(
      Schema.Array(PavraTaskDeliveryName)
        .check(Schema.isMinLength(1), Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX))
        .annotate({
          description:
            "Only on legacy supervisor report. Up to six requested basenames from the completed worker's .pavra-output/<taskId>/ folder.",
        }),
    ),
    text: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
        description:
          "Structured task brief (`dispatch`), follow-up message (`send`), legacy `notify`/`assign`/`report` text.",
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
    "Use a machineId from pavra_task machines, stable requestId, minimal task text, future startAt with offset or Z, IANA timeZone and daily or weekly repeat. " +
    "Clarify ambiguous times. For a reminder use pavra_reminder. For a read-only progress check use pavra_goal track.",
  parameters: Schema.Struct({
    requestId: PavraTaskIdField,
    machineId: PavraRoutineSpec.fields.machineId,
    text: PavraRoutineSpec.fields.text,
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

export const PavraToolkit = Toolkit.make(
  PavraTaskTool,
  PavraGoalTool,
  PavraReminderTool,
  PavraRoutineTool,
);
