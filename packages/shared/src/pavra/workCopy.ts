import type { PavraWorkerAutonomy } from "@t3tools/contracts/pavraAssistant";
import type { PavraRoutineReportMode } from "@t3tools/contracts/pavraRoutines";
import { mSource, msg, type M } from "gt-i18n";

export const PAVRA_ROUTINE_REPORT_MODES = [
  "notify_changes",
  "always",
  "failures_only",
  "silent",
] as const satisfies readonly PavraRoutineReportMode[];

export function pavraWorkCopy(resolve: M = mSource) {
  return {
    work: resolve(msg("Machine work")),
    newWork: resolve(msg("New machine task")),
    once: resolve(msg("Run once now")),
    daily: resolve(msg("Daily")),
    weekly: resolve(msg("Weekly")),
    routines: resolve(msg("Recurring work")),
    proposals: resolve(msg("Schedules to review")),
    review: resolve(msg("Review task")),
    reviewSchedule: resolve(msg("Review schedule")),
    machine: resolve(msg("Run on")),
    select: resolve(msg("Choose a machine")),
    task: resolve(msg("Task instructions")),
    repeat: resolve(msg("Repeat")),
    starts: resolve(msg("First run")),
    next: resolve(msg("Next run")),
    tz: resolve(msg("Time zone")),
    deviceTime: resolve(msg("Your local time")),
    recurringRisk: resolve(
      msg(
        "No end date. Each run can use the selected machine’s agent quota. Approvals stay there.",
      ),
    ),
    risk: resolve(
      msg(
        "This uses the selected machine’s agent quota on each run. Approvals stay on that machine.",
      ),
    ),
    scope: resolve(msg("Only these instructions go to the machine. Reports return to this chat.")),
    silent: resolve(
      msg("Successes are logged quietly. Problems appear here. Pause or stop at any time."),
    ),
    pauseAnyTime: resolve(msg("Pause or stop at any time.")),
    confirm: resolve(msg("Authorize recurring work")),
    dispatch: resolve(msg("Send task now")),
    dismiss: resolve(msg("Dismiss suggestion")),
    edit: resolve(msg("Edit task")),
    resume: resolve(msg("Resume work")),
    pause: resolve(msg("Pause work")),
    stop: resolve(msg("Stop recurring work")),
    stopHint: resolve(msg("Stop future runs? Work already sent will continue.")),
    history: resolve(msg("Run history")),
    submitted: resolve(msg("Sent to machine")),
    skipped: resolve(msg("Skipped")),
    failed: resolve(msg("Could not dispatch")),
    empty: resolve(msg("No recurring work in this chat.")),
    noRuns: resolve(msg("No runs yet.")),
    error: resolve(msg("Could not update machine work. Review the latest state and try again.")),
    invalid: resolve(msg("Choose a machine, enter instructions and check the start time.")),
    conflict: resolve(msg("This schedule changed. Reload before confirming.")),
    reload: resolve(msg("Reload")),
    back: resolve(msg("Back")),
    cancel: resolve(msg("Cancel")),
    retry: resolve(msg("Retry")),
    reviewHint: resolve(msg("Review what will be sent before you authorize this schedule.")),
    archived: resolve(msg("Restore this chat before sending work.")),
    paused: resolve(msg("Paused")),
    cost: resolve(msg("Uses agent quota")),
    waiting: resolve(msg("Waiting for your authorization")),
    files: resolve(msg("Delivered files")),
    hidePreviewLabel: resolve(msg("Hide preview")),
    checkingPairingLabel: resolve(msg("Checking access…")),
    deniedPermissionLabel: resolve(
      msg("You don’t have permission to retrieve or copy these files."),
    ),
    deniedCapabilityLabel: resolve(msg("Update the paired machine to access these files.")),
    deniedMismatchLabel: resolve(msg("The execution machine couldn’t be verified.")),
    directHintLabel: resolve(
      msg("Direct from the member. The assistant keeps no copy by default."),
    ),
    offlineHintLabel: resolve(
      msg(
        "No direct connection. The assistant can relay the selected file without keeping a copy.",
      ),
    ),
    unpairedHintLabel: resolve(
      msg(
        "This device isn’t paired with the member. The assistant can relay the selected file without keeping a copy.",
      ),
    ),
    retrieveViaAssistantLabel: resolve(msg("Retrieve via assistant")),
    keepHostCopyLabel: resolve(msg("Save a 24h host copy")),
    retrievingDirectLabel: resolve(msg("Retrieving directly…")),
    retrievingAssistantLabel: resolve(msg("Retrieving via assistant…")),
    savingHostCopyLabel: resolve(msg("Keeping a copy on the host…")),
    directFailedLabel: resolve(
      msg("The member didn’t return the file. Check access and retry the direct connection."),
    ),
    hostCopyRetainedLabel: resolve(msg("Private host copy available for up to 24 hours")),
    fetch: resolve(msg("Retrieve")),
    fetching: resolve(msg("Retrieving…")),
    unavailable: resolve(
      msg("This file couldn’t be verified or retrieved. Check the machine and try again."),
    ),
    fetchHint: resolve(
      msg("Only the files you select are transferred. Each file is checked before opening."),
    ),
    saveFile: resolve(msg("Save file")),
    openFile: resolve(msg("Open file")),
    again: resolve(msg("Run again")),
    revise: resolve(msg("Change instructions")),
    private: resolve(msg("Only in this chat")),
    quiet: resolve(msg("Recorded quietly")),
    working: resolve(msg("Working")),
    attention: resolve(msg("Needs review")),
    viewWork: resolve(msg("Manage machine work")),
    open: resolve(msg("Show task")),
    preview: resolve(msg("Preview file")),
    saved: resolve(msg("Retrieved")),
    ready: resolve(msg("Ready to save")),
    checksum: resolve(msg("SHA-256")),
    fileCount: resolve(msg("Files")),
    today: resolve(msg("Today")),
    repeated: resolve(msg("You’ve run this task several times. Make it recurring?")),
    startRoutine: resolve(msg("Set up recurring work")),
    reportModeLabel: resolve(msg("Updates in chat")),
    reportModeNotifyChanges: resolve(msg("When output changes")),
    reportModeNotifyChangesHint: resolve(
      msg("Reports failures, approvals, or completions whose summary changed since the last run."),
    ),
    reportModeAlways: resolve(msg("Every run")),
    reportModeAlwaysHint: resolve(
      msg("Posts a summary in chat after every completed, waiting, or failed run."),
    ),
    reportModeFailuresOnly: resolve(msg("Failures only")),
    reportModeFailuresOnlyHint: resolve(
      msg("Stays quiet on success and only notifies chat when a run fails or needs input."),
    ),
    reportModeSilent: resolve(msg("Silent")),
    reportModeSilentHint: resolve(
      msg("Logs runs in history only without posting updates to chat."),
    ),
    linkedGoalLabel: resolve(msg("Linked goal")),
    linkedGoalNone: resolve(msg("No linked goal")),
    autonomyLabel: resolve(msg("Autonomy")),
    autonomyAutoAcceptEdits: resolve(msg("Auto-accept edits")),
    autonomyAuto: resolve(msg("Auto")),
    autonomyFullAccess: resolve(msg("Full access")),
    linkedRoutinesTitle: resolve(msg("Recurring tasks")),
    addRecurringTask: resolve(msg("Add recurring task")),
    noLinkedRoutines: resolve(msg("No recurring tasks linked to this goal yet.")),
  };
}

export type PavraWorkCopy = ReturnType<typeof pavraWorkCopy>;

export function routineReportModeLabel(
  mode: PavraRoutineReportMode | undefined,
  copy: PavraWorkCopy,
): string {
  switch (mode ?? "notify_changes") {
    case "always":
      return copy.reportModeAlways;
    case "failures_only":
      return copy.reportModeFailuresOnly;
    case "silent":
      return copy.reportModeSilent;
    case "notify_changes":
      return copy.reportModeNotifyChanges;
  }
}

export function routineReportModeHint(
  mode: PavraRoutineReportMode | undefined,
  copy: PavraWorkCopy,
): string {
  switch (mode ?? "notify_changes") {
    case "always":
      return copy.reportModeAlwaysHint;
    case "failures_only":
      return copy.reportModeFailuresOnlyHint;
    case "silent":
      return copy.reportModeSilentHint;
    case "notify_changes":
      return copy.reportModeNotifyChangesHint;
  }
}

export function routineAutonomyLabel(
  autonomy: PavraWorkerAutonomy | undefined,
  copy: PavraWorkCopy,
): string | null {
  switch (autonomy) {
    case "auto-accept-edits":
      return copy.autonomyAutoAcceptEdits;
    case "auto":
      return copy.autonomyAuto;
    case "full-access":
      return copy.autonomyFullAccess;
    default:
      return null;
  }
}
