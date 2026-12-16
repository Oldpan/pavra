import {
  isPavraAgentThread,
  isPavraPersonalThread,
  isPavraSideChat,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

export const PAVRA_TASK_TOOL_NAME = "pavra_task";
export const PAVRA_GOAL_TOOL_NAME = "pavra_goal";
export const PAVRA_REMINDER_TOOL_NAME = "pavra_reminder";
export const PAVRA_ROUTINE_TOOL_NAME = "pavra_routine";

/**
 * T3 orchestration, cross-machine, and thread-lifecycle tools that Pavra personal assistant and
 * supervisor threads must not invoke directly so hierarchy and approvals stay inside `pavra_task`.
 */
export const PAVRA_BLOCKED_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  // Generic history and project tools can return other chats' text or project settings.
  "t3_thread_search",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "t3_thread_configure",
  "t3_pending_request",
  "t3_queue",
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  // Home widgets are shared across an environment, outside the current conversation.
  "t3_widget_list",
  "t3_widget_set",
  "t3_widget_delete",
  "t3_worktree_list",
  "t3_worktree_status",
  "list_scheduled_tasks",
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
  "t3_environment_read",
  "t3_environment_preferences_update",
  "t3_mcp_servers_read",
  "t3_mcp_server_update",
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

export function canAccessPavraThread(scope: McpInvocationScope, target: ThreadId) {
  return (
    scope.thread?.threadId === target || (!isPavraAgentThread(target) && !isPavraAgentScope(scope))
  );
}

export const pavraOrchestrationDenied = (toolName: string, scope: McpInvocationScope) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      scope.thread && isPavraSideChat(scope.thread.threadId)
        ? `This side chat cannot use \`${toolName}\`. Stay in the current conversation; use \`${PAVRA_TASK_TOOL_NAME}\` for machine tasks, or \`${PAVRA_GOAL_TOOL_NAME}\` and \`${PAVRA_REMINDER_TOOL_NAME}\` for goals and reminders.`
        : scope.thread && isPavraPersonalThread(scope.thread.threadId)
          ? `This Pavra assistant cannot use \`${toolName}\`. Use \`${PAVRA_TASK_TOOL_NAME}\` for machine tasks, or \`${PAVRA_GOAL_TOOL_NAME}\` and \`${PAVRA_REMINDER_TOOL_NAME}\` for goals and reminders.`
          : `This Pavra role cannot use \`${toolName}\`. For machine tasks use \`${PAVRA_TASK_TOOL_NAME}\`.`,
  });

export const pavraThreadAccessDenied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Pavra keeps this conversation separate. Only the active conversation is available here.",
  });

export const pavraTaskAccessDenied = (message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });
