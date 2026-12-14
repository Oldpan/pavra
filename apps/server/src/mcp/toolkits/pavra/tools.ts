import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { PAVRA_TASK_TOOL_NAME } from "../../pavraPolicy.ts";

const PavraTaskAction = Schema.Literals([
  "machines",
  "notify",
  "projects",
  "assign",
  "status",
  "cancel",
  "report",
]);

const PavraTaskIdField = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

const PavraTaskTool = Tool.make(PAVRA_TASK_TOOL_NAME, {
  description:
    "Pavra role-scoped task dispatch. Caller identity is verified server-side from the calling local thread; never creates a supervisor. Personal assistant (main or side chat): `machines` (list allowed machines), `notify` (`machineId`, `requestId`, `text`: necessary task text only; never conversation history, spaces, private memory, or project permissions). Supervisor: `projects` (list local projects), `assign` (`taskId`, `projectId`, `requestId`, `text`), `report` (`taskId`, `text`). Both roles: `status` (optional `taskId`), `cancel` (`taskId`). Reuse `requestId` when retrying the same intent; use a new `requestId` for a new intent.",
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

export const PavraToolkit = Toolkit.make(PavraTaskTool);
