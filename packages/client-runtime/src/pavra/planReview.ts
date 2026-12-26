import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraGoalSchedule,
  PavraGoalWatch,
  PavraPlanReview,
  PavraWorkspace,
} from "@t3tools/contracts/pavraWorkspace";
import { validGoalTime, formatReminderTime } from "./goalTracking.ts";
import type { AssistantGoal, AssistantSpace } from "./workspace.ts";

type ProposalBlockReason = "stale" | "expired" | "archived" | null;
type ProposalDetailChange = "unchanged" | "added" | "updated" | "cleared";

interface PlanProposalEvaluation {
  readonly currentWatch: PavraGoalWatch | null;
  readonly currentGoal: AssistantGoal | null;
  readonly parentGoal: AssistantGoal | null;
  readonly space: AssistantSpace | null;
  readonly titleChanged: boolean;
  readonly detailChange: ProposalDetailChange;
  readonly blockReason: ProposalBlockReason;
  readonly canAccept: boolean;
  readonly canDismiss: true;
  readonly hasReminderRisk: boolean;
  readonly isLinkAction: boolean;
  readonly showSharedScope: boolean;
}

function isProposalDependencyStale(
  proposal: PavraPlanReview,
  workspace: PavraWorkspace,
  threadId: ThreadId,
  currentGoal: AssistantGoal | null,
  parentGoal: AssistantGoal | null,
  space: AssistantSpace | null,
): boolean {
  if (proposal.stale || workspace.activity?.threadId !== threadId) return true;
  if (proposal.spaceId && !space) return true;
  if (proposal.action === "track" || proposal.action === "createTracked") {
    if (workspace.tracking?.threadId !== threadId || proposal.schedule.repeat === "once")
      return true;
    if (proposal.action === "track") return !currentGoal || currentGoal.completed;
  }
  if (proposal.action === "create" || proposal.action === "createTracked") {
    if (currentGoal !== null) return true;
    if (proposal.parentId !== undefined) {
      if (
        !workspace.goalTracking ||
        !parentGoal ||
        parentGoal.completed ||
        parentGoal.parentId !== undefined
      )
        return true;
      if (proposal.spaceId !== undefined && parentGoal.spaceId !== proposal.spaceId) return true;
    }
    if (proposal.schedule !== undefined && !workspace.goalTracking) return true;
    return false;
  }

  if (currentGoal === null) return true;
  const links = workspace.activity.links;

  switch (proposal.action) {
    case "update":
      return false;
    case "complete":
      return (
        currentGoal.completed ||
        currentGoal.followUpElsewhere === true ||
        workspace.goals.some((row) => row.parentId === currentGoal.id && !row.completed)
      );
    case "reopen":
      return !currentGoal.completed || parentGoal?.completed === true;
    case "linkTask":
      return (
        !proposal.taskId ||
        links.some((row) => row.goalId === proposal.goalId && row.taskId === proposal.taskId)
      );
    case "unlinkTask":
      return (
        !proposal.taskId ||
        !links.some((row) => row.goalId === proposal.goalId && row.taskId === proposal.taskId)
      );
    case "setReminder":
      return (
        !workspace.goalTracking ||
        !proposal.schedule ||
        currentGoal.completed ||
        currentGoal.followUpElsewhere === true
      );
    case "pause":
      return (
        !workspace.goalTracking ||
        currentGoal.followUp?.threadId !== threadId ||
        (currentGoal.followUp.state !== "scheduled" && currentGoal.followUp.state !== "due")
      );
    case "resume":
      return (
        !workspace.goalTracking ||
        currentGoal.followUp?.threadId !== threadId ||
        currentGoal.followUp.state !== "paused"
      );
    case "snooze":
    case "acknowledge":
      return (
        !workspace.goalTracking ||
        currentGoal.followUp?.threadId !== threadId ||
        currentGoal.followUp.state !== "due"
      );
    case "cancel":
      return !workspace.goalTracking || currentGoal.followUp?.threadId !== threadId;
  }
}

export function evaluatePlanProposal(
  proposal: PavraPlanReview,
  workspace: PavraWorkspace,
  threadId: ThreadId,
  archived: boolean,
  nowMs: number,
  tasksSupported = true,
): PlanProposalEvaluation {
  const currentGoal = workspace.goals.find((row) => row.id === proposal.goalId) ?? null;
  const parentId = proposal.parentId ?? currentGoal?.parentId;
  const parentGoal = parentId ? (workspace.goals.find((row) => row.id === parentId) ?? null) : null;
  const spaceId = proposal.spaceId ?? currentGoal?.spaceId ?? parentGoal?.spaceId ?? null;
  const space = spaceId ? (workspace.spaces.find((row) => row.id === spaceId) ?? null) : null;

  const titleChanged =
    proposal.action === "update" && currentGoal !== null && proposal.title !== currentGoal.title;

  let detailChange: ProposalDetailChange = "unchanged";
  if (proposal.action === "update" && currentGoal !== null && proposal.detail !== undefined) {
    if (proposal.detail === currentGoal.detail) detailChange = "unchanged";
    else if (proposal.detail === "") detailChange = "cleared";
    else if (currentGoal.detail === "") detailChange = "added";
    else detailChange = "updated";
  } else if (
    (proposal.action === "create" || proposal.action === "createTracked") &&
    proposal.detail
  ) {
    detailChange = "added";
  }

  let blockReason: ProposalBlockReason = null;
  if (
    (!tasksSupported && proposal.taskId !== undefined) ||
    isProposalDependencyStale(proposal, workspace, threadId, currentGoal, parentGoal, space)
  ) {
    blockReason = "stale";
  } else if (proposal.schedule !== undefined && !validGoalTime(proposal.schedule, nowMs)) {
    blockReason = "expired";
  } else if (archived) {
    blockReason = "archived";
  }

  return {
    currentWatch:
      proposal.action === "track" && workspace.tracking?.threadId === threadId
        ? (workspace.tracking.watches.find((row) => row.goalId === proposal.goalId) ?? null)
        : null,
    currentGoal,
    parentGoal,
    space,
    titleChanged,
    detailChange,
    blockReason,
    canAccept: blockReason === null,
    canDismiss: true,
    hasReminderRisk: proposal.action === "complete",
    isLinkAction:
      proposal.action === "linkTask" ||
      proposal.action === "unlinkTask" ||
      proposal.taskId !== undefined,
    showSharedScope:
      proposal.action !== "track" &&
      proposal.action !== "linkTask" &&
      proposal.action !== "unlinkTask",
  };
}

/** Compare the same instant, including any change of date or weekday on the device. */
export function scheduleInDeviceTime(
  schedule: PavraGoalSchedule,
  locale: string | undefined,
  deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  if (!deviceZone || schedule.timeZone === deviceZone) return null;
  const local = formatReminderTime(schedule.startAt, deviceZone, schedule.repeat, locale);
  const planned = formatReminderTime(schedule.startAt, schedule.timeZone, schedule.repeat, locale);
  return local === planned || local === schedule.startAt || planned === schedule.startAt
    ? null
    : local;
}

export function formatProposalSchedule(
  schedule: PavraGoalSchedule,
  repeatLabel: string,
  locale: string | undefined,
): {
  readonly formattedTime: string;
  readonly timeZone: string;
  readonly repeatLabel: string;
} {
  const formattedTime = formatReminderTime(
    schedule.startAt,
    schedule.timeZone,
    schedule.repeat,
    locale,
  );
  return { formattedTime, timeZone: schedule.timeZone, repeatLabel };
}
