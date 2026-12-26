import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_WORKSPACE_LIMITS,
  PavraWorkspace,
  type PavraGoalSchedule,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

type Goals = PavraWorkspace["goals"];
type Goal = Goals[number];
type Reminder = NonNullable<Goal["followUp"]>;
type Change = Extract<
  PavraWorkspaceChange,
  { action: "goal" | "planGoal" | "removeGoal" | "goalReminder" | "reorderGoal" }
>;
type Result =
  | { readonly ok: true; readonly goals: Goals }
  | { readonly ok: false; readonly message: string };

const sameGoal = Schema.toEquivalence(PavraWorkspace.fields.goals.value);

export function validInstant(value: string) {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value;
}

export function validSchedule(schedule: PavraGoalSchedule) {
  return (
    validInstant(schedule.startAt) &&
    /^[A-Za-z][\w+./-]*$/.test(schedule.timeZone) &&
    Option.isSome(DateTime.zoneMakeNamed(schedule.timeZone))
  );
}

export function validGoalTree(goals: Goals) {
  const byId = new Map(goals.map((goal) => [goal.id, goal]));
  return goals.every((goal) => {
    if (goal.followUpElsewhere) return false;
    if (goal.parentId) {
      const parent = byId.get(goal.parentId);
      if (
        !parent ||
        parent.parentId ||
        parent.spaceId !== goal.spaceId ||
        (parent.completed && !goal.completed)
      )
        return false;
    }
    const reminder = goal.followUp;
    if (!reminder) return true;
    return (
      !goal.completed &&
      validSchedule(reminder) &&
      validInstant(reminder.nextAt) &&
      (!reminder.acknowledgedAt || validInstant(reminder.acknowledgedAt)) &&
      (reminder.state !== "acknowledged" ||
        (reminder.repeat === "once" && !!reminder.acknowledgedAt))
    );
  });
}

export function nextRepeatAt(schedule: PavraGoalSchedule, now: string): string | null {
  if (schedule.repeat === "once") return null;
  const timeZone = schedule.timeZone;
  const anchor = DateTime.toParts(DateTime.makeZonedUnsafe(schedule.startAt, { timeZone }));
  const next = nextScheduledRunAt(
    {
      type: "fixed_time",
      timeOfDay: String(anchor.hour) + ":" + String(anchor.minute).padStart(2, "0"),
      ...(schedule.repeat === "weekly" && { weekdays: [anchor.weekDay] }),
    },
    DateTime.makeZonedUnsafe(now, { timeZone }),
  );
  return next ? DateTime.formatIso(next) : null;
}

// A snooze moves one occurrence, never the wall time of future repeats. Missed
// occurrences coalesce into a single pending follow-up until the user responds.
function nextRepeat(reminder: Reminder, now: string): Reminder | null {
  const nextAt = nextRepeatAt(reminder, now);
  return nextAt ? { ...reminder, state: "scheduled", nextAt } : null;
}

function respond(
  reminder: Reminder,
  response: Exclude<Extract<Change, { action: "goalReminder" }>["response"], "cancel">,
  now: string,
): Reminder | null {
  switch (response) {
    case "acknowledge":
      if (reminder.state !== "due") return null;
      return reminder.repeat === "once"
        ? { ...reminder, state: "acknowledged", acknowledgedAt: now }
        : nextRepeat({ ...reminder, acknowledgedAt: now }, now);
    case "snooze":
      return reminder.state === "due"
        ? {
            ...reminder,
            state: "scheduled",
            nextAt: DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(now), { hours: 1 })),
          }
        : null;
    case "pause":
      return reminder.state === "scheduled" || reminder.state === "due"
        ? { ...reminder, state: "paused" }
        : null;
    case "resume":
      if (reminder.state !== "paused") return null;
      if (reminder.nextAt > now) return { ...reminder, state: "scheduled" };
      return reminder.repeat === "once" ? { ...reminder, state: "due" } : nextRepeat(reminder, now);
  }
}

export function updateGoals(goals: Goals, change: Change, threadId: ThreadId, now: string): Result {
  const existing = goals.find((row) => row.id === change.id);
  if (change.action === "reorderGoal") {
    if (!existing) return { ok: false, message: "Choose an existing goal." };
    if (change.beforeId === change.id) return { ok: false, message: "Invalid goal position." };
    const targetParentId = change.parentId;
    let targetParent: Goal | undefined;
    if (targetParentId !== null) {
      if (targetParentId === change.id) {
        return { ok: false, message: "A goal cannot be nested inside itself." };
      }
      targetParent = goals.find((row) => row.id === targetParentId);
      if (
        !targetParent ||
        targetParent.parentId ||
        (targetParent.completed && !existing.completed)
      ) {
        return { ok: false, message: "Choose an active top-level parent goal." };
      }
      if (goals.some((row) => row.parentId === change.id)) {
        return { ok: false, message: "Cannot nest a goal that already has subgoals." };
      }
    }
    if (change.beforeId !== null) {
      const anchor = goals.find((row) => row.id === change.beforeId);
      if (
        !anchor ||
        (anchor.parentId ?? null) !== targetParentId ||
        (targetParentId === null && anchor.completed !== existing.completed)
      ) {
        return { ok: false, message: "Choose a sibling in the same goal group." };
      }
    }
    const nextSpaceId = targetParent ? targetParent.spaceId : existing.spaceId;
    const parentChanged = (existing.parentId ?? null) !== targetParentId;
    const spaceChanged = existing.spaceId !== nextSpaceId;
    if (!parentChanged && !spaceChanged) {
      const siblings = goals.filter(
        (row) =>
          (row.parentId ?? null) === targetParentId &&
          (targetParentId !== null || row.completed === existing.completed),
      );
      const currentIdx = siblings.findIndex((row) => row.id === existing.id);
      if (
        (change.beforeId === null && currentIdx === siblings.length - 1) ||
        (change.beforeId !== null && siblings[currentIdx + 1]?.id === change.beforeId)
      ) {
        return { ok: true, goals };
      }
    }
    const { parentId: _previousParent, ...base } = existing;
    const moved: Goal = {
      ...base,
      spaceId: nextSpaceId,
      ...(targetParentId !== null ? { parentId: targetParentId } : {}),
      updatedAt: parentChanged || spaceChanged ? now : existing.updatedAt,
    };
    const remaining = goals.filter((row) => row.id !== change.id);
    let insertAt: number;
    if (change.beforeId !== null) {
      insertAt = remaining.findIndex((row) => row.id === change.beforeId);
    } else if (targetParentId !== null) {
      let lastSibling = -1;
      for (let index = remaining.length - 1; index >= 0; index -= 1) {
        if (remaining[index]!.parentId === targetParentId) {
          lastSibling = index;
          break;
        }
      }
      if (lastSibling >= 0) {
        insertAt = lastSibling + 1;
      } else {
        const parentIndex = remaining.findIndex((row) => row.id === targetParentId);
        insertAt = parentIndex >= 0 ? parentIndex + 1 : remaining.length;
      }
    } else {
      insertAt = remaining.length;
    }
    const nextGoals = [...remaining.slice(0, insertAt), moved, ...remaining.slice(insertAt)];
    return { ok: true, goals: nextGoals };
  }
  if (change.action === "removeGoal") {
    if (!existing) return { ok: true, goals };
    // Keep child goals, their source links and their own reminders.
    return {
      ok: true,
      goals: goals
        .filter((row) => row.id !== change.id)
        .map((row) => {
          if (row.parentId !== change.id) return row;
          const { parentId: _parent, ...child } = row;
          return { ...child, updatedAt: now };
        }),
    };
  }
  if (change.action === "goalReminder") {
    if (!existing?.followUp || existing.followUp.threadId !== threadId)
      return { ok: false, message: "No reminder in this conversation." };
    const { followUp, ...base } = existing;
    const updated = change.response === "cancel" ? null : respond(followUp, change.response, now);
    if (!updated && change.response !== "cancel")
      return { ok: false, message: "The reminder has changed. Reload and try again." };
    return {
      ok: true,
      goals: goals.map((row) =>
        row.id !== existing.id
          ? row
          : { ...base, updatedAt: now, ...(updated && { followUp: updated }) },
      ),
    };
  }
  if (!existing && goals.length >= PAVRA_WORKSPACE_LIMITS.goals)
    return { ok: false, message: "Workspace goal limit reached." };
  const requestedParent = change.action === "planGoal" ? change.parentId : undefined;
  if (existing && requestedParent && existing.parentId !== requestedParent)
    return { ok: false, message: "Cannot move an existing goal into another goal." };
  const parentId = existing?.parentId ?? requestedParent;
  if (parentId) {
    const parent = goals.find((row) => row.id === parentId);
    if (
      !parent ||
      parent.parentId ||
      parent.spaceId !== change.spaceId ||
      (parent.completed && (!existing || !change.completed))
    )
      return { ok: false, message: "Choose an active parent goal in the same space." };
  }
  if (change.completed && goals.some((row) => row.parentId === change.id && !row.completed))
    return { ok: false, message: "Finish the subgoals first." };

  let followUp = change.completed ? undefined : existing?.followUp;
  if (change.action === "planGoal" && change.schedule) {
    const schedule = change.schedule;
    if (
      change.completed ||
      !validSchedule(schedule) ||
      schedule.startAt <= now ||
      (followUp && followUp.threadId !== threadId)
    )
      return { ok: false, message: "Choose a future reminder in the original conversation." };
    followUp = { ...schedule, threadId, nextAt: schedule.startAt, state: "scheduled" };
  }
  const { id, title, spaceId, completed, detail, source } = change;
  const next: Goal = {
    id,
    title,
    spaceId,
    completed,
    detail,
    source,
    updatedAt: now,
    ...(existing?.suggested && { suggested: true as const }),
    ...(parentId && { parentId }),
    ...(followUp && { followUp }),
  };
  if (!existing) return { ok: true, goals: [...goals, next] };
  if (sameGoal(existing, { ...next, updatedAt: existing.updatedAt })) return { ok: true, goals };
  return {
    ok: true,
    goals: goals.map((row) =>
      row.id === id
        ? next
        : row.parentId === id && row.spaceId !== spaceId
          ? { ...row, spaceId, updatedAt: now }
          : row,
    ),
  };
}

export function nextGoalReminder(goals: Goals) {
  let first = Infinity;
  for (const { followUp } of goals) {
    if (followUp?.state === "scheduled") first = Math.min(first, Date.parse(followUp.nextAt));
  }
  return first;
}

// Goal text belongs to the workspace. A retired conversation's reminder must
// neither follow that text to a replacement chat nor block an explicit new plan.
export function retainGoalReminders(
  goals: Goals,
  main: ThreadId,
  visible: ReadonlySet<ThreadId>,
): Goals {
  const retired = (goal: Goal) =>
    goal.followUp && goal.followUp.threadId !== main && !visible.has(goal.followUp.threadId);
  if (!goals.some(retired)) return goals;
  return goals.map((goal) => {
    if (!retired(goal)) return goal;
    const { followUp: _ended, ...rest } = goal;
    return rest;
  });
}

export function markGoalsDue(goals: Goals, now: string): Goals {
  if (nextGoalReminder(goals) > Date.parse(now)) return goals;
  return goals.map((goal) =>
    goal.followUp?.state === "scheduled" && goal.followUp.nextAt <= now
      ? { ...goal, updatedAt: now, followUp: { ...goal.followUp, state: "due" } }
      : goal,
  );
}

export function projectGoals(goals: Goals, threadId: ThreadId): Goals {
  return goals.map((goal) => {
    if (!goal.followUp || goal.followUp.threadId === threadId) return goal;
    const { followUp: _private, ...publicGoal } = goal;
    return { ...publicGoal, followUpElsewhere: true };
  });
}
