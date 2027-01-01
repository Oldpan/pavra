import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PAVRA_SPACE_APP_MAX_BYTES = 128 * 1024;
export const PAVRA_SPACE_APP_HISTORY = 10;
export const PAVRA_SPACE_APP_LINKED_GOALS_MAX = 12;
export const PAVRA_SPACE_STATE_MAX_BYTES = 64 * 1024;
export const PAVRA_SPACE_STATE_MAX_DEPTH = 8;
export const PAVRA_SPACE_STATE_MAX_KEYS = 200;
export const PAVRA_SPACE_PROPOSALS_MAX = 32;

const uuid = Schema.String.check(Schema.isUUID());
const key64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const appHtml = TrimmedNonEmptyString.check(Schema.isMaxLength(PAVRA_SPACE_APP_MAX_BYTES));
const appSummary = Schema.String.check(Schema.isMaxLength(280));

export const PavraSpaceKind = Schema.Literals(["markdown", "interactive"]);
export type PavraSpaceKind = typeof PavraSpaceKind.Type;

export const PavraSpaceAppVersion = Schema.Struct({
  version: PositiveInt,
  html: appHtml,
  summary: Schema.optionalKey(appSummary),
  updatedAt: IsoDateTime,
  restoredFrom: Schema.NullOr(PositiveInt),
});
export type PavraSpaceAppVersion = typeof PavraSpaceAppVersion.Type;

export const PavraSpaceAppProposal = Schema.Struct({
  messageId: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  html: appHtml,
  summary: Schema.optionalKey(appSummary),
  updatedAt: IsoDateTime,
});
export type PavraSpaceAppProposal = typeof PavraSpaceAppProposal.Type;

export const PavraSpaceHostGoal = Schema.Struct({
  id: uuid,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  completed: Schema.Boolean,
  progress: Schema.optionalKey(Schema.Literals(["onTrack", "atRisk", "behind"])),
  reminderDue: Schema.optionalKey(Schema.Boolean),
});
export type PavraSpaceHostGoal = typeof PavraSpaceHostGoal.Type;

export const PavraSpaceHostTask = Schema.Struct({
  id: key64,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  status: Schema.String.check(Schema.isMaxLength(32)),
  machine: Schema.String.check(Schema.isMaxLength(120)),
  workerName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type PavraSpaceHostTask = typeof PavraSpaceHostTask.Type;

export const PavraSpaceHostContext = Schema.Struct({
  space: Schema.Struct({
    id: uuid,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    kind: PavraSpaceKind,
    version: NonNegativeInt,
  }),
  goals: Schema.Array(PavraSpaceHostGoal).check(Schema.isMaxLength(12)),
  tasks: Schema.Array(PavraSpaceHostTask).check(Schema.isMaxLength(12)),
});
export type PavraSpaceHostContext = typeof PavraSpaceHostContext.Type;

export const PavraSpaceStateRecord = Schema.Record(Schema.String, Schema.Unknown);
export type PavraSpaceStateRecord = typeof PavraSpaceStateRecord.Type;

export const PavraSpaceAppSnapshot = Schema.Struct({
  spaceId: uuid,
  revision: key64,
  mode: PavraSpaceKind,
  editorThreadId: Schema.NullOr(ThreadId),
  editorArchived: Schema.Boolean,
  proposal: Schema.NullOr(PavraSpaceAppProposal),
  versions: Schema.Array(PavraSpaceAppVersion).check(Schema.isMaxLength(PAVRA_SPACE_APP_HISTORY)),
  linkedGoalIds: Schema.Array(uuid).check(Schema.isMaxLength(PAVRA_SPACE_APP_LINKED_GOALS_MAX)),
  state: PavraSpaceStateRecord,
  context: PavraSpaceHostContext,
});
export type PavraSpaceAppSnapshot = typeof PavraSpaceAppSnapshot.Type;

export const PavraSpaceAppChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("publishApp"),
    html: appHtml,
    summary: Schema.optionalKey(appSummary),
  }),
  Schema.Struct({
    action: Schema.Literal("restoreApp"),
    version: PositiveInt,
  }),
  Schema.Struct({
    action: Schema.Literal("dismissAppProposal"),
  }),
  Schema.Struct({
    action: Schema.Literal("clearApp"),
  }),
  Schema.Struct({
    action: Schema.Literal("setLinkedGoals"),
    goalIds: Schema.Array(uuid).check(Schema.isMaxLength(PAVRA_SPACE_APP_LINKED_GOALS_MAX)),
  }),
  Schema.Struct({
    action: Schema.Literal("setState"),
    state: PavraSpaceStateRecord,
  }),
  Schema.Struct({
    action: Schema.Literal("patchState"),
    patch: PavraSpaceStateRecord,
  }),
]);
export type PavraSpaceAppChange = typeof PavraSpaceAppChange.Type;

export const PavraSpaceAppUpdate = Schema.Struct({
  threadId: ThreadId,
  spaceId: uuid,
  revision: Schema.optionalKey(key64),
  change: PavraSpaceAppChange,
});
export type PavraSpaceAppUpdate = typeof PavraSpaceAppUpdate.Type;

export const PavraGetSpaceContextInput = Schema.Struct({
  threadId: ThreadId,
  spaceId: uuid,
});
export type PavraGetSpaceContextInput = typeof PavraGetSpaceContextInput.Type;

export const PavraSpaceProposalStatus = Schema.Literals([
  "proposed",
  "building",
  "ready",
  "failed",
  "dismissed",
]);
export type PavraSpaceProposalStatus = typeof PavraSpaceProposalStatus.Type;

export const PavraSpaceProposal = Schema.Struct({
  proposalId: key64,
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  originThreadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  description: Schema.String.check(Schema.isMaxLength(500)),
  kind: PavraSpaceKind,
  planPrompt: Schema.String.check(Schema.isMaxLength(4000)),
  linkedGoalIds: Schema.optionalKey(
    Schema.Array(uuid).check(Schema.isMaxLength(PAVRA_SPACE_APP_LINKED_GOALS_MAX)),
  ),
  status: PavraSpaceProposalStatus,
  spaceId: Schema.optionalKey(uuid),
  editorThreadId: Schema.optionalKey(ThreadId),
  error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PavraSpaceProposal = typeof PavraSpaceProposal.Type;

export const PavraSpaceProposalsSnapshot = Schema.Struct({
  threadId: ThreadId,
  revision: key64,
  proposals: Schema.Array(PavraSpaceProposal).check(Schema.isMaxLength(PAVRA_SPACE_PROPOSALS_MAX)),
});
export type PavraSpaceProposalsSnapshot = typeof PavraSpaceProposalsSnapshot.Type;

export const PavraBuildSpaceProposalInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: key64,
});
export type PavraBuildSpaceProposalInput = typeof PavraBuildSpaceProposalInput.Type;

export const PavraDismissSpaceProposalInput = Schema.Struct({
  threadId: ThreadId,
  proposalId: key64,
});
export type PavraDismissSpaceProposalInput = typeof PavraDismissSpaceProposalInput.Type;
