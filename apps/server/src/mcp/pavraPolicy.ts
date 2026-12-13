import { isPavraAgentThread, OrchestratorMcpFailure } from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

export const PAVRA_TASK_TOOL_NAME = "pavra_task";

/**
 * T3 orchestration, cross-machine, and thread-lifecycle tools that Pavra personal assistant and
 * supervisor threads must not invoke directly so hierarchy and approvals stay inside `pavra_task`.
 */
export const PAVRA_BLOCKED_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "task_status",
  "task_cancel",
  "create_threads",
  "t3_thread_launch",
  "t3_thread_import",
  "t3_thread_transfer",
  "t3_thread_handoff",
  "t3_worktree_handoff",
  "t3_thread_send",
  "t3_thread_send_attachments",
  "t3_thread_interrupt",
  "t3_thread_force_stop",
  "t3_environment_links",
  "t3_environment_link",
  "t3_environment_unlink",
  "schedule_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "t3_workflow",
  "t3_workflow_stop",
]);

export const isPavraAgentScope = (scope: McpInvocationScope | undefined): boolean =>
  scope?.thread !== undefined && isPavraAgentThread(scope.thread.threadId);

export const isPavraBlockedOrchestrationTool = (toolName: string): boolean =>
  PAVRA_BLOCKED_ORCHESTRATION_TOOLS.has(toolName);

export const pavraOrchestrationDenied = (toolName: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Pavra assistant and supervisor threads cannot call \`${toolName}\` directly. Use \`${PAVRA_TASK_TOOL_NAME}\` instead.`,
  });

export const pavraCrossMachineDenied = (toolName: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Pavra assistant and supervisor threads cannot target another environment with \`${toolName}\`. Use \`${PAVRA_TASK_TOOL_NAME}\` instead.`,
  });

export const pavraOtherThreadWriteDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `Pavra assistant and supervisor threads cannot modify other threads directly. Use \`${PAVRA_TASK_TOOL_NAME}\` instead.`,
  });

export const pavraTaskAccessDenied = (message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });
