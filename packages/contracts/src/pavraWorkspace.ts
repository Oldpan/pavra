import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PavraTaskId,
  PavraWorkerHandoffMode,
} from "./pavraAssistant.ts";

// Personal side chats share the assistant's model. A prefix never grants access to its workspace.
export const PAVRA_SIDE_CHAT_PREFIX = PAVRA_ASSISTANT_THREAD_PREFIX + "side-";
export const isPavraSideChat = (threadId: string) => threadId.startsWith(PAVRA_SIDE_CHAT_PREFIX);

const id = Schema.String.check(Schema.isUUID());
const title = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const name = TrimmedNonEmptyString.check(Schema.isMaxLength(40));
export const PAVRA_PREFERENCE_CHARS = 1_000;
export const PAVRA_WORKSPACE_LIMITS = {
  reactions: 1_000,
  spaces: 60,
  chats: 200,
  goals: 200,
  saved: 200,
} as const;
const preferences = Schema.String.check(Schema.isMaxLength(PAVRA_PREFERENCE_CHARS));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const spaceId = Schema.NullOr(id);

const messageSource = Schema.Struct({
  kind: Schema.Literal("message"),
  threadId: ThreadId,
  messageId: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
});
const taskSource = Schema.Struct({ kind: Schema.Literal("task"), taskId: PavraTaskId });
export const PavraSource = Schema.Union([messageSource, taskSource]);
export type PavraSource = typeof PavraSource.Type;

// Personal deliverables reference a source in their own conversation. They do
// not share excerpts like workspace bookmarks or grant access to project paths.
const resultSource = Schema.Union([
  Schema.Struct({ ...messageSource.fields, itemId: TurnItemId }),
  taskSource,
]);
export const PavraWorkResult = Schema.Struct({
  id: PavraTaskId,
  source: resultSource,
  attachmentId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  kind: Schema.Literals(["report", "message", "image", "data", "document"]),
  title,
  preview: Schema.String.check(Schema.isMaxLength(280)),
  goalId: Schema.NullOr(id),
  updatedAt: IsoDateTime,
});
export type PavraWorkResult = typeof PavraWorkResult.Type;
export const PAVRA_RESULT_LIMIT = 100;
export const PavraWorkResults = Schema.Struct({
  threadId: ThreadId,
  items: Schema.Array(PavraWorkResult).check(Schema.isMaxLength(PAVRA_RESULT_LIMIT)),
});
export type PavraWorkResults = typeof PavraWorkResults.Type;
export const PavraResultChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("saveResult"),
    source: resultSource,
    attachmentId: PavraWorkResult.fields.attachmentId,
    goalId: Schema.NullOr(id),
  }),
  Schema.Struct({
    action: Schema.Literal("linkResult"),
    id: PavraTaskId,
    goalId: Schema.NullOr(id),
  }),
  Schema.Struct({ action: Schema.Literal("removeResult"), id: PavraTaskId }),
]);
export type PavraResultChange = typeof PavraResultChange.Type;
export const PavraReaction = Schema.Literals(["👍", "❤️", "😂", "😮", "😢", "🙏"]);
export type PavraReaction = typeof PavraReaction.Type;
const space = { id, title, projectId: Schema.NullOr(ProjectId) };
const chat = { threadId: ThreadId, title, spaceId, archived: Schema.Boolean };
const instant = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/));
export const PavraGoalSchedule = Schema.Struct({
  startAt: instant,
  timeZone: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  repeat: Schema.Literals(["once", "daily", "weekly"]),
});
export type PavraGoalSchedule = typeof PavraGoalSchedule.Type;
const staleDays = Schema.Literals([1, 3, 7]);
export const PavraGoalWatch = Schema.Struct({
  goalId: id,
  schedule: PavraGoalSchedule,
  nextAt: IsoDateTime,
  paused: Schema.Boolean,
  staleDays,
  alertAt: Schema.optionalKey(IsoDateTime),
});
export type PavraGoalWatch = typeof PavraGoalWatch.Type;

// A check records the evidence available at the time, never a fabricated report.
export const PavraGoalCheck = Schema.Struct({
  goalId: id,
  at: IsoDateTime,
  scheduledFor: Schema.NullOr(IsoDateTime),
  progress: Schema.Literals(["onTrack", "atRisk", "behind"]),
  waiting: revision,
  failed: revision,
  stalled: revision,
  openChildren: revision,
  totalChildren: revision,
  reminderDue: Schema.Boolean,
});
export type PavraGoalCheck = typeof PavraGoalCheck.Type;

export const PAVRA_TRACKING_LIMITS = { watches: 32, checks: 96 } as const;
export const PavraPlanAction = Schema.Literals([
  "create",
  "update",
  "complete",
  "reopen",
  "linkTask",
  "unlinkTask",
  "setReminder",
  "pause",
  "resume",
  "cancel",
  "snooze",
  "acknowledge",
]);
export type PavraPlanAction = typeof PavraPlanAction.Type;
export const PavraPlanProposal = Schema.Struct({
  id: PavraTaskId,
  action: PavraPlanAction,
  createdAt: IsoDateTime,
  goalId: id,
  title,
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  parentId: Schema.optionalKey(id),
  spaceId: Schema.optionalKey(id),
  taskId: Schema.optionalKey(PavraTaskId),
  taskTitle: Schema.optionalKey(title),
  schedule: Schema.optionalKey(PavraGoalSchedule),
  stale: Schema.optionalKey(Schema.Literal(true)),
});
export type PavraPlanProposal = typeof PavraPlanProposal.Type;
// Tracking proposals have a separate wire slot. A client that only understands
// reminders must never offer to approve a background check as a normal reminder.
export const PavraWatchProposal = Schema.Struct({
  ...PavraPlanProposal.fields,
  action: Schema.Literals(["track", "createTracked"]),
  schedule: PavraGoalSchedule,
  staleDays,
});
export type PavraWatchProposal = typeof PavraWatchProposal.Type;
export const PavraPlanReview = Schema.Union([PavraPlanProposal, PavraWatchProposal]);
export type PavraPlanReview = typeof PavraPlanReview.Type;
const watchSuggestions = Schema.Array(PavraWatchProposal).check(Schema.isMaxLength(8));
export const PavraGoalTracking = Schema.Struct({
  threadId: ThreadId,
  suggestions: Schema.optionalKey(watchSuggestions),
  watches: Schema.Array(PavraGoalWatch).check(Schema.isMaxLength(PAVRA_TRACKING_LIMITS.watches)),
  checks: Schema.Array(PavraGoalCheck).check(Schema.isMaxLength(PAVRA_TRACKING_LIMITS.checks)),
});
export type PavraGoalTracking = typeof PavraGoalTracking.Type;

export const PavraGoalEvent = Schema.Struct({
  revision,
  goalId: id,
  action: Schema.Union([PavraPlanAction, Schema.Literal("due")]),
  at: IsoDateTime,
  taskId: Schema.optionalKey(PavraTaskId),
});
export type PavraGoalEvent = typeof PavraGoalEvent.Type;
export const PavraGoalTaskLink = Schema.Struct({ goalId: id, taskId: PavraTaskId, title });
export type PavraGoalTaskLink = typeof PavraGoalTaskLink.Type;
export const PAVRA_ACTIVITY_LIMITS = { proposals: 8, events: 48, links: 128 } as const;
// A chat's timeline and suggested edits never travel with its shared goal records.
export const PavraActivity = Schema.Struct({
  threadId: ThreadId,
  proposals: Schema.Array(PavraPlanProposal).check(
    Schema.isMaxLength(PAVRA_ACTIVITY_LIMITS.proposals),
  ),
  events: Schema.Array(PavraGoalEvent).check(Schema.isMaxLength(PAVRA_ACTIVITY_LIMITS.events)),
  links: Schema.Array(PavraGoalTaskLink).check(Schema.isMaxLength(PAVRA_ACTIVITY_LIMITS.links)),
});
export type PavraActivity = typeof PavraActivity.Type;
// The server owns routing and delivery state. A client can only choose the schedule.
const followUp = Schema.Struct({
  ...PavraGoalSchedule.fields,
  threadId: ThreadId,
  state: Schema.Literals(["scheduled", "due", "paused", "acknowledged"]),
  nextAt: instant,
  acknowledgedAt: Schema.optionalKey(instant),
});
const goal = {
  id,
  title,
  spaceId,
  completed: Schema.Boolean,
  detail: Schema.String.check(Schema.isMaxLength(500)),
  source: Schema.NullOr(PavraSource),
};
const saved = {
  source: PavraSource,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
};
// A reaction is scoped to its own chat and carries no excerpt.
const reaction = { source: messageSource, reaction: PavraReaction };

export const PavraGoalOrigin = Schema.Literals(["user_goal", "assistant_tracking"]);
export type PavraGoalOrigin = typeof PavraGoalOrigin.Type;
export const PavraGoalStatus = Schema.Literals(["active", "paused", "completed", "archived"]);
export type PavraGoalStatus = typeof PavraGoalStatus.Type;

export const PavraWorkspace = Schema.Struct({
  version: Schema.Literal(1),
  revision,
  mainThreadId: ThreadId,
  mainUnreadCount: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
  ),
  goalTracking: Schema.optionalKey(Schema.Literal(true)),
  goalReorder: Schema.optionalKey(Schema.Literal(true)),
  workerHandoffMode: Schema.optionalKey(PavraWorkerHandoffMode),
  tracking: Schema.optionalKey(PavraGoalTracking),
  results: Schema.optionalKey(PavraWorkResults),
  activity: Schema.optionalKey(PavraActivity),
  displayName: name,
  preferences,
  reactions: Schema.Array(Schema.Struct(reaction)).check(
    Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.reactions),
  ),
  spaces: Schema.Array(Schema.Struct({ ...space, updatedAt: IsoDateTime })).check(
    Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.spaces),
  ),
  chats: Schema.Array(
    Schema.Struct({
      ...chat,
      updatedAt: IsoDateTime,
      // Projected by the server only. There is no corresponding flag in a client edit.
      pageEditor: Schema.optionalKey(Schema.Literal(true)),
      pinned: Schema.optionalKey(Schema.Literal(true)),
      pinOrder: Schema.optionalKey(revision),
      unread: Schema.optionalKey(Schema.Literal(true)),
      unreadCount: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
      ),
      lastActivityAt: Schema.optionalKey(IsoDateTime),
    }),
  ).check(Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.chats)),
  goals: Schema.Array(
    Schema.Struct({
      ...goal,
      updatedAt: IsoDateTime,
      suggested: Schema.optionalKey(Schema.Literal(true)),
      parentId: Schema.optionalKey(id),
      followUp: Schema.optionalKey(followUp),
      // Projected in other conversations instead of the owner and reminder details.
      followUpElsewhere: Schema.optionalKey(Schema.Literal(true)),
      // Additive Muse goal taxonomy & timeline metadata (stored in sidecar, 2.16.0-safe).
      origin: Schema.optionalKey(PavraGoalOrigin),
      status: Schema.optionalKey(PavraGoalStatus),
      category: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
      completedAt: Schema.optionalKey(IsoDateTime),
      lastEventAt: Schema.optionalKey(IsoDateTime),
    }),
  ).check(Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.goals)),
  saved: Schema.Array(Schema.Struct({ ...saved, updatedAt: IsoDateTime })).check(
    Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.saved),
  ),
});
export type PavraWorkspace = typeof PavraWorkspace.Type;

// A subscription starts with a complete projection. Subsequent updates refer only to
// the previous projection sent to this caller, never to offsets in the private store.
const rangeEdit = <A extends Schema.Constraint>(items: A) =>
  Schema.optionalKey(Schema.Struct({ start: revision, remove: revision, items }));
export const PavraWorkspaceFrame = Schema.Union([
  PavraWorkspace,
  Schema.Struct({
    baseRevision: revision,
    revision,
    results: Schema.optionalKey(
      Schema.Struct({ threadId: ThreadId, items: rangeEdit(PavraWorkResults.fields.items) }),
    ),
    tracking: Schema.optionalKey(
      Schema.Struct({
        threadId: ThreadId,
        suggestions: rangeEdit(watchSuggestions),
        watches: rangeEdit(PavraGoalTracking.fields.watches),
        checks: rangeEdit(PavraGoalTracking.fields.checks),
      }),
    ),
    activity: Schema.optionalKey(
      Schema.Struct({
        threadId: ThreadId,
        proposals: rangeEdit(PavraActivity.fields.proposals),
        events: rangeEdit(PavraActivity.fields.events),
        links: rangeEdit(PavraActivity.fields.links),
      }),
    ),
    displayName: Schema.optionalKey(name),
    preferences: Schema.optionalKey(preferences),
    workerHandoffMode: Schema.optionalKey(PavraWorkerHandoffMode),
    reactions: rangeEdit(PavraWorkspace.fields.reactions),
    spaces: rangeEdit(PavraWorkspace.fields.spaces),
    chats: rangeEdit(PavraWorkspace.fields.chats),
    goals: rangeEdit(PavraWorkspace.fields.goals),
    saved: rangeEdit(PavraWorkspace.fields.saved),
  }),
]);
export type PavraWorkspaceFrame = typeof PavraWorkspaceFrame.Type;

export const PavraWorkspaceChange = Schema.Union([
  PavraResultChange,
  Schema.Struct({
    action: Schema.Literal("rename"),
    displayName: name,
    preferences: Schema.optionalKey(preferences),
  }),
  Schema.Struct({ action: Schema.Literal("space"), ...space }),
  Schema.Struct({ action: Schema.Literal("removeSpace"), id }),
  Schema.Struct({
    action: Schema.Literal("goal"),
    ...goal,
    origin: Schema.optionalKey(PavraGoalOrigin),
    category: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  }),
  // Keep the legacy edit intact. An older server must reject a new plan rather than
  // silently saving a flat goal without the requested reminder.
  Schema.Struct({
    action: Schema.Literal("planGoal"),
    ...goal,
    parentId: Schema.optionalKey(id),
    schedule: Schema.optionalKey(PavraGoalSchedule),
    origin: Schema.optionalKey(PavraGoalOrigin),
    category: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  }),
  Schema.Struct({
    action: Schema.Literal("goalReminder"),
    id,
    response: Schema.Literals(["acknowledge", "snooze", "pause", "resume", "cancel"]),
  }),
  Schema.Struct({ action: Schema.Literal("removeGoal"), id }),
  // Explicit ordering/reparenting stays optional for older clients and servers.
  Schema.Struct({
    action: Schema.Literal("reorderGoal"),
    id,
    parentId: Schema.NullOr(id),
    beforeId: Schema.NullOr(id),
  }),
  Schema.Struct({
    action: Schema.Literal("setGoalWatch"),
    goalId: id,
    schedule: PavraGoalSchedule,
    staleDays,
  }),
  Schema.Struct({
    action: Schema.Literal("controlGoalWatch"),
    goalId: id,
    response: Schema.Literals(["pause", "resume", "stop", "check", "acknowledge"]),
  }),
  Schema.Struct({
    action: Schema.Literal("decidePlan"),
    proposalId: PavraTaskId,
    decision: Schema.Literals(["accept", "dismiss"]),
  }),
  Schema.Struct({
    action: Schema.Literal("goalTask"),
    goalId: id,
    taskId: PavraTaskId,
    linked: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("react"), ...reaction }),
  Schema.Struct({ action: Schema.Literal("unreact"), source: messageSource }),
  Schema.Struct({ action: Schema.Literal("save"), ...saved }),
  Schema.Struct({ action: Schema.Literal("unsave"), source: PavraSource }),
  Schema.Struct({ action: Schema.Literal("newChat"), id, title, spaceId }),
  Schema.Struct({ action: Schema.Literal("chat"), ...chat }),
  Schema.Struct({
    action: Schema.Literal("setWorkerHandoffMode"),
    mode: PavraWorkerHandoffMode,
  }),
  Schema.Struct({
    action: Schema.Literal("markChatSeen"),
    targetThreadId: ThreadId,
    seenAt: Schema.optionalKey(IsoDateTime),
  }),
  Schema.Struct({
    action: Schema.Literal("pinChat"),
    targetThreadId: ThreadId,
    pinned: Schema.Boolean,
    beforeThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
    afterThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  }),
  Schema.Struct({
    action: Schema.Literal("deleteChat"),
    targetThreadId: ThreadId,
  }),
  Schema.Struct({
    action: Schema.Literal("setGoalMeta"),
    id,
    origin: Schema.optionalKey(PavraGoalOrigin),
    status: Schema.optionalKey(PavraGoalStatus),
    category: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  }),
]);
export type PavraWorkspaceChange = typeof PavraWorkspaceChange.Type;

export const PavraWorkspaceUpdate = Schema.Struct({
  threadId: ThreadId,
  revision,
  change: PavraWorkspaceChange,
});
export type PavraWorkspaceUpdate = typeof PavraWorkspaceUpdate.Type;

// Phase 2B Autonomous Goal Bookkeeping & Actionable Suggestions (stored in sibling 0o600 sidecar,
// exposed via dedicated RPCs gated on ServerConfig.pavraGoalBookkeeping so v2.18.1 stays intact).
export const PavraGoalBookkeepingUpdate = Schema.Struct({
  at: IsoDateTime,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
  evidence: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
});
export type PavraGoalBookkeepingUpdate = typeof PavraGoalBookkeepingUpdate.Type;

export const PavraGoalSuggestionActionKind = Schema.Literals([
  "start_side_chat",
  "add_subgoal",
  "propose_routine",
]);
export type PavraGoalSuggestionActionKind = typeof PavraGoalSuggestionActionKind.Type;

export const PavraGoalSuggestionStatus = Schema.Literals(["pending", "accepted", "dismissed"]);
export type PavraGoalSuggestionStatus = typeof PavraGoalSuggestionStatus.Type;

export const PavraGoalSuggestionPayload = Schema.Union([
  Schema.Struct({
    actionKind: Schema.Literal("start_side_chat"),
    chatTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    initialPrompt: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  }),
  Schema.Struct({
    actionKind: Schema.Literal("add_subgoal"),
    subgoalTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    subgoalDetail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.Struct({
    actionKind: Schema.Literal("propose_routine"),
    machineId: Schema.optionalKey(PavraTaskId),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
    repeat: Schema.Literals(["daily", "weekly"]),
    timeZone: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
    reportMode: Schema.optionalKey(
      Schema.Literals(["notify_changes", "always", "failures_only", "silent"]),
    ),
  }),
]);
export type PavraGoalSuggestionPayload = typeof PavraGoalSuggestionPayload.Type;

export const PavraGoalSuggestionResultRef = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("side_chat"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("subgoal"), goalId: id }),
  Schema.Struct({ kind: Schema.Literal("routine_proposal"), proposalId: PavraTaskId }),
]);
export type PavraGoalSuggestionResultRef = typeof PavraGoalSuggestionResultRef.Type;

export const PavraGoalSuggestion = Schema.Struct({
  suggestionId: PavraTaskId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
  actionKind: PavraGoalSuggestionActionKind,
  payload: PavraGoalSuggestionPayload,
  status: PavraGoalSuggestionStatus,
  fingerprint: PavraTaskId,
  createdAt: IsoDateTime,
  decidedAt: Schema.optionalKey(IsoDateTime),
  resultRef: Schema.optionalKey(PavraGoalSuggestionResultRef),
});
export type PavraGoalSuggestion = typeof PavraGoalSuggestion.Type;

export const PavraGoalBookkeepingEntry = Schema.Struct({
  goalId: id,
  briefingSummary: Schema.String.check(Schema.isMaxLength(500)),
  lastStudiedAt: Schema.NullOr(IsoDateTime),
  usedModel: Schema.Boolean,
  updates: Schema.Array(PavraGoalBookkeepingUpdate).check(Schema.isMaxLength(12)),
  suggestions: Schema.Array(PavraGoalSuggestion).check(Schema.isMaxLength(8)),
});
export type PavraGoalBookkeepingEntry = typeof PavraGoalBookkeepingEntry.Type;

export const PavraGoalBookkeepingSnapshot = Schema.Struct({
  threadId: ThreadId,
  entries: Schema.Array(PavraGoalBookkeepingEntry).check(Schema.isMaxLength(64)),
});
export type PavraGoalBookkeepingSnapshot = typeof PavraGoalBookkeepingSnapshot.Type;

export const PavraStudyGoalNowInput = Schema.Struct({
  threadId: ThreadId,
  goalId: id,
});
export type PavraStudyGoalNowInput = typeof PavraStudyGoalNowInput.Type;

export const PavraDecideGoalSuggestionInput = Schema.Struct({
  threadId: ThreadId,
  goalId: id,
  suggestionId: PavraTaskId,
  decision: Schema.Literals(["accept", "dismiss"]),
});
export type PavraDecideGoalSuggestionInput = typeof PavraDecideGoalSuggestionInput.Type;

export const PavraDecideGoalSuggestionResult = Schema.Struct({
  status: Schema.Literals(["accepted", "dismissed"]),
  suggestionId: PavraTaskId,
  threadId: Schema.optionalKey(ThreadId),
  goalId: Schema.optionalKey(id),
  proposalId: Schema.optionalKey(PavraTaskId),
});
export type PavraDecideGoalSuggestionResult = typeof PavraDecideGoalSuggestionResult.Type;
