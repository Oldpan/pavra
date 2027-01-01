import type { PavraTaskStatus } from "@t3tools/contracts/pavraAssistant";
import { mSource, msg, type M } from "gt-i18n";

const labels = {
  pending: msg("Awaiting delivery"),
  received: msg("Received"),
  working: msg("In progress"),
  waiting: msg("Waiting"),
  cancelling: msg("Cancellation requested"),
  cancelled: msg("Cancelled"),
  completed: msg("Report received"),
  failed: msg("Failed"),
} satisfies Record<PavraTaskStatus, string>;

export function pavraTaskStatusLabel(status: PavraTaskStatus, resolve: M = mSource) {
  return resolve(labels[status]);
}

export function pavraTaskCopy(resolve: M = mSource) {
  return {
    tasks: resolve(msg("Machine tasks")),
    view: resolve(msg("View task")),
    cancel: resolve(msg("Request cancellation")),
    keepRunning: resolve(msg("Keep running")),
    confirmCancel: resolve(msg("Request cancellation?")),
    cancelWarning: resolve(
      msg("The machine may still be working. Cancelling won't undo actions already taken."),
    ),
    report: resolve(msg("Task report")),
    request: resolve(msg("Task request")),
    unreachable: resolve(msg("Can't reach the machine. Showing the last known status.")),
    unknownMachine: resolve(msg("Unknown machine")),
    loadError: resolve(msg("Could not load task details.")),
    cancelError: resolve(msg("Could not request cancellation.")),
    progressError: resolve(msg("Could not load task progress.")),
    more: resolve(msg("Show more tasks")),
    less: resolve(msg("Show fewer tasks")),
    workers: resolve(msg("Project threads")),
    assistantTasks: resolve(msg("Assistant tasks")),
    waitingApproval: resolve(msg("Waiting for approval")),
    waitingInput: resolve(msg("Waiting for input")),
    sandbox: resolve(msg("Sandbox")),
    openWorker: resolve(msg("Open worker")),
    fromSideChat: resolve(msg("Side chat")),
    openSideChat: resolve(msg("Open side chat")),
    manageInSideChat: resolve(
      msg("Started in a side chat. Open it for full history and goal links."),
    ),
    retry: resolve(msg("Try again")),
    approveOnce: resolve(msg("Approve once")),
    allowForTask: resolve(msg("Allow for this task")),
    deny: resolve(msg("Deny")),
    submitAnswer: resolve(msg("Send answer")),
    answerPlaceholder: resolve(msg("Type your answer…")),
    answerInWorkerThread: resolve(msg("Open the worker thread to answer this request.")),
    approvalFailed: resolve(msg("Could not send your decision.")),
    inputFailed: resolve(msg("Could not send your answer.")),
    approvalNeeded: resolve(msg("Approval needed")),
    inputNeeded: resolve(msg("Input needed")),
    commandLabel: resolve(msg("Command")),
    filesLabel: resolve(msg("Files")),
    sendingDecision: resolve(msg("Sending…")),
  };
}
