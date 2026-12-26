import {
  PAVRA_WORKSPACE_LIMITS,
  PAVRA_ACTIVITY_LIMITS,
  PAVRA_TRACKING_LIMITS,
  PAVRA_RESULT_LIMIT,
  PavraGoalTracking,
  PavraWatchProposal,
  PavraWorkResults,
  PavraActivity,
  PavraWorkspace,
  type PavraWorkspaceFrame,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";

type RangeEdit<T> = {
  readonly start: number;
  readonly remove: number;
  readonly items: readonly T[];
};

function difference<T>(same: (a: T, b: T) => boolean) {
  return (before: readonly T[], after: readonly T[]): RangeEdit<T> | undefined => {
    if (before === after) return;
    const common = Math.min(before.length, after.length);
    let start = 0;
    while (start < common && same(before[start]!, after[start]!)) start++;
    if (start === before.length && start === after.length) return;
    let suffix = 0;
    while (
      suffix < common - start &&
      same(before[before.length - suffix - 1]!, after[after.length - suffix - 1]!)
    )
      suffix++;
    return {
      start,
      remove: before.length - start - suffix,
      items: after.slice(start, after.length - suffix),
    };
  };
}

const fields = PavraWorkspace.fields;
const diffReactions = difference(Schema.toEquivalence(fields.reactions.value));
const diffSpaces = difference(Schema.toEquivalence(fields.spaces.value));
const diffChats = difference(Schema.toEquivalence(fields.chats.value));
const diffGoals = difference(Schema.toEquivalence(fields.goals.value));
const diffSaved = difference(Schema.toEquivalence(fields.saved.value));
const diffProposals = difference(Schema.toEquivalence(PavraActivity.fields.proposals.value));
const diffEvents = difference(Schema.toEquivalence(PavraActivity.fields.events.value));
const diffLinks = difference(Schema.toEquivalence(PavraActivity.fields.links.value));

const diffWatches = difference(Schema.toEquivalence(PavraGoalTracking.fields.watches.value));
const diffChecks = difference(Schema.toEquivalence(PavraGoalTracking.fields.checks.value));
const diffSuggestions = difference(Schema.toEquivalence(PavraWatchProposal));
const diffResults = difference(Schema.toEquivalence(PavraWorkResults.fields.items.value));

function trackingFrame(before: PavraGoalTracking, after: PavraGoalTracking) {
  const watches = diffWatches(before.watches, after.watches);
  const checks = diffChecks(before.checks, after.checks);
  const suggestions = diffSuggestions(before.suggestions ?? [], after.suggestions ?? []);
  return {
    threadId: after.threadId,
    ...(watches && { watches }),
    ...(checks && { checks }),
    ...(suggestions && { suggestions }),
  };
}
function resultsFrame(before: PavraWorkResults, after: PavraWorkResults) {
  const items = diffResults(before.items, after.items);
  return { threadId: after.threadId, ...(items && { items }) };
}

function activityFrame(before: PavraActivity, after: PavraActivity) {
  const proposals = diffProposals(before.proposals, after.proposals);
  const events = diffEvents(before.events, after.events);
  const links = diffLinks(before.links, after.links);
  return {
    threadId: after.threadId,
    ...(proposals && { proposals }),
    ...(events && { events }),
    ...(links && { links }),
  };
}

export function workspaceFrame(
  previous: PavraWorkspace | null,
  next: PavraWorkspace,
): PavraWorkspaceFrame {
  if (
    !previous ||
    previous.mainThreadId !== next.mainThreadId ||
    previous.mainUnreadCount !== next.mainUnreadCount ||
    previous.goalTracking !== next.goalTracking ||
    previous.goalReorder !== next.goalReorder ||
    previous.activity?.threadId !== next.activity?.threadId ||
    previous.tracking?.threadId !== next.tracking?.threadId ||
    !!previous.tracking?.suggestions !== !!next.tracking?.suggestions ||
    previous.results?.threadId !== next.results?.threadId ||
    next.revision <= previous.revision
  )
    return next;
  const reactions = diffReactions(previous.reactions, next.reactions);
  const spaces = diffSpaces(previous.spaces, next.spaces);
  const chats = diffChats(previous.chats, next.chats);
  const goals = diffGoals(previous.goals, next.goals);
  const saved = diffSaved(previous.saved, next.saved);
  return {
    baseRevision: previous.revision,
    revision: next.revision,
    ...(previous.displayName === next.displayName ? {} : { displayName: next.displayName }),
    ...(previous.preferences === next.preferences ? {} : { preferences: next.preferences }),
    ...(previous.workerHandoffMode === next.workerHandoffMode
      ? {}
      : next.workerHandoffMode !== undefined
        ? { workerHandoffMode: next.workerHandoffMode }
        : {}),
    ...(next.tracking && previous.tracking
      ? { tracking: trackingFrame(previous.tracking, next.tracking) }
      : {}),
    ...(next.results && previous.results
      ? { results: resultsFrame(previous.results, next.results) }
      : {}),
    ...(next.activity && previous.activity
      ? { activity: activityFrame(previous.activity, next.activity) }
      : {}),
    ...(reactions && { reactions }),
    ...(spaces && { spaces }),
    ...(chats && { chats }),
    ...(goals && { goals }),
    ...(saved && { saved }),
  };
}

function applyRange<T>(rows: readonly T[], edit: RangeEdit<T> | undefined, limit: number) {
  if (!edit) return rows;
  if (
    edit.start + edit.remove > rows.length ||
    rows.length - edit.remove + edit.items.length > limit
  )
    return null;
  return [...rows.slice(0, edit.start), ...edit.items, ...rows.slice(edit.start + edit.remove)];
}

export function applyWorkspaceFrame(
  previous: PavraWorkspace | null,
  frame: PavraWorkspaceFrame,
): PavraWorkspace | null {
  if ("version" in frame) {
    const owner = frame.activity?.threadId ?? frame.tracking?.threadId ?? frame.results?.threadId;
    return [frame.activity, frame.tracking, frame.results].every(
      (part) => !part || part.threadId === owner,
    )
      ? frame
      : null;
  }
  if (!previous || previous.revision !== frame.baseRevision || frame.revision <= frame.baseRevision)
    return null;
  if (frame.activity?.threadId !== previous.activity?.threadId) return null;
  if (
    frame.tracking?.threadId !== previous.tracking?.threadId ||
    frame.results?.threadId !== previous.results?.threadId
  )
    return null;
  let tracking = previous.tracking;
  if (tracking && frame.tracking) {
    const watches = applyRange(
      tracking.watches,
      frame.tracking.watches,
      PAVRA_TRACKING_LIMITS.watches,
    );
    const checks = applyRange(tracking.checks, frame.tracking.checks, PAVRA_TRACKING_LIMITS.checks);
    if (frame.tracking.suggestions && !tracking.suggestions) return null;
    const suggestions =
      tracking.suggestions &&
      applyRange(tracking.suggestions, frame.tracking.suggestions, PAVRA_ACTIVITY_LIMITS.proposals);
    if (!watches || !checks || suggestions === null) return null;
    if (
      watches !== tracking.watches ||
      checks !== tracking.checks ||
      suggestions !== tracking.suggestions
    )
      tracking = {
        threadId: tracking.threadId,
        watches,
        checks,
        ...(suggestions && { suggestions }),
      };
  }
  let results = previous.results;
  if (results && frame.results) {
    const items = applyRange(results.items, frame.results.items, PAVRA_RESULT_LIMIT);
    if (!items) return null;
    if (items !== results.items) results = { threadId: results.threadId, items };
  }
  let activity = previous.activity;
  if (activity && frame.activity) {
    const proposals = applyRange(
      activity.proposals,
      frame.activity.proposals,
      PAVRA_ACTIVITY_LIMITS.proposals,
    );
    const events = applyRange(activity.events, frame.activity.events, PAVRA_ACTIVITY_LIMITS.events);
    const links = applyRange(activity.links, frame.activity.links, PAVRA_ACTIVITY_LIMITS.links);
    if (!proposals || !events || !links) return null;
    if (proposals !== activity.proposals || events !== activity.events || links !== activity.links)
      activity = { threadId: activity.threadId, proposals, events, links };
  }
  const reactions = applyRange(
    previous.reactions,
    frame.reactions,
    PAVRA_WORKSPACE_LIMITS.reactions,
  );
  const spaces = applyRange(previous.spaces, frame.spaces, PAVRA_WORKSPACE_LIMITS.spaces);
  const chats = applyRange(previous.chats, frame.chats, PAVRA_WORKSPACE_LIMITS.chats);
  const goals = applyRange(previous.goals, frame.goals, PAVRA_WORKSPACE_LIMITS.goals);
  const saved = applyRange(previous.saved, frame.saved, PAVRA_WORKSPACE_LIMITS.saved);
  if (!reactions || !spaces || !chats || !goals || !saved) return null;
  return {
    ...previous,
    revision: frame.revision,
    ...(activity && { activity }),
    ...(tracking && { tracking }),
    ...(results && { results }),
    displayName: frame.displayName ?? previous.displayName,
    preferences: frame.preferences ?? previous.preferences,
    ...(frame.workerHandoffMode !== undefined
      ? { workerHandoffMode: frame.workerHandoffMode }
      : previous.workerHandoffMode !== undefined
        ? { workerHandoffMode: previous.workerHandoffMode }
        : {}),
    reactions,
    spaces,
    chats,
    goals,
    saved,
  };
}
