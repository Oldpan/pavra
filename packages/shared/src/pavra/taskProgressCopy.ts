import type { PavraTaskStatus } from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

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

export function pavraTaskStatusLabel(status: PavraTaskStatus, resolve: M = mFallback) {
  return resolve(labels[status]);
}

export function pavraTaskCopy(resolve: M = mFallback) {
  return {
    tasks: resolve(msg("Machine tasks")),
    view: resolve(msg("View task")),
    cancel: resolve(msg("Request cancellation")),
    keepRunning: resolve(msg("Keep running")),
    confirmCancel: resolve(msg("Request cancellation?")),
    cancelWarning: resolve(
      msg("The machine may still be working. Cancelling won't undo actions already taken."),
    ),
    report: resolve(msg("Supervisor report")),
    request: resolve(msg("Task request")),
    unreachable: resolve(msg("Can't reach the machine. Showing the last known status.")),
    unknownMachine: resolve(msg("Unknown machine")),
    loadError: resolve(msg("Could not load task details.")),
    cancelError: resolve(msg("Could not request cancellation.")),
    progressError: resolve(msg("Could not load task progress.")),
    more: resolve(msg("Show more tasks")),
    less: resolve(msg("Show fewer tasks")),
    workers: resolve(msg("Project threads")),
    retry: resolve(msg("Try again")),
  };
}
