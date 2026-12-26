import type { PavraGoalSchedule, PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import type { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { nextLocalHour } from "../scheduledTaskTimeZone.ts";
import type { AssistantGoal, AssistantSession } from "./workspace.ts";

type Copy = ReturnType<typeof pavraWorkspaceCopy>;

export function sameReminder(a: AssistantGoal, b: AssistantGoal) {
  const left = a.followUp;
  const right = b.followUp;
  return (
    a.followUpElsewhere === b.followUpElsewhere &&
    left?.threadId === right?.threadId &&
    left?.state === right?.state &&
    left?.timeZone === right?.timeZone &&
    left?.startAt === right?.startAt &&
    left?.nextAt === right?.nextAt &&
    left?.acknowledgedAt === right?.acknowledgedAt &&
    left?.repeat === right?.repeat
  );
}

export function goalGroups(workspace: PavraWorkspace, completed: boolean) {
  const children = new Map<string, AssistantGoal[]>();
  for (const goal of workspace.goals) {
    if (!goal.parentId) continue;
    const group = children.get(goal.parentId) ?? [];
    group.push(goal);
    children.set(goal.parentId, group);
  }
  return workspace.goals
    .filter((goal) => !goal.parentId && goal.completed === completed)
    .map((goal) => {
      const subgoals = children.get(goal.id) ?? [];
      const done = subgoals.filter((child) => child.completed).length;
      return { goal, subgoals, done, locked: done !== subgoals.length };
    });
}

type GoalAction =
  | "editGoal"
  | "newSubgoal"
  | "discuss"
  | "acknowledge"
  | "snooze"
  | "pause"
  | "resume"
  | "cancelReminder";

// The conversation's journal supplies the quiet hours for its in-chat notice.
export function canScheduleGoal(session: AssistantSession) {
  const { workspace, threadRef } = session;
  return (
    workspace.goalTracking === true &&
    session.journalSupported === true &&
    (threadRef.threadId === workspace.mainThreadId ||
      workspace.chats.some((chat) => chat.threadId === threadRef.threadId && !chat.archived))
  );
}

export function canReorderGoals(
  session: Pick<AssistantSession, "workspace" | "threadRef">,
): boolean {
  const { workspace, threadRef } = session;
  return (
    workspace.goalReorder === true &&
    !workspace.chats.some((chat) => chat.threadId === threadRef.threadId && chat.archived)
  );
}

export function canNestGoal(workspace: PavraWorkspace, goalId: string, parentId: string): boolean {
  if (goalId === parentId) return false;
  const goal = workspace.goals.find((row) => row.id === goalId);
  const parent = workspace.goals.find((row) => row.id === parentId);
  if (!goal || !parent || parent.parentId) return false;
  if (goal.parentId === parentId) return false;
  if (parent.completed && !goal.completed) return false;
  return !workspace.goals.some((row) => row.parentId === goalId);
}

export function canPromoteGoal(goal: AssistantGoal): boolean {
  return Boolean(goal.parentId);
}

/** Compute `beforeId` when moving an item inside a flat sibling list from `fromIndex` to `toIndex`. */
export function computeSiblingReorderTarget(
  orderedIds: readonly string[],
  fromIndex: number,
  toIndex: number,
): { readonly beforeId: string | null } | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= orderedIds.length ||
    toIndex >= orderedIds.length
  ) {
    return null;
  }
  const remaining = orderedIds.filter((_, index) => index !== fromIndex);
  return { beforeId: remaining[toIndex] ?? null };
}

export function goalActions(session: AssistantSession, goal: AssistantGoal): readonly GoalAction[] {
  const actions: GoalAction[] = ["editGoal"];
  if (session.workspace.goalTracking && !goal.completed && !goal.parentId)
    actions.push("newSubgoal");
  if (session.draft) actions.push("discuss");
  if (!session.workspace.goalTracking || goal.followUp?.threadId !== session.threadRef.threadId)
    return actions;
  const state = goal.followUp.state;
  if (state === "due") {
    actions.push("acknowledge");
    if (canScheduleGoal(session)) actions.push("snooze");
  }
  if (state === "scheduled" || state === "due") actions.push("pause");
  if (state === "paused" && canScheduleGoal(session)) actions.push("resume");
  actions.push("cancelReminder");
  return actions;
}

export function applyGoalAction(
  session: AssistantSession,
  goal: AssistantGoal,
  action: GoalAction,
  copy: Copy,
) {
  if (!goalActions(session, goal).includes(action)) return;
  switch (action) {
    case "editGoal":
      session.edit({ type: "goal", goal });
      return;
    case "newSubgoal":
      session.edit({ type: "goal", parent: goal });
      return;
    case "discuss":
      session.draft?.(
        copy.discussGoal +
          "\n\n> " +
          [goal.title, goal.detail].filter(Boolean).join("\n").replaceAll("\n", "\n> "),
      );
      return;
    default:
      return session.save({
        action: "goalReminder",
        id: goal.id,
        response: action === "cancelReminder" ? "cancel" : action,
      });
  }
}

export function defaultGoalSchedule(
  now: number,
  previous?: AssistantGoal["followUp"],
): PavraGoalSchedule {
  return {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    startAt:
      previous && Date.parse(previous.nextAt) > now
        ? previous.nextAt
        : nextLocalHour(now).toISOString(),
    repeat: previous?.repeat ?? "once",
  };
}

export function localGoalTime(startAt: string) {
  if (!startAt) return "";
  const value = Date.parse(startAt);
  if (!Number.isFinite(value)) return "";
  const date = DateTime.toDate(DateTime.makeUnsafe(value));
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    "T" +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}

// Reject normalized dates and nonexistent wall times (e.g. a spring DST gap).
export function parseLocalGoalTime(input: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(input)) return "";
  const value = Date.parse(input);
  if (!Number.isFinite(value)) return "";
  const iso = DateTime.formatIso(DateTime.makeUnsafe(value));
  return localGoalTime(iso) === input ? iso : "";
}

export function validGoalTime(schedule: PavraGoalSchedule | null, now: number) {
  return schedule === null || Date.parse(schedule.startAt) > now;
}

/** Always preview the host's schedule in its configured zone, including its local weekday. */
export function formatReminderTime(
  at: string,
  timeZone: string,
  repeat: PavraGoalSchedule["repeat"],
  locale: string | undefined,
): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      ...(repeat === "weekly" ? { weekday: "short" } : {}),
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(Date.parse(at));
  } catch {
    // A device can have an older time zone database than the host.
    return at;
  }
}

export function reminderLabel(goal: AssistantGoal, copy: Copy, locale: string | undefined) {
  if (goal.followUpElsewhere) return copy.otherReminder;
  const reminder = goal.followUp;
  if (!reminder) return null;
  const label = reminder.state === "scheduled" ? copy[reminder.repeat] : copy[reminder.state];
  const at = reminder.state === "acknowledged" ? reminder.acknowledgedAt : reminder.nextAt;
  if (!at) return label;
  const time = formatReminderTime(at, reminder.timeZone, reminder.repeat, locale);
  return label + " · " + time + " · " + reminder.timeZone;
}
