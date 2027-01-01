import { NonBlankString, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PAVRA_MEMORY_CHARS,
  PavraWorkerAutonomy,
  PavraWorkerHandoffMode,
} from "@t3tools/contracts/pavraAssistant";
import {
  PavraRoutineReportMode,
  PavraRoutineSchedule,
  PavraRoutineSpec,
} from "@t3tools/contracts/pavraRoutines";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PavraChatService from "../../../pavra/PavraChatService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PavraMemoryService from "../../../pavra/PavraMemoryService.ts";
import * as PavraPlanning from "../../../pavra/PavraPlanning.ts";
import * as PavraSpaceService from "../../../pavra/PavraSpaceService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  PAVRA_CHAT_TOOL_NAME,
  PAVRA_GOAL_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_REMINDER_TOOL_NAME,
  PAVRA_ROUTINE_TOOL_NAME,
  PAVRA_SPACE_TOOL_NAME,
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
    "Multi-machine worker gateway for ALL host/coding/shell tasks on coordinator (`isLocal: true`) and members. Actions: `machines`, `projects`, `probe`, `readNotes`/`writeNotes`, `dispatch` (`machineId`, `requestId`, `workerName`, `text`, optional `projectId`/sandbox, `verbatimUserExcerpt`/`constraints`/`acceptance`, explicit `providerInstanceId`/`model`, `handoffMode`), `send`, `notify`, `status` (`taskId`, `scope`: `'all'`|`'this_chat'`), `cancel`.",
  parameters: Schema.Struct({
    action: PavraTaskAction,
    machineId: Schema.optional(PavraTaskIdField),
    requestId: Schema.optional(PavraTaskIdField),
    taskId: Schema.optional(PavraTaskIdField),
    projectId: Schema.optional(PavraTaskIdField),
    workerName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    verbatimUserExcerpt: Schema.optional(NonBlankString.check(Schema.isMaxLength(8000))),
    constraints: Schema.optional(
      Schema.Array(NonBlankString.check(Schema.isMaxLength(1000))).check(Schema.isMaxLength(20)),
    ),
    acceptance: Schema.optional(
      Schema.Array(NonBlankString.check(Schema.isMaxLength(1000))).check(Schema.isMaxLength(20)),
    ),
    providerInstanceId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    content: Schema.optional(Schema.String.check(Schema.isMaxLength(PAVRA_MEMORY_CHARS))),
    expectedRevision: Schema.optional(PavraTaskIdField),
    text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120_000))),
    handoffMode: Schema.optional(PavraWorkerHandoffMode),
    scope: Schema.optional(Schema.Literals(["all", "this_chat"])),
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
  requestId: Schema.optional(PavraTaskIdField),
  goalId: Schema.optional(PavraTaskIdField),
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
  "Writes need requestId and only create a pending proposal. Schedules need future ISO startAt (offset/Z), IANA timeZone, repeat. Machine work: pavra_task.";

const PavraGoalTool = Tool.make(PAVRA_GOAL_TOOL_NAME, {
  ...planTool,
  description:
    "Shared goals (no private text): list, create (title, detail, parentId/spaceId, taskId, schedule), " +
    "update, complete, reopen, linkTask/unlinkTask, track (goalId) or createTracked (title, daily/weekly, staleDays 1|3|7). " +
    reviewGuidance,
  parameters: Schema.Struct({
    action: PavraGoalAction,
    staleDays: Schema.optional(Schema.Literals([1, 3, 7])),
    ...planFields,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    detail: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    parentId: Schema.optional(PavraTaskIdField),
    spaceId: Schema.optional(PavraTaskIdField),
    taskId: Schema.optional(PavraTaskIdField),
  }),
})
  .annotate(Tool.Title, "Pavra goals")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

const PavraReminderTool = Tool.make(PAVRA_REMINDER_TOOL_NAME, {
  ...planTool,
  description:
    "Chat-local reminders (never start work): list (query, offset), or goalId with set (schedule), pause, resume, cancel, snooze (1h), acknowledge. " +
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
    "Propose recurring machine work for user authorization (never runs/confirms). Needs machineId, requestId, text, optional projectId/workerName/goalId/autonomy/reportMode, future ISO startAt, IANA timeZone, daily|weekly repeat.",
  parameters: Schema.Struct({
    requestId: PavraTaskIdField,
    machineId: PavraRoutineSpec.fields.machineId,
    text: PavraRoutineSpec.fields.text,
    projectId: Schema.optional(ProjectId),
    workerName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    goalId: Schema.optional(Schema.String.check(Schema.isUUID())),
    autonomy: Schema.optional(PavraWorkerAutonomy),
    reportMode: Schema.optional(PavraRoutineReportMode),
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
  "dream_log",
  "relationship",
  "playbook",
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
    kinds: Schema.optional(Schema.Array(PavraMemorySourceKind).check(Schema.isMaxLength(13))),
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

const PavraChatAction = Schema.Literals(["list", "read", "create", "report"]);

const PavraChatTool = Tool.make(PAVRA_CHAT_TOOL_NAME, {
  description:
    "Hub chat orchestration. Main chat: `list`, `read` (`threadId`, `limit` 1-60), `create` (`title`, `requestId`, optional `spaceId`/`initialPrompt`). Active side chat: `report` (`summary`, `requestId`) to send a takeaway to main chat.",
  parameters: Schema.Struct({
    action: PavraChatAction,
    threadId: Schema.optional(PavraTaskIdField),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }))),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    spaceId: Schema.optional(PavraTaskIdField),
    initialPrompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8000))),
    summary: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1200))),
    requestId: Schema.optional(PavraTaskIdField),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraChatService.PavraChatMcp,
  ],
})
  .annotate(Tool.Title, "Pavra chat hub")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

const PavraSpaceAction = Schema.Literals(["list", "propose", "status"]);
const PavraSpaceKindField = Schema.Literals(["markdown", "interactive"]);

const PavraSpaceTool = Tool.make(PAVRA_SPACE_TOOL_NAME, {
  description:
    "Spaces: list, propose (requestId, title, description, kind: markdown|interactive, planPrompt, linkedGoalIds?), status (proposalId|requestId). Pending proposals only; user builds.",
  parameters: Schema.Struct({
    action: PavraSpaceAction,
    requestId: Schema.optional(Schema.String),
    proposalId: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
    kind: Schema.optional(PavraSpaceKindField),
    planPrompt: Schema.optional(Schema.String),
    linkedGoalIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PavraSpaceService.PavraSpaceMcp,
  ],
})
  .annotate(Tool.Title, "Pavra spaces")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.pavraPersonalThreadsOnly);

export const PavraToolkit = Toolkit.make(
  PavraTaskTool,
  PavraGoalTool,
  PavraReminderTool,
  PavraRoutineTool,
  PavraMemoryTool,
  PavraChatTool,
  PavraSpaceTool,
);
