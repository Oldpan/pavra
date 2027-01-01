import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isPavraAgentThread, isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import * as Effect from "effect/Effect";

import * as PavraChatService from "../../../pavra/PavraChatService.ts";
import * as PavraDispatch from "../../../pavra/PavraDispatch.ts";
import * as PavraMemoryService from "../../../pavra/PavraMemoryService.ts";
import * as PavraPlanning from "../../../pavra/PavraPlanning.ts";
import * as PavraSpaceService from "../../../pavra/PavraSpaceService.ts";
import { normalizeWorkerName } from "../../../pavra/taskLedger.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  PAVRA_CHAT_TOOL_NAME,
  PAVRA_GOAL_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_REMINDER_TOOL_NAME,
  PAVRA_ROUTINE_TOOL_NAME,
  PAVRA_SPACE_TOOL_NAME,
  PAVRA_TASK_TOOL_NAME,
  pavraTaskAccessDenied,
} from "../../pavraPolicy.ts";
import { readCaller } from "../../threadAccess.ts";
import { PavraToolkit } from "./tools.ts";

// Untraced: runs inside the enclosing MCP tool call span.
const requirePavraCaller = Effect.fnUntraced(function* (options: {
  readonly toolName: string;
  readonly allowed: (threadId: ThreadId) => boolean;
  readonly roleLabel: string;
  readonly threadDeniedMessage: string;
}) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client !== undefined) {
    return yield* pavraTaskAccessDenied(
      `${options.toolName} is only available to a local ${options.roleLabel}, not an outside or peer MCP client.`,
    );
  }
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_credential_required",
      message: `${options.toolName} requires a local ${options.roleLabel}.`,
    });
  }
  if (scope.thread.subagent === true) {
    return yield* pavraTaskAccessDenied(`Subagent threads cannot invoke ${options.toolName}.`);
  }
  if (!options.allowed(scope.thread.threadId)) {
    return yield* pavraTaskAccessDenied(options.threadDeniedMessage);
  }
  const { caller } = yield* readCaller();
  if (caller === undefined || caller.id !== scope.thread.threadId) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  if (caller.linkOrigin !== undefined) {
    return yield* pavraTaskAccessDenied(`Peer-linked threads cannot invoke ${options.toolName}.`);
  }
  return caller;
});

// Untraced: shares the MCP tool span. The authenticated thread is never an input field.
const runPlan = Effect.fnUntraced(function* (
  toolName: typeof PAVRA_GOAL_TOOL_NAME | typeof PAVRA_REMINDER_TOOL_NAME,
  input: PavraPlanning.PavraPlanInput,
) {
  const caller = yield* requirePavraCaller({
    toolName,
    allowed: isPavraPersonalThread,
    roleLabel: "Pavra personal assistant chat",
    threadDeniedMessage: toolName + " is only available to Pavra personal assistant chats.",
  });
  const checked = PavraPlanning.checkPlanInput(input);
  if (!checked.ok)
    return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: checked.message });
  const planning = yield* PavraPlanning.PavraPlanning;
  return yield* planning.run(caller.id, input);
});

const handlers = {
  pavra_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* requirePavraCaller({
        toolName: PAVRA_TASK_TOOL_NAME,
        allowed: isPavraAgentThread,
        roleLabel: "Pavra assistant or supervisor thread",
        threadDeniedMessage:
          "pavra_task is only available to Pavra personal assistant and supervisor threads.",
      });
      const dispatch = yield* PavraDispatch.PavraDispatch;
      return yield* dispatch.run(caller.id, {
        action: input.action,
        ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.workerName === undefined ? {} : { workerName: input.workerName }),
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.verbatimUserExcerpt === undefined
          ? {}
          : { verbatimUserExcerpt: input.verbatimUserExcerpt }),
        ...(input.constraints === undefined ? {} : { constraints: input.constraints }),
        ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
        ...(input.providerInstanceId === undefined
          ? {}
          : { providerInstanceId: input.providerInstanceId }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
        ...(input.handoffMode === undefined ? {} : { handoffMode: input.handoffMode }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
      });
    }),
  ),
  pavra_routine: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* requirePavraCaller({
        toolName: PAVRA_ROUTINE_TOOL_NAME,
        allowed: isPavraPersonalThread,
        roleLabel: "personal assistant",
        threadDeniedMessage: "Only personal assistant chats can propose recurring work.",
      });
      const checked = PavraPlanning.checkSchedule(input.startAt, input.timeZone, input.repeat);
      if (!checked.ok || !checked.schedule)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: checked.ok ? "Choose a valid schedule." : checked.message,
        });
      let normalizedWorkerName: string | undefined;
      if (input.workerName !== undefined) {
        const parsed = normalizeWorkerName(input.workerName);
        if (!parsed) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Provide a valid workerName (1-48 safe characters, no control/bidi characters or path separators).",
          });
        }
        normalizedWorkerName = parsed;
      }
      const service = yield* PavraPlanning.PavraRoutineProposals;
      yield* service
        .propose(caller.id, {
          requestId: input.requestId,
          machineId: input.machineId,
          text: input.text,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(normalizedWorkerName !== undefined ? { workerName: normalizedWorkerName } : {}),
          ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
          ...(input.autonomy !== undefined ? { autonomy: input.autonomy } : {}),
          ...(input.reportMode !== undefined ? { reportMode: input.reportMode } : {}),
          schedule: { ...checked.schedule, repeat: input.repeat },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
      return {
        message:
          "The schedule is awaiting user authorization in this chat. No work has been dispatched.",
      };
    }),
  ),
  pavra_goal: McpToolAccess.actsAsCaller((input) =>
    runPlan(PAVRA_GOAL_TOOL_NAME, {
      ...input,
      action: input.action === "list" ? "listGoals" : input.action,
    }),
  ),
  pavra_reminder: McpToolAccess.actsAsCaller((input) =>
    runPlan(PAVRA_REMINDER_TOOL_NAME, {
      ...input,
      action:
        input.action === "list"
          ? "listReminders"
          : input.action === "set"
            ? "setReminder"
            : input.action,
    }),
  ),
  pavra_memory: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* requirePavraCaller({
        toolName: PAVRA_MEMORY_TOOL_NAME,
        allowed: isPavraPersonalThread,
        roleLabel: "Pavra personal assistant chat",
        threadDeniedMessage: "pavra_memory is only available to Pavra personal assistant chats.",
      });
      const memory = yield* PavraMemoryService.PavraMemoryMcp;
      return yield* memory.query(caller.id, {
        action: input.action,
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
        ...(input.ref === undefined ? {} : { ref: input.ref }),
        ...(input.startLine === undefined ? {} : { startLine: input.startLine }),
        ...(input.endLine === undefined ? {} : { endLine: input.endLine }),
        ...(input.claimId === undefined ? {} : { claimId: input.claimId }),
      });
    }),
  ),
  pavra_chat: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* requirePavraCaller({
        toolName: PAVRA_CHAT_TOOL_NAME,
        allowed: isPavraPersonalThread,
        roleLabel: "Pavra personal assistant chat",
        threadDeniedMessage: "pavra_chat is only available to Pavra personal assistant chats.",
      });
      const chatHub = yield* PavraChatService.PavraChatMcp;
      return yield* chatHub.run(caller.id, {
        action: input.action,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.spaceId === undefined ? {} : { spaceId: input.spaceId }),
        ...(input.initialPrompt === undefined ? {} : { initialPrompt: input.initialPrompt }),
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      });
    }),
  ),
  pavra_space: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* requirePavraCaller({
        toolName: PAVRA_SPACE_TOOL_NAME,
        allowed: isPavraPersonalThread,
        roleLabel: "Pavra personal assistant chat",
        threadDeniedMessage: "pavra_space is only available to Pavra personal assistant chats.",
      });
      const spaceMcp = yield* PavraSpaceService.PavraSpaceMcp;
      return yield* spaceMcp.run(caller.id, {
        action: input.action,
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.planPrompt === undefined ? {} : { planPrompt: input.planPrompt }),
        ...(input.linkedGoalIds === undefined ? {} : { linkedGoalIds: input.linkedGoalIds }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PavraToolkit.tools>;

export const layer = McpToolAccess.toLayer(PavraToolkit, handlers);
