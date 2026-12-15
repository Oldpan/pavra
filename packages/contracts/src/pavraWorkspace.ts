import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PAVRA_ASSISTANT_THREAD_PREFIX, PavraTaskId } from "./pavraAssistant.ts";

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
export const PavraSource = Schema.Union([
  messageSource,
  Schema.Struct({ kind: Schema.Literal("task"), taskId: PavraTaskId }),
]);
export type PavraSource = typeof PavraSource.Type;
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

export const PavraWorkspace = Schema.Struct({
  version: Schema.Literal(1),
  revision,
  mainThreadId: ThreadId,
  goalTracking: Schema.optionalKey(Schema.Literal(true)),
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
    }),
  ).check(Schema.isMaxLength(PAVRA_WORKSPACE_LIMITS.chats)),
  goals: Schema.Array(
    Schema.Struct({
      ...goal,
      updatedAt: IsoDateTime,
      parentId: Schema.optionalKey(id),
      followUp: Schema.optionalKey(followUp),
      // Projected in other conversations instead of the owner and reminder details.
      followUpElsewhere: Schema.optionalKey(Schema.Literal(true)),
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
    displayName: Schema.optionalKey(name),
    preferences: Schema.optionalKey(preferences),
    reactions: rangeEdit(PavraWorkspace.fields.reactions),
    spaces: rangeEdit(PavraWorkspace.fields.spaces),
    chats: rangeEdit(PavraWorkspace.fields.chats),
    goals: rangeEdit(PavraWorkspace.fields.goals),
    saved: rangeEdit(PavraWorkspace.fields.saved),
  }),
]);
export type PavraWorkspaceFrame = typeof PavraWorkspaceFrame.Type;

export const PavraWorkspaceChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("rename"),
    displayName: name,
    preferences: Schema.optionalKey(preferences),
  }),
  Schema.Struct({ action: Schema.Literal("space"), ...space }),
  Schema.Struct({ action: Schema.Literal("removeSpace"), id }),
  Schema.Struct({ action: Schema.Literal("goal"), ...goal }),
  // Keep the legacy edit intact. An older server must reject a new plan rather than
  // silently saving a flat goal without the requested reminder.
  Schema.Struct({
    action: Schema.Literal("planGoal"),
    ...goal,
    parentId: Schema.optionalKey(id),
    schedule: Schema.optionalKey(PavraGoalSchedule),
  }),
  Schema.Struct({
    action: Schema.Literal("goalReminder"),
    id,
    response: Schema.Literals(["acknowledge", "snooze", "pause", "resume", "cancel"]),
  }),
  Schema.Struct({ action: Schema.Literal("removeGoal"), id }),
  Schema.Struct({ action: Schema.Literal("react"), ...reaction }),
  Schema.Struct({ action: Schema.Literal("unreact"), source: messageSource }),
  Schema.Struct({ action: Schema.Literal("save"), ...saved }),
  Schema.Struct({ action: Schema.Literal("unsave"), source: PavraSource }),
  Schema.Struct({ action: Schema.Literal("newChat"), id, title, spaceId }),
  Schema.Struct({ action: Schema.Literal("chat"), ...chat }),
]);
export type PavraWorkspaceChange = typeof PavraWorkspaceChange.Type;

export const PavraWorkspaceUpdate = Schema.Struct({
  threadId: ThreadId,
  revision,
  change: PavraWorkspaceChange,
});
export type PavraWorkspaceUpdate = typeof PavraWorkspaceUpdate.Type;
