import {
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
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
  "notify",
  "projects",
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
    "Pavra role-scoped task dispatch. Caller identity is verified server-side from the calling local thread; never creates a supervisor. Personal assistant (main or side chat): `machines` (list allowed machines), `notify` (`machineId`, `requestId`, `text`: necessary task text only; never conversation history, spaces, private memory, or project permissions). Supervisor: `projects` (list local projects), `assign` (`taskId`, `projectId`, `requestId`, `text`), `report` (`taskId`, `text`, optional `fileNames` from the assigned worker). Both roles: `status` (optional `taskId`), `cancel` (`taskId`). Reuse `requestId` when retrying the same intent; use a new `requestId` for a new intent.",
  parameters: Schema.Struct({
    action: PavraTaskAction,
    machineId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Target machine id from `machines` (for `notify`).",
      }),
    ),
    requestId: Schema.optional(
      PavraTaskIdField.annotate({
        description:
          "Idempotency key for `notify` and `assign`. Reuse the same `requestId` when retrying the same intent.",
      }),
    ),
    taskId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Task id for `assign`, `report`, `status`, or `cancel`.",
      }),
    ),
    projectId: Schema.optional(
      PavraTaskIdField.annotate({
        description: "Local project id from `projects` (for `assign`).",
      }),
    ),
    fileNames: Schema.optional(
      Schema.Array(PavraTaskDeliveryName)
        .check(Schema.isMinLength(1), Schema.isMaxLength(PAVRA_TASK_DELIVERIES_MAX))
        .annotate({
          description:
            "Only on report. Up to six requested basenames from the completed worker's .pavra-output/<taskId>/ folder. No paths. The user selects which to retrieve.",
        }),
    ),
    text: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
        description: "Request, assignment, or report text.",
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
