import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ACTIVITY_LIMITS,
  PavraPlanReview,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import { checkPlanInput, type PavraPlanInput } from "./PavraPlanning.ts";
import { applyWorkspaceChange, type StoredWorkspace } from "./assistantWorkspace.ts";
import { activityOf, changeTaskLink, planDependencies, type Pending } from "./goalActivity.ts";
import { setGoalWatch } from "./goalChecks.ts";
import { taskKey } from "./taskLedger.ts";

type Outcome =
  | { readonly ok: true; readonly next: StoredWorkspace }
  | { readonly ok: false; readonly message: string };
const validProposal = Schema.is(PavraPlanReview);

export function listPlans(
  current: StoredWorkspace,
  threadId: ThreadId,
  input: PavraPlanInput,
  now: string,
) {
  const query = input.query?.trim().toLowerCase();
  const offset = Math.max(0, input.offset ?? 0);
  const rows = current.goals.filter(
    (goal) =>
      (!query || goal.title.toLowerCase().includes(query)) &&
      (input.action !== "listReminders" ||
        (goal.followUp?.threadId === threadId && goal.followUp.state !== "acknowledged")),
  );
  const links = current.planning?.links.filter((link) => link.threadId === threadId);
  return JSON.stringify({
    now,
    total: rows.length,
    ...(offset + 20 < rows.length && { nextOffset: offset + 20 }),
    goals: rows.slice(offset, offset + 20).map((goal) => {
      const watch = current.tracking?.watches.find(
        (row) => row.threadId === threadId && row.goalId === goal.id,
      );
      const latest = current.tracking?.checks.find(
        (row) => row.threadId === threadId && row.goalId === goal.id,
      );
      const followUp = goal.followUp?.threadId === threadId ? goal.followUp : null;
      const taskIds = links?.filter((link) => link.goalId === goal.id).map((link) => link.taskId);
      return {
        id: goal.id,
        title: goal.title,
        parentId: goal.parentId,
        completed: goal.completed,
        spaceId: goal.spaceId,
        ...(watch && {
          progressChecks: {
            nextAt: watch.nextAt,
            repeat: watch.schedule.repeat,
            timeZone: watch.schedule.timeZone,
            paused: watch.paused,
            staleDays: watch.staleDays,
            latest: latest?.progress,
            checkedAt: latest?.at,
          },
        }),
        ...(taskIds?.length && { taskIds }),
        ...(followUp && {
          reminder: {
            nextAt: followUp.nextAt,
            repeat: followUp.repeat,
            timeZone: followUp.timeZone,
            state: followUp.state,
          },
        }),
      };
    }),
  });
}

function applyProposal(
  current: StoredWorkspace,
  threadId: ThreadId,
  plan: PavraPlanReview,
  now: string,
): Outcome {
  const { action, goalId: id, taskId, taskTitle } = plan;
  const goal = current.goals.find((row) => row.id === id);
  if (plan.action === "track" || plan.action === "createTracked") {
    let base = current;
    if (plan.action === "createTracked") {
      const { staleDays: _days, schedule: _schedule, ...create } = plan;
      const result = applyProposal(current, threadId, { ...create, action: "create" }, now);
      if (!result.ok) return result;
      // Goal, optional task link, schedule and receipt are one workspace revision.
      base = { ...result.next, revision: current.revision };
    }
    const result = setGoalWatch(
      base,
      threadId,
      { action: "setGoalWatch", goalId: id, schedule: plan.schedule, staleDays: plan.staleDays },
      now,
    );
    if (result.ok && !result.changed)
      return { ok: false, message: "This check schedule is already in use." };
    return result;
  }
  if ((action === "create") === !!goal)
    return { ok: false, message: "The goal changed. Request a new suggestion." };
  if (action === "complete" && goal?.followUp && goal.followUp.threadId !== threadId) {
    return { ok: false, message: "Complete this goal in its reminder conversation." };
  }
  if (action === "linkTask" || action === "unlinkTask") {
    if (!taskId || !taskTitle) return { ok: false, message: "Choose a task in this chat." };
    return changeTaskLink(
      { ...current, revision: current.revision + 1 },
      threadId,
      { goalId: id, taskId, title: taskTitle },
      action === "linkTask",
      now,
    );
  }
  const change: Extract<PavraWorkspaceChange, { action: "planGoal" | "goalReminder" }> =
    action === "pause" ||
    action === "resume" ||
    action === "snooze" ||
    action === "acknowledge" ||
    action === "cancel"
      ? { action: "goalReminder", id, response: action }
      : {
          action: "planGoal",
          id,
          title: plan.title,
          detail: plan.detail ?? goal?.detail ?? "",
          completed: action === "complete" || (action !== "reopen" && !!goal?.completed),
          spaceId: goal?.spaceId ?? plan.spaceId ?? null,
          source: goal?.source ?? null,
          ...(plan.parentId && { parentId: plan.parentId }),
          ...(plan.schedule && { schedule: plan.schedule }),
        };
  const result = applyWorkspaceChange(current, change, now, threadId);
  if (!result.ok) return result;
  if (!result.changed) return { ok: false, message: "The goal already has this value." };
  const next =
    action === "create"
      ? {
          ...result.next,
          goals: result.next.goals.map((row) =>
            row.id === id ? { ...row, suggested: true as const } : row,
          ),
        }
      : result.next;
  return taskId && taskTitle
    ? changeTaskLink(next, threadId, { goalId: id, taskId, title: taskTitle }, true, now)
    : { ok: true, next };
}

export function proposePlan(
  current: StoredWorkspace,
  threadId: ThreadId,
  input: PavraPlanInput,
  newId: string,
  now: string,
  taskTitle?: string,
):
  | { readonly ok: true; readonly next: StoredWorkspace; readonly message: string }
  | { readonly ok: false; readonly message: string } {
  const { action, goalId, requestId, parentId, taskId } = input;
  const checked = checkPlanInput(input);
  if (!checked.ok) return checked;
  if (action === "listGoals" || action === "listReminders" || !requestId)
    return { ok: false, message: "Choose a goal or reminder action." };
  const { schedule } = checked;
  const planning = activityOf(current);
  const id = taskKey("plan", current.bindingId, threadId, requestId);
  const fingerprint = taskKey(
    JSON.stringify([
      action,
      goalId,
      input.title,
      input.detail,
      parentId,
      input.spaceId,
      taskId,
      input.startAt,
      input.timeZone,
      input.repeat,
      ...(action === "track" || action === "createTracked" ? [input.staleDays ?? 3] : []),
    ]),
  );
  const pending = planning.pending.find(
    (item) => item.threadId === threadId && item.proposal.id === id,
  );
  const receipt = planning.receipts.find((item) => item.threadId === threadId && item.id === id);
  const proposed =
    "A review card is waiting in this chat. Nothing has been applied. Ask the user to review it.";
  if (pending || receipt) {
    if ((pending ?? receipt)?.fingerprint !== fingerprint)
      return { ok: false, message: "Use a new requestId for a different suggestion." };
    return {
      ok: true,
      next: current,
      message: receipt
        ? receipt.decision === "accept"
          ? "Already confirmed."
          : "Already dismissed."
        : proposed,
    };
  }
  if (
    planning.pending.length >= 128 ||
    planning.pending.filter((item) => item.threadId === threadId).length >=
      PAVRA_ACTIVITY_LIMITS.proposals
  )
    return { ok: false, message: "Review outstanding suggestions before adding another." };
  const creating = action === "create" || action === "createTracked";
  const goal = current.goals.find((row) => row.id === goalId);
  if (!creating && !goal) return { ok: false, message: "Choose an existing goal." };
  const linking = action === "linkTask" || action === "unlinkTask";
  if (taskId !== undefined && !taskTitle)
    return { ok: false, message: "Choose a task in the current conversation to link or unlink." };
  if (
    linking &&
    planning.links.some(
      (row) => row.threadId === threadId && row.goalId === goalId && row.taskId === taskId,
    ) !==
      (action === "unlinkTask")
  )
    return { ok: false, message: "The goal already has the requested task link state." };
  const parent = current.goals.find((row) => row.id === parentId);
  if (
    parentId !== undefined &&
    (!parent || (input.spaceId !== undefined && parent.spaceId !== input.spaceId))
  )
    return { ok: false, message: "Choose a parent goal in the same space." };
  const spaceId = parent
    ? parent.spaceId
    : creating
      ? (input.spaceId ?? current.chats.find((chat) => chat.threadId === threadId)?.spaceId)
      : goal?.spaceId;
  const candidate = {
    id,
    action,
    createdAt: now,
    goalId: goal?.id ?? newId,
    title: input.title?.trim() ?? goal?.title,
    ...(input.detail !== undefined && { detail: input.detail.trim() }),
    ...(parentId && { parentId }),
    ...(spaceId && { spaceId }),
    ...(taskId && { taskId, taskTitle }),
    ...(schedule && { schedule }),
    ...((action === "track" || action === "createTracked") && { staleDays: input.staleDays ?? 3 }),
  };
  if (!validProposal(candidate))
    return {
      ok: false,
      message: "Check the title, description, target and date of this suggestion.",
    };
  const dryRun = applyProposal(current, threadId, candidate, now);
  if (!dryRun.ok) return dryRun;
  const entry: Pending = {
    threadId,
    fingerprint,
    proposal: candidate,
    before: planDependencies(current, threadId, candidate),
  };
  return {
    ok: true,
    message: proposed,
    next: {
      ...current,
      revision: current.revision + 1,
      planning: { ...planning, pending: [entry, ...planning.pending] },
    },
  };
}

export function decidePlan(
  current: StoredWorkspace,
  entry: Pending,
  decision: "accept" | "dismiss",
  now: string,
): Outcome {
  const { threadId, proposal, fingerprint, before } = entry;
  let next = { ...current, revision: current.revision + 1 };
  if (decision === "accept") {
    if (before !== planDependencies(current, threadId, proposal))
      return { ok: false, message: "This suggestion is out of date. Request a new one." };
    const applied = applyProposal(current, threadId, proposal, now);
    if (!applied.ok) return applied;
    next = applied.next;
  }
  const planning = activityOf(next);
  const receipt = { id: proposal.id, threadId, fingerprint, decision };
  return {
    ok: true,
    next: {
      ...next,
      planning: {
        ...planning,
        pending: planning.pending.filter((item) => item.proposal.id !== proposal.id),
        receipts: [receipt, ...planning.receipts].slice(0, 256),
      },
    },
  };
}
