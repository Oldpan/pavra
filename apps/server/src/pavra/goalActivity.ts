import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PavraTaskId } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ACTIVITY_LIMITS,
  type PavraActivity,
  PavraGoalEvent,
  PavraGoalTaskLink,
  PavraPlanReview,
  type PavraWatchProposal,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import type { StoredWorkspace } from "./assistantWorkspace.ts";
import { taskKey } from "./taskLedger.ts";

const request = { threadId: ThreadId, fingerprint: PavraTaskId };
const Pending = Schema.Struct({
  ...request,
  before: PavraTaskId,
  proposal: PavraPlanReview,
});
export type Pending = typeof Pending.Type;

export const StoredActivity = Schema.Struct({
  pending: Schema.Array(Pending).check(Schema.isMaxLength(128)),
  receipts: Schema.Array(
    Schema.Struct({
      ...request,
      id: PavraTaskId,
      decision: Schema.Literals(["accept", "dismiss"]),
    }),
  ).check(Schema.isMaxLength(256)),
  links: Schema.Array(
    Schema.Struct({
      ...PavraGoalTaskLink.fields,
      threadId: ThreadId,
    }),
  ).check(Schema.isMaxLength(1024)),
  events: Schema.Array(
    Schema.Struct({
      ...PavraGoalEvent.fields,
      threadId: ThreadId,
    }),
  ).check(Schema.isMaxLength(512)),
});
type StoredActivity = typeof StoredActivity.Type;

export function activityOf(workspace: StoredWorkspace): StoredActivity {
  return workspace.planning ?? { pending: [], receipts: [], links: [], events: [] };
}

// Keep archived chats. Drop content owned by retired routes, never transfer it to
// the replacement chat. Receipts contain only hashes, owner and outcome.
export function retainActivity(
  planning: StoredActivity,
  main: ThreadId,
  visible: ReadonlySet<ThreadId>,
): StoredActivity {
  const active = (row: { readonly threadId: ThreadId }) =>
    row.threadId === main || visible.has(row.threadId);
  return {
    ...planning,
    pending: planning.pending.filter(active),
    links: planning.links.filter(active),
    events: planning.events.filter(active),
  };
}

// Other chats can edit shared goals while a suggestion awaits review. Fingerprint
// the dependencies, not the whole workspace: a reaction must not void a review.
export function planDependencies(
  workspace: StoredWorkspace,
  threadId: ThreadId,
  proposal: PavraPlanReview,
) {
  const goal = workspace.goals.find((row) => row.id === proposal.goalId);
  const parent = workspace.goals.find((row) => row.id === (proposal.parentId ?? goal?.parentId));
  const space = workspace.spaces.find((row) => row.id === (proposal.spaceId ?? goal?.spaceId));
  const linked =
    proposal.taskId &&
    workspace.planning?.links.some(
      (row) =>
        row.goalId === proposal.goalId &&
        row.threadId === threadId &&
        row.taskId === proposal.taskId,
    );
  const chatSpace =
    proposal.action === "create" || proposal.action === "createTracked"
      ? workspace.chats.find((chat) => chat.threadId === threadId)?.spaceId
      : undefined;
  const dependencies: unknown[] = [
    goal,
    parent,
    space?.title,
    space?.generation,
    Boolean(linked),
    chatSpace,
  ];
  if (proposal.action === "track") {
    // A scheduled check may advance nextAt while the user reviews a proposal.
    // A changed schedule or pause state must invalidate the review.
    const watch = workspace.tracking?.watches.find(
      (row) => row.goalId === proposal.goalId && row.threadId === threadId,
    );
    dependencies.push(watch?.schedule, watch?.staleDays, watch?.paused);
  }
  return taskKey(JSON.stringify(dependencies));
}

export function projectActivity(workspace: StoredWorkspace, threadId: ThreadId) {
  const { pending, events, links } = activityOf(workspace);
  const proposals: PavraActivity["proposals"][number][] = [];
  const suggestions: PavraWatchProposal[] = [];
  for (const row of pending) {
    if (row.threadId !== threadId) continue;
    const { proposal, before } = row;
    const value =
      before === planDependencies(workspace, threadId, proposal)
        ? proposal
        : { ...proposal, stale: true as const };
    if ("staleDays" in value) suggestions.push(value);
    else proposals.push(value);
  }
  const activity: PavraActivity = {
    threadId,
    proposals,
    events: events
      .filter((event) => event.threadId === threadId)
      .slice(0, PAVRA_ACTIVITY_LIMITS.events)
      .map(({ threadId: _owner, ...event }) => event),
    links: links
      .filter((link) => link.threadId === threadId)
      .map(({ threadId: _owner, ...link }) => link),
  };
  return { activity, suggestions };
}

function recordGoalEvent(
  next: StoredWorkspace,
  threadId: ThreadId,
  event: Omit<PavraGoalEvent, "revision">,
): StoredWorkspace {
  const planning = activityOf(next);
  const entry = { ...event, threadId, revision: next.revision };
  return { ...next, planning: { ...planning, events: [entry, ...planning.events].slice(0, 512) } };
}

type GoalChange = Extract<
  PavraWorkspaceChange,
  { action: "planGoal" | "goal" | "goalReminder" | "removeGoal" }
>;

export function recordGoalChange(
  before: StoredWorkspace,
  next: StoredWorkspace,
  threadId: ThreadId,
  change: GoalChange,
  at: string,
): StoredWorkspace {
  const goalId = change.id;
  if (change.action === "removeGoal") {
    if (!next.planning) return next;
    const planning = next.planning;
    return {
      ...next,
      planning: {
        ...planning,
        links: planning.links.filter((row) => row.goalId !== goalId),
        events: planning.events.filter((event) => event.goalId !== goalId),
        pending: planning.pending.filter(
          ({ proposal }) => proposal.goalId !== goalId && proposal.parentId !== goalId,
        ),
      },
    };
  }
  if (change.action === "goalReminder") {
    return recordGoalEvent(next, threadId, { goalId, at, action: change.response });
  }
  const previous = before.goals.find((item) => item.id === goalId);
  const schedule = change.action === "planGoal" && change.schedule;
  const action = !previous
    ? "create"
    : previous.completed !== change.completed
      ? change.completed
        ? "complete"
        : "reopen"
      : "update";
  const updated =
    schedule && previous && change.title === previous.title && change.detail === previous.detail
      ? next
      : recordGoalEvent(next, threadId, { goalId, at, action });
  return schedule
    ? recordGoalEvent(updated, threadId, { goalId, at, action: "setReminder" })
    : updated;
}

export function recordDueGoals(
  current: StoredWorkspace,
  goals: StoredWorkspace["goals"],
  at: string,
): StoredWorkspace {
  const next = { ...current, revision: current.revision + 1, goals };
  const events = goals.flatMap((goal, index) =>
    goal.followUp?.state === "due" && current.goals[index]?.followUp?.state === "scheduled"
      ? [
          {
            threadId: goal.followUp.threadId,
            action: "due" as const,
            goalId: goal.id,
            at,
            revision: next.revision,
          },
        ]
      : [],
  );
  if (!events.length) return next;
  const planning = activityOf(current);
  return {
    ...next,
    planning: { ...planning, events: [...events, ...planning.events].slice(0, 512) },
  };
}

export function changeTaskLink(
  workspace: StoredWorkspace,
  threadId: ThreadId,
  link: PavraGoalTaskLink,
  linked: boolean,
  at: string,
) {
  const { taskId, goalId } = link;
  if (!workspace.goals.some((item) => item.id === goalId)) {
    return { ok: false as const, message: "Choose an existing goal." };
  }
  const planning = activityOf(workspace);
  const other = planning.links.filter(
    (row) => row.threadId !== threadId || row.goalId !== goalId || row.taskId !== taskId,
  );
  if ((other.length !== planning.links.length) === linked) {
    return { ok: true as const, next: workspace };
  }
  if (
    linked &&
    (other.length >= 1024 ||
      other.filter((row) => row.threadId === threadId).length >= PAVRA_ACTIVITY_LIMITS.links)
  ) {
    return { ok: false as const, message: "Unlink a task before adding another." };
  }
  const links = linked ? [{ ...link, threadId }, ...other] : other;
  const next = recordGoalEvent({ ...workspace, planning: { ...planning, links } }, threadId, {
    action: linked ? "linkTask" : "unlinkTask",
    goalId,
    taskId,
    at,
  });
  return { ok: true as const, next };
}
