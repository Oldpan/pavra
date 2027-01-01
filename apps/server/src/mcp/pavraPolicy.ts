import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  isPavraAgentThread,
  isPavraPersonalThread,
  isPavraWorkerThread,
} from "@t3tools/contracts/pavraAssistant";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

export const PAVRA_TASK_TOOL_NAME = "pavra_task";
export const PAVRA_GOAL_TOOL_NAME = "pavra_goal";
export const PAVRA_REMINDER_TOOL_NAME = "pavra_reminder";
export const PAVRA_ROUTINE_TOOL_NAME = "pavra_routine";
export const PAVRA_MEMORY_TOOL_NAME = "pavra_memory";
export const PAVRA_CHAT_TOOL_NAME = "pavra_chat";
export const PAVRA_SPACE_TOOL_NAME = "pavra_space";

/**
 * Explicit allowlist of MCP tools exposed to Pavra Personal Assistant (and legacy supervisor)
 * threads. Everything outside this set (coding/PR/Issue/Device/Preview/Orchestrator/Theme/Widget
 * tools) is hidden from discovery and refused on execution so context stays bounded and
 * project/machine boundaries stay strictly inside `pavra_task`.
 */
export const PAVRA_AGENT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  PAVRA_TASK_TOOL_NAME,
  PAVRA_GOAL_TOOL_NAME,
  PAVRA_REMINDER_TOOL_NAME,
  PAVRA_ROUTINE_TOOL_NAME,
  PAVRA_MEMORY_TOOL_NAME,
  PAVRA_CHAT_TOOL_NAME,
  PAVRA_SPACE_TOOL_NAME,
  "send_to_user",
  "request_secret",
  "html_preview",
  "html_render",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "tool_search",
  "tool_call",
]);

/**
 * MCP tools exposed to Pavra worker threads: session-scoped browser (`preview_*`) and device
 * (`device_*`) tools stay available, while orchestration, cross-thread/project, and `pavra_*`
 * tools remain blocked.
 */
export const PAVRA_WORKER_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "send_to_user",
  "request_secret",
  "html_preview",
  "html_render",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "preview_status",
  "preview_open",
  "preview_dialog",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_close",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  "tool_search",
  "tool_call",
]);

/**
 * T3 orchestration, cross-machine, and thread-lifecycle tools blocked on Pavra assistant and
 * worker threads (kept exported for policy verification tests).
 */
export const PAVRA_BLOCKED_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  // Generic history and project tools can return other chats' text or project settings.
  "t3_thread_search",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "t3_thread_configure",
  "t3_thread_update",
  "t3_thread_organize",
  "t3_thread_group",
  "t3_pending_request",
  "t3_queue",
  "t3_background_wait",
  "t3_submit_output",
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  // Home widgets, themes, and environment feedback are shared outside the current conversation.
  "t3_widget_list",
  "t3_widget_set",
  "t3_widget_delete",
  "t3_theme_read",
  "t3_theme_set",
  "t3_feedback",
  "t3_preview_list",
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

export const isPavraWorkerScope = (scope: McpInvocationScope | undefined): boolean =>
  scope?.thread !== undefined &&
  (scope.thread.pavraWorker === true || isPavraWorkerThread(scope.thread.threadId));

export const isPavraToolDeniedForScope = (
  scope: McpInvocationScope | undefined,
  toolName: string,
): boolean => {
  if (isPavraAgentScope(scope)) {
    return !PAVRA_AGENT_ALLOWED_TOOLS.has(toolName);
  }
  if (isPavraWorkerScope(scope)) {
    return !PAVRA_WORKER_ALLOWED_TOOLS.has(toolName);
  }
  return false;
};

export function canAccessPavraThread(scope: McpInvocationScope, target: ThreadId) {
  return (
    scope.thread?.threadId === target ||
    (!isPavraAgentThread(target) &&
      !isPavraWorkerThread(target) &&
      !isPavraAgentScope(scope) &&
      !isPavraWorkerScope(scope))
  );
}

export const pavraOrchestrationDenied = (toolName: string, scope: McpInvocationScope) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: isPavraWorkerScope(scope)
      ? `This Pavra worker cannot use \`${toolName}\`. Stay inside your assigned workspace and reply directly when finished.`
      : scope.thread && isPavraSideChat(scope.thread.threadId)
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
