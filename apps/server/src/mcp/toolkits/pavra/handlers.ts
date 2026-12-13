import { isPavraAgentThread, isPavraSideChat, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { pavraTaskAccessDenied } from "../../pavraPolicy.ts";
import { readCaller } from "../../threadAccess.ts";
import { PavraToolkit } from "./tools.ts";

const handlers = {
  pavra_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.client !== undefined) {
        return yield* pavraTaskAccessDenied(
          "pavra_task is only available to a local Pavra assistant or supervisor thread, not an outside or peer MCP client.",
        );
      }
      if (scope.thread === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_credential_required",
          message: "pavra_task requires a local Pavra assistant or supervisor thread.",
        });
      }
      if (scope.thread.subagent === true) {
        return yield* pavraTaskAccessDenied("Subagent threads cannot invoke pavra_task.");
      }
      if (!isPavraAgentThread(scope.thread.threadId) || isPavraSideChat(scope.thread.threadId)) {
        return yield* pavraTaskAccessDenied(
          "pavra_task is only available to Pavra personal assistant and supervisor threads.",
        );
      }
      const { caller } = yield* readCaller();
      if (caller === undefined || caller.id !== scope.thread.threadId) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread was not found.",
        });
      }
      if (caller.linkOrigin !== undefined) {
        return yield* pavraTaskAccessDenied("Peer-linked threads cannot invoke pavra_task.");
      }
      const dispatch = yield* PavraDispatch.PavraDispatch;
      return yield* dispatch.run(caller.id, {
        action: input.action,
        ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.text === undefined ? {} : { text: input.text }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PavraToolkit.tools>;

export const layer = McpToolAccess.toLayer(PavraToolkit, handlers);
