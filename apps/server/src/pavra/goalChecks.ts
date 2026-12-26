import { type IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PavraTaskId } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_TRACKING_LIMITS,
  PavraGoalCheck,
  type PavraGoalSchedule,
  type PavraGoalTracking,
  PavraGoalWatch,
  type PavraWorkspace,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import type { StoredWorkspace } from "./assistantWorkspace.ts";
import { nextGoalReminder, nextRepeatAt, validInstant, validSchedule } from "./goalTracking.ts";
import { type Outbox, taskKey, terminal } from "./taskLedger.ts";

const MAX_STORED_WATCHES = 1024;
const MAX_STORED_CHECKS = 2048;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_STALE_DAYS = 3;

const StoredWatch = Schema.Struct({
  ...PavraGoalWatch.fields,
  threadId: ThreadId,
  issueKey: Schema.optionalKey(PavraTaskId),
  acknowledgedKey: Schema.optionalKey(PavraTaskId),
});
type StoredWatch = typeof StoredWatch.Type;

const StoredCheck = Schema.Struct({
  ...PavraGoalCheck.fields,
  threadId: ThreadId,
});
type StoredCheck = typeof StoredCheck.Type;

export const StoredTracking = Schema.Struct({
  watches: Schema.Array(StoredWatch).check(Schema.isMaxLength(MAX_STORED_WATCHES)),
  checks: Schema.Array(StoredCheck).check(Schema.isMaxLength(MAX_STORED_CHECKS)),
});
type StoredTracking = typeof StoredTracking.Type;

type Goals = PavraWorkspace["goals"];
type TrackingOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly next: StoredWorkspace }
  | { readonly ok: false; readonly message: string };

interface CheckEvaluation {
  readonly check: StoredCheck;
  readonly issueKey: typeof PavraTaskId.Type | null;
}

function trackingOf(workspace: StoredWorkspace): StoredTracking {
  return workspace.tracking ?? { watches: [], checks: [] };
}

function validWatchSchedule(schedule: PavraGoalSchedule): boolean {
  return (schedule.repeat === "daily" || schedule.repeat === "weekly") && validSchedule(schedule);
}

export function validTracking(tracking: StoredTracking | undefined, goals: Goals): boolean {
  if (!tracking) return true;
  const goalById = new Map(goals.map((goal) => [goal.id, goal]));
  const seenWatches = new Set<string>();
  const watchCounts = new Map<ThreadId, number>();
  for (const watch of tracking.watches) {
    const goal = goalById.get(watch.goalId);
    if (
      !goal ||
      goal.completed ||
      !validWatchSchedule(watch.schedule) ||
      !validInstant(watch.nextAt) ||
      (watch.alertAt !== undefined &&
        (!validInstant(watch.alertAt) ||
          watch.issueKey === undefined ||
          watch.acknowledgedKey === watch.issueKey))
    ) {
      return false;
    }
    const key = `${watch.threadId}\0${watch.goalId}`;
    if (seenWatches.has(key)) return false;
    seenWatches.add(key);
    const nextCount = (watchCounts.get(watch.threadId) ?? 0) + 1;
    if (nextCount > PAVRA_TRACKING_LIMITS.watches) return false;
    watchCounts.set(watch.threadId, nextCount);
  }
  const checkCounts = new Map<ThreadId, number>();
  for (const check of tracking.checks) {
    if (
      !goalById.has(check.goalId) ||
      !validInstant(check.at) ||
      (check.scheduledFor !== null && !validInstant(check.scheduledFor)) ||
      check.openChildren > check.totalChildren
    ) {
      return false;
    }
    const nextCount = (checkCounts.get(check.threadId) ?? 0) + 1;
    if (nextCount > PAVRA_TRACKING_LIMITS.checks) return false;
    checkCounts.set(check.threadId, nextCount);
  }
  return true;
}

export function retainTracking(
  tracking: StoredTracking,
  main: ThreadId,
  visible: ReadonlySet<ThreadId>,
): StoredTracking {
  const active = (row: { readonly threadId: ThreadId }) =>
    row.threadId === main || visible.has(row.threadId);
  const watches = tracking.watches.filter(active);
  const checks = tracking.checks.filter(active);
  if (watches.length === tracking.watches.length && checks.length === tracking.checks.length) {
    return tracking;
  }
  return { watches, checks };
}

export function projectTracking(workspace: StoredWorkspace, threadId: ThreadId): PavraGoalTracking {
  const { watches, checks } = trackingOf(workspace);
  return {
    threadId,
    watches: watches
      .filter((row) => row.threadId === threadId)
      .slice(0, PAVRA_TRACKING_LIMITS.watches)
      .map(({ threadId: _owner, issueKey: _issue, acknowledgedKey: _ack, ...watch }) => watch),
    checks: checks
      .filter((row) => row.threadId === threadId)
      .slice(0, PAVRA_TRACKING_LIMITS.checks)
      .map(({ threadId: _owner, ...check }) => check),
  };
}

type GoalChange = Extract<
  PavraWorkspaceChange,
  { action: "goal" | "planGoal" | "goalReminder" | "removeGoal" }
>;

export function pruneTrackingForGoalChange(
  tracking: StoredTracking | undefined,
  change: GoalChange,
): StoredTracking | undefined {
  if (!tracking) return undefined;
  if (change.action === "removeGoal") {
    const watches = tracking.watches.filter((row) => row.goalId !== change.id);
    const checks = tracking.checks.filter((row) => row.goalId !== change.id);
    if (watches.length === tracking.watches.length && checks.length === tracking.checks.length) {
      return tracking;
    }
    return { watches, checks };
  }
  if ((change.action === "goal" || change.action === "planGoal") && change.completed) {
    const watches = tracking.watches.filter((row) => row.goalId !== change.id);
    return watches.length === tracking.watches.length ? tracking : { ...tracking, watches };
  }
  return tracking;
}

// Reopening an archived chat skips missed slots instead of firing a catch-up storm.
export function advanceChatWatchesAfterUnarchive(
  tracking: StoredTracking | undefined,
  threadId: ThreadId,
  now: IsoDateTime,
): StoredTracking | undefined {
  if (!tracking) return tracking;
  let changed = false;
  const watches = tracking.watches.map((watch) => {
    if (watch.threadId !== threadId || watch.paused || watch.nextAt > now) return watch;
    const nextAt = nextRepeatAt(watch.schedule, now);
    if (!nextAt || nextAt === watch.nextAt) return watch;
    changed = true;
    return { ...watch, nextAt };
  });
  return changed ? { ...tracking, watches } : tracking;
}

function prependCheck(checks: readonly StoredCheck[], check: StoredCheck): readonly StoredCheck[] {
  let keptForThread = 0;
  const trimmed: StoredCheck[] = [check];
  for (const row of checks) {
    if (trimmed.length >= MAX_STORED_CHECKS) break;
    if (row.threadId === check.threadId) {
      if (keptForThread >= PAVRA_TRACKING_LIMITS.checks - 1) continue;
      keptForThread += 1;
    }
    trimmed.push(row);
  }
  return trimmed;
}

function evaluateGoalCheck(params: {
  readonly workspace: StoredWorkspace;
  readonly threadId: ThreadId;
  readonly goalId: string;
  readonly staleDays: 1 | 3 | 7;
  readonly outbox: readonly Outbox[];
  readonly at: IsoDateTime;
  readonly scheduledFor: IsoDateTime | null;
}): CheckEvaluation | null {
  const { workspace, threadId, goalId, staleDays, outbox, at, scheduledFor } = params;
  const goal = workspace.goals.find((row) => row.id === goalId);
  if (!goal || goal.completed) return null;

  const children = workspace.goals.filter((row) => row.parentId === goalId);
  const totalChildren = children.length;
  const openChildren = children.filter((row) => !row.completed).length;

  const scopeGoals = [goal, ...children];
  const scopeGoalIds = new Set(scopeGoals.map((row) => row.id));
  const linkedTaskIds = new Set<string>();
  for (const link of workspace.planning?.links ?? []) {
    if (link.threadId === threadId && scopeGoalIds.has(link.goalId)) {
      linkedTaskIds.add(link.taskId);
    }
  }

  const nowMs = Date.parse(at);
  const staleMs = staleDays * DAY_MS;

  let waiting = 0;
  let failed = 0;
  let stalled = 0;
  const waitingEvidence: string[] = [];
  const failedEvidence: string[] = [];
  const stalledEvidence: string[] = [];

  if (linkedTaskIds.size > 0) {
    const seenTasks = new Set<string>();
    for (const task of outbox) {
      if (task.assistant !== threadId || !linkedTaskIds.has(task.id) || seenTasks.has(task.id)) {
        continue;
      }
      seenTasks.add(task.id);
      const lastAt = task.updatedAt ?? task.history?.at(-1)?.at;
      if (task.status === "waiting") {
        waiting += 1;
        waitingEvidence.push(`${task.id}:${lastAt ?? ""}`);
      } else if (task.status === "failed") {
        failed += 1;
        failedEvidence.push(`${task.id}:${lastAt ?? ""}`);
      }
      if (!terminal(task.status) && lastAt !== undefined) {
        const lastMs = Date.parse(lastAt);
        if (Number.isFinite(lastMs) && nowMs - lastMs >= staleMs) {
          stalled += 1;
          stalledEvidence.push(`${task.id}:${task.status}:${lastAt}`);
        }
      }
    }
  }

  const dueReminders = scopeGoals.filter(
    (item) => item.followUp?.threadId === threadId && item.followUp.state === "due",
  );
  const reminderDue = dueReminders.length > 0;

  const progress: PavraGoalCheck["progress"] =
    stalled > 0 || reminderDue ? "behind" : waiting > 0 || failed > 0 ? "atRisk" : "onTrack";

  const issueKey =
    progress === "onTrack"
      ? null
      : taskKey(
          "goal-watch-issue",
          JSON.stringify({
            progress,
            waiting: waitingEvidence.toSorted(),
            failed: failedEvidence.toSorted(),
            stalled: stalledEvidence.toSorted(),
            reminders: dueReminders.map((item) => `${item.id}:${item.followUp!.nextAt}`).toSorted(),
          }),
        );

  return {
    check: {
      threadId,
      goalId,
      at,
      scheduledFor,
      progress,
      waiting,
      failed,
      stalled,
      openChildren,
      totalChildren,
      reminderDue,
    },
    issueKey,
  };
}

function applyCheckToWatch(
  watch: StoredWatch,
  evaluation: CheckEvaluation,
  nextAt: IsoDateTime | null,
): StoredWatch {
  const { check, issueKey } = evaluation;
  const base = {
    threadId: watch.threadId,
    goalId: watch.goalId,
    schedule: watch.schedule,
    nextAt: nextAt ?? watch.nextAt,
    paused: watch.paused,
    staleDays: watch.staleDays,
  };
  if (issueKey === null) {
    return base;
  }
  if (issueKey === watch.acknowledgedKey) {
    return {
      ...base,
      issueKey,
      acknowledgedKey: issueKey,
    };
  }
  if (watch.paused) {
    return {
      ...base,
      issueKey,
      ...(watch.alertAt !== undefined && watch.issueKey === issueKey
        ? { alertAt: watch.alertAt }
        : {}),
    };
  }
  return {
    ...base,
    issueKey,
    alertAt: watch.alertAt !== undefined && watch.issueKey === issueKey ? watch.alertAt : check.at,
  };
}

export function setGoalWatch(
  current: StoredWorkspace,
  threadId: ThreadId,
  change: Extract<PavraWorkspaceChange, { action: "setGoalWatch" }>,
  now: IsoDateTime,
): TrackingOutcome {
  const goal = current.goals.find((row) => row.id === change.goalId);
  if (!goal) return { ok: false, message: "Choose an existing goal." };
  if (goal.completed) return { ok: false, message: "Reopen this goal before tracking it." };
  if (!validWatchSchedule(change.schedule) || change.schedule.startAt <= now) {
    return { ok: false, message: "Choose a future daily or weekly schedule and valid time zone." };
  }
  const tracking = trackingOf(current);
  const existing = tracking.watches.find(
    (row) => row.threadId === threadId && row.goalId === change.goalId,
  );
  if (
    existing &&
    !existing.paused &&
    existing.staleDays === change.staleDays &&
    existing.nextAt === change.schedule.startAt &&
    existing.schedule.startAt === change.schedule.startAt &&
    existing.schedule.timeZone === change.schedule.timeZone &&
    existing.schedule.repeat === change.schedule.repeat
  ) {
    return { ok: true, changed: false, next: current };
  }
  const other = tracking.watches.filter(
    (row) => row.threadId !== threadId || row.goalId !== change.goalId,
  );
  if (
    !existing &&
    (other.length >= MAX_STORED_WATCHES ||
      other.filter((row) => row.threadId === threadId).length >= PAVRA_TRACKING_LIMITS.watches)
  ) {
    return { ok: false, message: "Goal tracking limit reached for this conversation." };
  }
  const watch: StoredWatch = {
    threadId,
    goalId: change.goalId,
    schedule: change.schedule,
    nextAt: change.schedule.startAt,
    paused: false,
    staleDays: change.staleDays,
    ...(existing?.alertAt !== undefined ? { alertAt: existing.alertAt } : {}),
    ...(existing?.issueKey !== undefined ? { issueKey: existing.issueKey } : {}),
    ...(existing?.acknowledgedKey !== undefined
      ? { acknowledgedKey: existing.acknowledgedKey }
      : {}),
  };
  return {
    ok: true,
    changed: true,
    next: {
      ...current,
      revision: current.revision + 1,
      tracking: {
        ...tracking,
        watches: [watch, ...other],
      },
    },
  };
}

export function controlGoalWatch(
  current: StoredWorkspace,
  threadId: ThreadId,
  change: Extract<PavraWorkspaceChange, { action: "controlGoalWatch" }>,
  now: IsoDateTime,
  outbox?: readonly Outbox[],
): TrackingOutcome {
  const tracking = trackingOf(current);
  const existing = tracking.watches.find(
    (row) => row.threadId === threadId && row.goalId === change.goalId,
  );
  if (change.response === "check") {
    const staleDays = existing?.staleDays ?? DEFAULT_STALE_DAYS;
    const evaluation = evaluateGoalCheck({
      workspace: current,
      threadId,
      goalId: change.goalId,
      staleDays,
      outbox: outbox ?? [],
      at: now,
      scheduledFor: null,
    });
    if (!evaluation) {
      return { ok: false, message: "Choose an active goal to check." };
    }
    const watches = existing
      ? tracking.watches.map((row) =>
          row.threadId === threadId && row.goalId === change.goalId
            ? applyCheckToWatch(row, evaluation, null)
            : row,
        )
      : tracking.watches;
    return {
      ok: true,
      changed: true,
      next: {
        ...current,
        revision: current.revision + 1,
        tracking: {
          watches,
          checks: prependCheck(tracking.checks, evaluation.check),
        },
      },
    };
  }

  if (!existing) {
    return { ok: false, message: "No goal watch in this conversation." };
  }

  if (change.response === "stop") {
    return {
      ok: true,
      changed: true,
      next: {
        ...current,
        revision: current.revision + 1,
        tracking: {
          ...tracking,
          watches: tracking.watches.filter(
            (row) => row.threadId !== threadId || row.goalId !== change.goalId,
          ),
        },
      },
    };
  }

  let updated: StoredWatch | null = null;
  switch (change.response) {
    case "pause":
      if (!existing.paused) updated = { ...existing, paused: true };
      break;
    case "resume":
      if (existing.paused) {
        const nextAt =
          existing.nextAt > now ? existing.nextAt : nextRepeatAt(existing.schedule, now);
        if (nextAt) updated = { ...existing, paused: false, nextAt };
      }
      break;
    case "acknowledge":
      if (existing.alertAt !== undefined) {
        const { alertAt: _cleared, ...rest } = existing;
        updated = {
          ...rest,
          ...(existing.issueKey !== undefined ? { acknowledgedKey: existing.issueKey } : {}),
        };
      }
      break;
  }

  if (!updated) {
    return { ok: false, message: "The goal watch has changed. Reload and try again." };
  }

  return {
    ok: true,
    changed: true,
    next: {
      ...current,
      revision: current.revision + 1,
      tracking: {
        ...tracking,
        watches: tracking.watches.map((row) =>
          row.threadId === threadId && row.goalId === change.goalId ? updated : row,
        ),
      },
    },
  };
}

function nextWatchDue(
  tracking: StoredTracking | undefined,
  archivedThreads?: ReadonlySet<ThreadId>,
): number {
  if (!tracking?.watches.length) return Infinity;
  let first = Infinity;
  for (const watch of tracking.watches) {
    if (watch.paused || archivedThreads?.has(watch.threadId)) continue;
    first = Math.min(first, Date.parse(watch.nextAt));
  }
  return first;
}

export function nextDueGoalWork(
  workspace: StoredWorkspace,
  archivedThreads?: ReadonlySet<ThreadId>,
): number {
  const archived =
    archivedThreads ??
    new Set(workspace.chats.filter((chat) => chat.archived).map((chat) => chat.threadId));
  return Math.min(nextGoalReminder(workspace.goals), nextWatchDue(workspace.tracking, archived));
}

export function hasDueWatch(
  tracking: StoredTracking | undefined,
  now: IsoDateTime,
  archivedThreads: ReadonlySet<ThreadId>,
): boolean {
  return nextWatchDue(tracking, archivedThreads) <= Date.parse(now);
}

// Offline periods collapse into a single check per due watch and advance strictly
// past `now`, so restarts never emit a catch-up storm.
export function runDueWatches(
  workspace: StoredWorkspace,
  now: IsoDateTime,
  archivedThreads: ReadonlySet<ThreadId>,
  outbox: readonly Outbox[],
): StoredWorkspace {
  const tracking = workspace.tracking;
  if (!tracking || !hasDueWatch(tracking, now, archivedThreads)) return workspace;

  let changed = false;
  let checks = tracking.checks;
  const watches: StoredWatch[] = [];

  for (const watch of tracking.watches) {
    if (watch.paused || archivedThreads.has(watch.threadId) || watch.nextAt > now) {
      watches.push(watch);
      continue;
    }
    const evaluation = evaluateGoalCheck({
      workspace,
      threadId: watch.threadId,
      goalId: watch.goalId,
      staleDays: watch.staleDays,
      outbox,
      at: now,
      scheduledFor: watch.nextAt,
    });
    if (!evaluation) {
      changed = true;
      continue;
    }
    const nextAt = nextRepeatAt(watch.schedule, now);
    if (!nextAt) {
      watches.push(watch);
      continue;
    }
    changed = true;
    checks = prependCheck(checks, evaluation.check);
    watches.push(applyCheckToWatch(watch, evaluation, nextAt));
  }

  if (!changed) return workspace;
  return {
    ...workspace,
    tracking: { watches, checks },
  };
}
