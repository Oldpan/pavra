import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  activeFeedbackKind,
  buildBriefSignal,
  dedupeBriefIdeas,
  parseBriefFocusTerms,
  rankBriefItems,
  type PavraBriefFeedbackKind,
  type PavraBriefSignal,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import * as DateTime from "effect/DateTime";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import type { PavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";

export interface BriefingView {
  readonly feed: readonly PavraJournalItem[];
  readonly ideas: readonly PavraJournalItem[];
  readonly unread: ReadonlySet<string>;
  readonly later: readonly PavraJournalItem[];
  readonly hidden: readonly PavraJournalItem[];
  readonly focused: ReadonlySet<string>;
  readonly reduced: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_VIEW: BriefingView = {
  feed: [],
  ideas: [],
  unread: EMPTY_SET,
  later: [],
  hidden: [],
  focused: EMPTY_SET,
  reduced: EMPTY_SET,
};

function validItems(
  items: readonly PavraJournalItem[],
  threadId: ThreadId,
  enabledTopics: ReadonlyMap<string, string>,
): readonly PavraJournalItem[] {
  const seen = new Set<string>();
  const out: PavraJournalItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    if (item.source.kind === "message") {
      if (item.source.threadId !== threadId && item.reason !== "saved") continue;
    } else if (item.source.kind === "news") {
      if (
        !enabledTopics.has(item.source.topicId) ||
        pavraNewsUrl(item.source.url) !== item.source.url
      )
        continue;
    }
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function applyCustomFeedOrder(
  items: readonly PavraJournalItem[],
  feedOrder: readonly string[] | undefined,
): readonly PavraJournalItem[] {
  if (!feedOrder || feedOrder.length === 0 || items.length <= 1) return items;
  const rank = new Map(feedOrder.map((id, idx) => [id, idx]));
  const fresh: PavraJournalItem[] = [];
  const ordered: PavraJournalItem[] = [];
  for (const item of items) {
    if (rank.has(item.id)) ordered.push(item);
    else fresh.push(item);
  }
  if (ordered.length <= 1) return [...fresh, ...ordered];
  ordered.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  // Newer arrivals not yet in the custom order stay above the user-ordered block.
  return [...fresh, ...ordered];
}

const BUILTIN_DEFAULT_WHY_CREATED = new Set([
  "Created because a background task is waiting on your input.",
  "Created because a background task hit an error and may need review.",
  "Created from a completed task report in this conversation.",
  "Created from an excerpt you saved across chats.",
  "Created from a decision or open question in your recent chat.",
  "Created as a concrete next step from recent activity.",
  "Created from a topic you chose to follow.",
  "Created from a recent highlight in this conversation.",
]);

export function isSyntheticJournalMessageSource(source: PavraJournalItem["source"]): boolean {
  return (
    source.kind === "message" &&
    (source.messageId.startsWith("pavra-starter:") || source.messageId.startsWith("pavra-edition:"))
  );
}

export function resolveJournalItemPresentation(
  item: PavraJournalItem,
  options: {
    readonly pcopy: PavraProactiveCopy;
    readonly fallbackWhy: string;
  },
): {
  readonly title: string;
  readonly detail: string;
  readonly kicker: string | null;
  readonly whyText: string;
  readonly syntheticSource: boolean;
} {
  const { pcopy, fallbackWhy } = options;
  const syntheticSource =
    item.origin === "onboarding" || isSyntheticJournalMessageSource(item.source);

  const rawKicker = item.kicker?.trim() ?? null;
  const localizedKicker = (() => {
    if (!rawKicker) return null;
    switch (rawKicker) {
      case "Needs input":
        return pcopy.kickerNeedsInput;
      case "Task issue":
        return pcopy.kickerTaskIssue;
      case "Task report":
        return pcopy.kickerTaskReport;
      case "Saved":
        return pcopy.kickerSaved;
      case "Decision":
        return pcopy.kickerDecision;
      case "Next step":
        return pcopy.kickerNextStep;
      case "Topic":
        return pcopy.kickerTopic;
      case "Highlight":
        return pcopy.kickerHighlight;
      default:
        return rawKicker;
    }
  })();

  if (item.origin === "onboarding" && item.source.kind === "message") {
    if (item.source.messageId === "pavra-starter:daily-brief") {
      return {
        title: pcopy.starterIdeaDailyBriefTitle,
        detail: pcopy.starterIdeaDailyBriefDetail,
        kicker: localizedKicker,
        whyText: pcopy.starterIdeaDailyBriefWhy,
        syntheticSource: true,
      };
    }
    if (item.source.messageId === "pavra-starter:first-goal") {
      return {
        title: pcopy.starterIdeaFirstGoalTitle,
        detail: pcopy.starterIdeaFirstGoalDetail,
        kicker: localizedKicker,
        whyText: pcopy.starterIdeaFirstGoalWhy,
        syntheticSource: true,
      };
    }
    if (item.source.messageId === "pavra-starter:living-space") {
      return {
        title: pcopy.starterIdeaLivingSpaceTitle,
        detail: pcopy.starterIdeaLivingSpaceDetail,
        kicker: localizedKicker,
        whyText: pcopy.starterIdeaLivingSpaceWhy,
        syntheticSource: true,
      };
    }
  }

  const rawWhy = item.whyDidISeeThis?.trim() ?? "";
  const isBuiltinDefaultWhy =
    rawWhy.length === 0 ||
    BUILTIN_DEFAULT_WHY_CREATED.has(rawWhy) ||
    /^Created from your followed topic via .+\.$/u.test(rawWhy);

  return {
    title: item.title,
    detail: item.detail,
    kicker: localizedKicker,
    whyText: isBuiltinDefaultWhy ? fallbackWhy : rawWhy,
    syntheticSource,
  };
}

/**
 * Reorders one item within a (potentially filtered) visible feed list while preserving the exact
 * relative slots of all non-filtered posts in `fullOrderedIds`.
 * Example: full `[A, B, C, D]`, visible unread `[A, C]`, move `C` before `A` -> `[C, B, A, D]`.
 */
export function mergeFilteredFeedReorder(
  fullOrderedIds: readonly string[],
  visibleIds: readonly string[],
  fromVisibleIndex: number,
  toVisibleIndex: number,
): readonly string[] {
  if (
    fromVisibleIndex < 0 ||
    toVisibleIndex < 0 ||
    fromVisibleIndex >= visibleIds.length ||
    toVisibleIndex >= visibleIds.length ||
    fromVisibleIndex === toVisibleIndex
  ) {
    return fullOrderedIds;
  }
  const reorderedVisible = [...visibleIds];
  const [moved] = reorderedVisible.splice(fromVisibleIndex, 1);
  if (!moved) return fullOrderedIds;
  reorderedVisible.splice(toVisibleIndex, 0, moved);

  const visibleSet = new Set(visibleIds);
  const full = [...fullOrderedIds];
  const slots: number[] = [];
  for (let i = 0; i < full.length; i += 1) {
    if (visibleSet.has(full[i]!)) slots.push(i);
  }
  if (slots.length !== reorderedVisible.length) {
    // Fallback: ensure every id from fullOrderedIds stays present.
    const rest = full.filter((id) => !visibleSet.has(id));
    return [...reorderedVisible, ...rest];
  }
  for (let i = 0; i < slots.length; i += 1) {
    full[slots[i]!] = reorderedVisible[i]!;
  }
  return full;
}

export function briefingForChat(
  journal: PavraJournal | null,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  expectedThreadId?: ThreadId,
): BriefingView {
  if (!journal || (expectedThreadId !== undefined && journal.threadId !== expectedThreadId)) {
    return EMPTY_VIEW;
  }

  const now = Number.isFinite(nowMs) ? nowMs : DateTime.toEpochMillis(DateTime.nowUnsafe());
  const enabledTopics = new Map<string, string>();
  for (const topic of journal.topics) {
    if (topic.enabled) enabledTopics.set(topic.id, topic.query);
  }

  const validFeed = validItems(journal.feed, journal.threadId, enabledTopics);
  const validIdeas = validItems(journal.ideas, journal.threadId, enabledTopics);
  const reminderIds = new Set(journal.reminders);

  const briefing = journal.briefing;
  if (!briefing) {
    const rankedFeed = rankBriefItems({
      items: validFeed,
      focusTerms: [],
      signals: [],
      topicQueries: enabledTopics,
      reminderIds,
    });
    const rankedIdeas = rankBriefItems({
      items: validIdeas,
      focusTerms: [],
      signals: [],
      topicQueries: enabledTopics,
    });
    return {
      feed: applyCustomFeedOrder(rankedFeed.items, journal.feedOrder),
      ideas: dedupeBriefIdeas(rankedIdeas.items),
      unread: EMPTY_SET,
      later: [],
      hidden: [],
      focused: EMPTY_SET,
      reduced: EMPTY_SET,
    };
  }

  const feedbackMap = new Map<
    string,
    {
      readonly kind: PavraBriefFeedbackKind;
      readonly until: string | null;
      readonly updatedAt?: string;
    }
  >();
  for (const entry of briefing.feedback) {
    if (feedbackMap.has(entry.itemId)) continue;
    const kind = activeFeedbackKind(entry, now);
    if (kind === null) continue;
    feedbackMap.set(entry.itemId, {
      kind,
      until: entry.until,
      ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
    });
  }

  const allById = new Map<string, PavraJournalItem>();
  for (const item of validFeed) allById.set(item.id, item);
  for (const item of validIdeas) {
    if (!allById.has(item.id)) allById.set(item.id, item);
  }

  const signals: PavraBriefSignal[] = [];
  const signalIds = new Set<string>();
  for (const signal of briefing.signals ?? []) {
    if (
      signal.sourceKind === "news" &&
      (signal.topicId === undefined || !enabledTopics.has(signal.topicId))
    )
      continue;
    if (signalIds.has(signal.itemId)) continue;
    signalIds.add(signal.itemId);
    signals.push(signal);
  }
  // Support minimal snapshots that populate feedback without precomputed server signals.
  for (const [itemId, fb] of feedbackMap) {
    if ((fb.kind !== "irrelevant" && fb.kind !== "repetitive") || signalIds.has(itemId)) continue;
    const sourceItem = allById.get(itemId);
    if (!sourceItem) continue;
    const topicQuery =
      sourceItem.source.kind === "news" ? enabledTopics.get(sourceItem.source.topicId) : undefined;
    signalIds.add(itemId);
    signals.push(
      buildBriefSignal(sourceItem, fb.kind, fb.updatedAt ?? sourceItem.updatedAt, topicQuery),
    );
  }

  const activeFeed: PavraJournalItem[] = [];
  const activeIdeas: PavraJournalItem[] = [];
  const laterSeen = new Set<string>();
  const hiddenSeen = new Set<string>();
  const laterRows: {
    readonly item: PavraJournalItem;
    readonly untilMs: number;
    readonly updatedMs: number;
  }[] = [];
  const hiddenRows: {
    readonly item: PavraJournalItem;
    readonly feedbackMs: number;
    readonly updatedMs: number;
  }[] = [];

  const classify = (item: PavraJournalItem, activeBucket: PavraJournalItem[]) => {
    const fb = feedbackMap.get(item.id);
    if (!fb) {
      activeBucket.push(item);
      return;
    }
    const updatedMs = Date.parse(item.updatedAt) || 0;
    if (fb.kind === "later") {
      if (laterSeen.has(item.id)) return;
      laterSeen.add(item.id);
      laterRows.push({ item, untilMs: fb.until ? Date.parse(fb.until) || 0 : 0, updatedMs });
      return;
    }
    if (hiddenSeen.has(item.id)) return;
    hiddenSeen.add(item.id);
    hiddenRows.push({
      item,
      feedbackMs: fb.updatedAt ? Date.parse(fb.updatedAt) || updatedMs : updatedMs,
      updatedMs,
    });
  };

  for (const item of validFeed) classify(item, activeFeed);
  for (const item of validIdeas) classify(item, activeIdeas);

  laterRows.sort(
    (a, b) =>
      a.untilMs - b.untilMs || b.updatedMs - a.updatedMs || a.item.id.localeCompare(b.item.id),
  );
  hiddenRows.sort(
    (a, b) =>
      b.feedbackMs - a.feedbackMs ||
      b.updatedMs - a.updatedMs ||
      a.item.id.localeCompare(b.item.id),
  );

  const focusTerms = parseBriefFocusTerms(briefing.focus);
  const rankedFeed = rankBriefItems({
    items: activeFeed,
    focusTerms,
    signals,
    topicQueries: enabledTopics,
    reminderIds,
  });
  const rankedIdeasRaw = rankBriefItems({
    items: activeIdeas,
    focusTerms,
    signals,
    topicQueries: enabledTopics,
  });
  const dedupedIdeas = dedupeBriefIdeas(rankedIdeasRaw.items);

  const readSet = new Set(briefing.read);
  const unread = new Set<string>();
  const focused = new Set<string>();
  const reduced = new Set<string>();

  for (const item of rankedFeed.items) {
    if (!readSet.has(item.id)) unread.add(item.id);
    if (rankedFeed.focused.has(item.id)) focused.add(item.id);
    if (rankedFeed.reduced.has(item.id)) reduced.add(item.id);
  }
  for (const item of dedupedIdeas) {
    if (!readSet.has(item.id)) unread.add(item.id);
    if (rankedIdeasRaw.focused.has(item.id)) focused.add(item.id);
    if (rankedIdeasRaw.reduced.has(item.id)) reduced.add(item.id);
  }

  const orderedFeed = applyCustomFeedOrder(rankedFeed.items, journal.feedOrder);

  return {
    feed: orderedFeed,
    ideas: dedupedIdeas,
    unread,
    later: laterRows.map((row) => row.item),
    hidden: hiddenRows.map((row) => row.item),
    focused,
    reduced,
  };
}
