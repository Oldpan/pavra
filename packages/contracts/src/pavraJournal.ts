import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PAVRA_BRIEF_FEEDBACK_MAX,
  PAVRA_BRIEF_FOCUS_CHARS,
  PAVRA_BRIEF_FOCUS_PATTERN,
  PAVRA_BRIEF_READ_BATCH_MAX,
  PAVRA_BRIEF_READ_MAX,
  PAVRA_BRIEF_SIGNALS_MAX,
} from "./briefing.ts";
import { PavraSource } from "./pavraWorkspace.ts";

export {
  PAVRA_BRIEF_FEEDBACK_MAX,
  PAVRA_BRIEF_FOCUS_CHARS,
  PAVRA_BRIEF_LATER_MS,
  PAVRA_BRIEF_READ_BATCH_MAX,
  PAVRA_BRIEF_READ_MAX,
  PAVRA_BRIEF_SIGNALS_MAX,
  activeFeedbackKind,
  buildBriefSignal,
  dedupeBriefIdeas,
  isUrgentBriefItem,
  matchesBriefFocus,
  matchesBriefSignal,
  normalizeBriefFocus,
  parseBriefFocusTerms,
  rankBriefItems,
  type RankBriefInput,
  type RankedBriefItems,
} from "./briefing.ts";

// Separate from workspace v1. A journal projection belongs to exactly one conversation.
// Shared memory deliberately has neither a source identifier nor the original text.
export const PAVRA_TOPIC_REFRESH_MS = 15 * 60_000;
export const PAVRA_TOPIC_CHARS = 80;
export const PAVRA_TOPICS_MAX = 8;
export const PAVRA_SUMMARY_CHARS = 280;
export const PAVRA_FEED_BRIEF_CHARS = 2_000;
export const PAVRA_TOPIC_PATTERN =
  /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+$/u;
const id = Schema.String.check(Schema.isUUID());
const key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const summary = TrimmedNonEmptyString.check(Schema.isMaxLength(PAVRA_SUMMARY_CHARS));
const topic = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PAVRA_TOPIC_CHARS),
  Schema.isPattern(PAVRA_TOPIC_PATTERN),
);
const minute = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 }));
export const PavraJournalPreferences = Schema.Struct({
  autoNotes: Schema.Boolean,
  autoBriefs: Schema.Boolean,
  importantReminders: Schema.Boolean,
  // Local wall time on the reading device. Equal values disable the quiet window.
  quietFrom: minute,
  quietUntil: minute,
});
export type PavraJournalPreferences = typeof PavraJournalPreferences.Type;

export const PavraJournalReaderLink = Schema.Literals(["goal", "brief", "taste", "topic"]);
export type PavraJournalReaderLink = typeof PavraJournalReaderLink.Type;

export const PavraJournalStakeType = Schema.Literals(["inform", "decide", "act", "watch"]);
export type PavraJournalStakeType = typeof PavraJournalStakeType.Type;

export const PavraJournalVerifiedSource = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  url: Schema.String.check(Schema.isPattern(/^https:\/\//u), Schema.isMaxLength(2048)),
  publisher: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
});
export type PavraJournalVerifiedSource = typeof PavraJournalVerifiedSource.Type;

export const PavraIdeaDomain = Schema.Literals([
  "work",
  "learning",
  "life",
  "automation",
  "research",
  "projects",
]);
export type PavraIdeaDomain = typeof PavraIdeaDomain.Type;

export const PavraIdeaLane = Schema.Literals(["explore", "exploit", "stretch"]);
export type PavraIdeaLane = typeof PavraIdeaLane.Type;

export const PavraIdeaScores = Schema.Struct({
  relevance: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  novelty: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  feasibility: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  value: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  composite: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
});
export type PavraIdeaScores = typeof PavraIdeaScores.Type;

export const PavraIdeaExecutionTarget = Schema.Literals(["side_chat", "goal", "space"]);
export type PavraIdeaExecutionTarget = typeof PavraIdeaExecutionTarget.Type;

export const PavraIdeaActionPlan = Schema.Struct({
  target: PavraIdeaExecutionTarget,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  spaceId: Schema.optionalKey(id),
});
export type PavraIdeaActionPlan = typeof PavraIdeaActionPlan.Type;

export const PavraIdeaBuildStatus = Schema.Literals(["pending", "in_progress", "ready", "failed"]);
export type PavraIdeaBuildStatus = typeof PavraIdeaBuildStatus.Type;

export const PavraIdeaResultRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("side_chat"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    kind: Schema.Literal("goal"),
    goalId: id,
  }),
  Schema.Struct({
    kind: Schema.Literal("space"),
    spaceId: id,
    editorThreadId: Schema.optionalKey(ThreadId),
  }),
]);
export type PavraIdeaResultRef = typeof PavraIdeaResultRef.Type;

export const PavraJournalItem = Schema.Struct({
  id: key,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  detail: Schema.String.check(Schema.isMaxLength(500)),
  updatedAt: IsoDateTime,
  reason: Schema.Literals([
    "conversation",
    "saved",
    "waiting",
    "failed",
    "report",
    "topic",
    "followUp",
    "decision",
  ]),
  source: Schema.Union([
    PavraSource,
    Schema.Struct({
      kind: Schema.Literal("news"),
      topicId: id,
      url: Schema.String.check(Schema.isPattern(/^https:\/\//u), Schema.isMaxLength(2048)),
      publisher: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
      publishedAt: IsoDateTime,
    }),
  ]),
  // Additive Muse 16.1 Feed & Ideas projection fields (omitted on disk / 2.16.0-safe).
  kicker: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  category: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  emoji: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
  whyDidISeeThis: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  actBy: Schema.optionalKey(IsoDateTime),
  loved: Schema.optionalKey(Schema.Boolean),
  origin: Schema.optionalKey(
    Schema.Literals(["onboarding", "edition", "conversation", "news", "task"]),
  ),
  editionKind: Schema.optionalKey(Schema.Literals(["morning", "midday", "evening", "adhoc"])),
  domain: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  lane: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  featured: Schema.optionalKey(Schema.Boolean),
  collectionTitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  collectionSubtitle: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  activationStatus: Schema.optionalKey(Schema.Literals(["idle", "activated", "dismissed"])),
  // Additive Phase 2B web-researched Feed & executable Ideas fields (omitted on disk / v2.18.1-safe).
  readerLink: Schema.optionalKey(PavraJournalReaderLink),
  stakeType: Schema.optionalKey(PavraJournalStakeType),
  sources: Schema.optionalKey(
    Schema.Array(PavraJournalVerifiedSource).check(Schema.isMaxLength(6)),
  ),
  scores: Schema.optionalKey(PavraIdeaScores),
  actionPlan: Schema.optionalKey(PavraIdeaActionPlan),
  buildStatus: Schema.optionalKey(PavraIdeaBuildStatus),
  resultRef: Schema.optionalKey(PavraIdeaResultRef),
  buildError: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
});
export type PavraJournalItem = typeof PavraJournalItem.Type;

export const PavraIdeaFeedbackReason = Schema.Literals([
  "not_relevant",
  "too_repetitive",
  "too_specific",
  "dont_like",
  "just_hide",
]);
export type PavraIdeaFeedbackReason = typeof PavraIdeaFeedbackReason.Type;

export const PavraHeartbeatStatus = Schema.Literals([
  "idle",
  "quiet",
  "actionable",
  "paused",
  "skipped",
  "error",
]);
export type PavraHeartbeatStatus = typeof PavraHeartbeatStatus.Type;

export const PavraProactiveChangeEntry = Schema.Struct({
  at: IsoDateTime,
  summary: Schema.String.check(Schema.isMaxLength(200)),
});
export type PavraProactiveChangeEntry = typeof PavraProactiveChangeEntry.Type;

export const PavraProactiveBudget = Schema.Struct({
  dailyEditionsUsed: NonNegativeInt,
  dailyEditionsMax: NonNegativeInt,
  urgentEditionsMax: NonNegativeInt,
  quietHoursLabel: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  lastEditionAt: Schema.NullOr(IsoDateTime),
  // Additive Phase 2A heartbeat & proactive outreach telemetry (omitted on older 2.18.1 hosts).
  heartbeatStatus: Schema.optionalKey(PavraHeartbeatStatus),
  heartbeatLastRunAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  heartbeatNextRunAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  heartbeatIntervalMinutes: Schema.optionalKey(NonNegativeInt),
  heartbeatChecklistCount: Schema.optionalKey(NonNegativeInt),
  heartbeatLastSummary: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(280))),
  ),
  outreachLastAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  outreachLastDecision: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  recentOutreachChanges: Schema.optionalKey(
    Schema.Array(PavraProactiveChangeEntry).check(Schema.isMaxLength(10)),
  ),
});
export type PavraProactiveBudget = typeof PavraProactiveBudget.Type;
const briefFocus = Schema.String.check(
  Schema.isMaxLength(PAVRA_BRIEF_FOCUS_CHARS),
  Schema.isPattern(PAVRA_BRIEF_FOCUS_PATTERN),
);
export const PavraBriefFeedbackKind = Schema.Literals([
  "later",
  "hide",
  "irrelevant",
  "repetitive",
]);
export type PavraBriefFeedbackKind = typeof PavraBriefFeedbackKind.Type;
export const PavraBriefFeedbackActionKind = Schema.Literals([
  "later",
  "hide",
  "irrelevant",
  "repetitive",
  "undo",
]);
export type PavraBriefFeedbackActionKind = typeof PavraBriefFeedbackActionKind.Type;
export const PavraBriefFeedback = Schema.Struct({
  itemId: key,
  kind: PavraBriefFeedbackKind,
  until: Schema.NullOr(IsoDateTime),
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type PavraBriefFeedback = typeof PavraBriefFeedback.Type;
export const PavraBriefSignal = Schema.Struct({
  itemId: key,
  kind: Schema.Literals(["irrelevant", "repetitive"]),
  sourceKind: Schema.Literals(["message", "task", "news"]),
  reason: PavraJournalItem.fields.reason,
  topicId: Schema.optionalKey(id),
  publisher: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  taskId: Schema.optionalKey(key),
  messageId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  terms: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(32))).check(
    Schema.isMaxLength(8),
  ),
  sanitizedV2: Schema.optionalKey(Schema.Literal(true)),
  updatedAt: IsoDateTime,
});
export type PavraBriefSignal = typeof PavraBriefSignal.Type;
export const PavraJournalBriefing = Schema.Struct({
  focus: briefFocus,
  read: Schema.Array(key).check(Schema.isMaxLength(PAVRA_BRIEF_READ_MAX)),
  feedback: Schema.Array(PavraBriefFeedback).check(Schema.isMaxLength(PAVRA_BRIEF_FEEDBACK_MAX)),
  signals: Schema.optionalKey(
    Schema.Array(PavraBriefSignal).check(Schema.isMaxLength(PAVRA_BRIEF_SIGNALS_MAX)),
  ),
  updatedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type PavraJournalBriefing = typeof PavraJournalBriefing.Type;
export const PavraJournalNote = Schema.Struct({
  id: key,
  summary,
  source: PavraSource,
  updatedAt: IsoDateTime,
});
export type PavraJournalNote = typeof PavraJournalNote.Type;
export const PavraFeedBriefResult = Schema.Literals([
  "updated",
  "no_new_signal",
  "paused",
  "auto_briefs_off",
  "cooldown",
  "unavailable",
  "error",
]);
export type PavraFeedBriefResult = typeof PavraFeedBriefResult.Type;

export const PavraFeedBrief = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(PAVRA_FEED_BRIEF_CHARS)),
  updatedAt: Schema.NullOr(IsoDateTime),
  lastGeneratedAt: Schema.NullOr(IsoDateTime),
  generating: Schema.Boolean,
  lastResult: Schema.optionalKey(Schema.NullOr(PavraFeedBriefResult)),
  cooldownUntil: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type PavraFeedBrief = typeof PavraFeedBrief.Type;

export const PavraJournal = Schema.Struct({
  threadId: ThreadId,
  revision: key,
  preferences: PavraJournalPreferences,
  notes: Schema.Array(PavraJournalNote).check(Schema.isMaxLength(40)),
  shared: Schema.Array(Schema.Struct({ id, summary, updatedAt: IsoDateTime })).check(
    Schema.isMaxLength(40),
  ),
  topics: Schema.Array(
    Schema.Struct({
      id,
      query: topic,
      enabled: Schema.Boolean,
      refreshing: Schema.optionalKey(Schema.Literal(true)),
      lastCheckedAt: Schema.NullOr(IsoDateTime),
      failed: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(PAVRA_TOPICS_MAX)),
  feed: Schema.Array(PavraJournalItem).check(Schema.isMaxLength(24)),
  ideas: Schema.Array(PavraJournalItem).check(Schema.isMaxLength(12)),
  // Optional user-defined Feed ordering (custom-ordered IDs preserved below fresh arrivals).
  feedOrder: Schema.optionalKey(Schema.Array(key).check(Schema.isMaxLength(48))),
  // Only ids of still relevant, unacknowledged items in this conversation's feed.
  reminders: Schema.Array(key).check(Schema.isMaxLength(24)),
  briefing: Schema.optionalKey(PavraJournalBriefing),
  feedBrief: Schema.optionalKey(PavraFeedBrief),
  proactiveBudget: Schema.optionalKey(PavraProactiveBudget),
});
export type PavraJournal = typeof PavraJournal.Type;
export const PavraJournalChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("preferences"), preferences: PavraJournalPreferences }),
  Schema.Struct({ action: Schema.Literal("share"), noteId: key, summary }),
  Schema.Struct({ action: Schema.Literal("forget"), noteId: key }),
  Schema.Struct({ action: Schema.Literal("unshare"), id }),
  Schema.Struct({ action: Schema.Literal("dismiss"), itemId: key }),
  Schema.Struct({ action: Schema.Literal("acknowledge"), itemId: key }),
  Schema.Struct({ action: Schema.Literal("addTopic"), query: topic }),
  Schema.Struct({ action: Schema.Literal("enableTopic"), id, enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("removeTopic"), id }),
  Schema.Struct({ action: Schema.Literal("refreshTopic"), id }),
  Schema.Struct({ action: Schema.Literal("briefFocus"), focus: briefFocus }),
  Schema.Struct({
    action: Schema.Literal("briefRead"),
    itemIds: Schema.Array(key).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(PAVRA_BRIEF_READ_BATCH_MAX),
    ),
    read: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("briefFeedback"),
    itemId: key,
    kind: PavraBriefFeedbackActionKind,
  }),
  Schema.Struct({
    action: Schema.Literal("setFeedBrief"),
    text: Schema.String.check(Schema.isMaxLength(PAVRA_FEED_BRIEF_CHARS)),
  }),
  Schema.Struct({
    action: Schema.Literal("regenerateFeed"),
  }),
  Schema.Struct({
    action: Schema.Literal("visitFeed"),
  }),
  Schema.Struct({
    action: Schema.Literal("feedReaction"),
    itemId: key,
    reaction: Schema.Literals(["love", "none"]),
  }),
  Schema.Struct({
    action: Schema.Literal("deleteFeedItem"),
    itemId: key,
  }),
  Schema.Struct({
    action: Schema.Literal("reorderFeed"),
    itemIds: Schema.Array(key).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
  }),
  Schema.Struct({
    action: Schema.Literal("ideaFeedback"),
    itemId: key,
    reason: PavraIdeaFeedbackReason,
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.Struct({
    action: Schema.Literal("activateIdea"),
    itemId: key,
    target: Schema.Literals(["chat", "goal", "space"]),
  }),
  Schema.Struct({
    action: Schema.Literal("executeIdea"),
    itemId: key,
    target: Schema.optionalKey(PavraIdeaExecutionTarget),
  }),
  Schema.Struct({
    action: Schema.Literal("resetIdeas"),
  }),
  Schema.Struct({
    action: Schema.Literal("checkHeartbeatNow"),
  }),
]);
export type PavraJournalChange = typeof PavraJournalChange.Type;
export const PavraJournalUpdate = Schema.Struct({
  threadId: ThreadId,
  revision: key,
  change: PavraJournalChange,
});
export type PavraJournalUpdate = typeof PavraJournalUpdate.Type;

// A bounded, declarative page. Clients interpret headings, checklists and choices as native
// controls and render everything else as text. No remote resources or executable markup.
export const PAVRA_PAGE_CHARS = 6_000;
export const PAVRA_PAGE_HISTORY = 12;
const content = TrimmedNonEmptyString.check(Schema.isMaxLength(PAVRA_PAGE_CHARS));
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const PavraSpacePage = Schema.Struct({
  spaceId: id,
  revision: key,
  editorThreadId: Schema.NullOr(ThreadId),
  editorArchived: Schema.Boolean,
  proposal: Schema.NullOr(
    Schema.Struct({
      content,
      messageId: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
      updatedAt: IsoDateTime,
    }),
  ),
  // Newest first. Restoring creates a fresh version without destroying later edits.
  versions: Schema.Array(
    Schema.Struct({
      version,
      content,
      updatedAt: IsoDateTime,
      restoredFrom: Schema.NullOr(version),
    }),
  ).check(Schema.isMaxLength(PAVRA_PAGE_HISTORY)),
});
export type PavraSpacePage = typeof PavraSpacePage.Type;
export const PavraSpacePageChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("openEditor") }),
  Schema.Struct({
    action: Schema.Literal("toggle"),
    row: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(PAVRA_PAGE_CHARS)),
  }),
  Schema.Struct({ action: Schema.Literal("publish"), content }),
  Schema.Struct({ action: Schema.Literal("dismissProposal") }),
  Schema.Struct({ action: Schema.Literal("restore"), version }),
]);
export type PavraSpacePageChange = typeof PavraSpacePageChange.Type;
export const PavraSpacePageUpdate = Schema.Struct({
  threadId: ThreadId,
  spaceId: id,
  revision: key,
  change: PavraSpacePageChange,
});
export type PavraSpacePageUpdate = typeof PavraSpacePageUpdate.Type;
