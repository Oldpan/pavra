import {
  PAVRA_BRIEF_FEEDBACK_MAX,
  PAVRA_BRIEF_LATER_MS,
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
  type PavraBriefFeedback,
  type PavraBriefSignal,
  type PavraJournalBriefing,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import * as DateTime from "effect/DateTime";
import { isSensitivePersonalClause } from "./journalDigest.ts";
import type { Conversation } from "./journalStore.ts";

type StoredBriefing = NonNullable<Conversation["briefing"]>;
export type BriefingChange = Extract<
  PavraJournalChange,
  { action: "briefFocus" | "briefRead" | "briefFeedback" }
>;

interface NormalizedBriefing {
  readonly focus: string;
  readonly read: readonly string[];
  readonly feedback: readonly PavraBriefFeedback[];
  readonly signals: readonly PavraBriefSignal[];
  readonly updatedAt: string | null;
}

function readBriefing(local: Conversation): NormalizedBriefing {
  return {
    focus: local.briefing?.focus ?? "",
    read: local.briefing?.read ?? [],
    feedback: local.briefing?.feedback ?? [],
    signals: local.briefing?.signals ?? [],
    updatedAt: local.briefing?.updatedAt ?? null,
  };
}

function toStoredBriefing(state: NormalizedBriefing): StoredBriefing {
  return {
    focus: state.focus,
    read: state.read.slice(0, PAVRA_BRIEF_READ_MAX),
    feedback: state.feedback.slice(0, PAVRA_BRIEF_FEEDBACK_MAX),
    ...(state.signals.length ? { signals: state.signals.slice(0, PAVRA_BRIEF_SIGNALS_MAX) } : {}),
    ...(state.updatedAt !== null ? { updatedAt: state.updatedAt } : {}),
  };
}

function pruneExpiredLater(
  feedback: readonly PavraBriefFeedback[],
  nowMs: number,
): readonly PavraBriefFeedback[] {
  if (!Number.isFinite(nowMs)) return feedback;
  return feedback.filter((entry) => activeFeedbackKind(entry, nowMs) !== null);
}

export function validStoredBriefing(data: Conversation): boolean {
  const briefing = data.briefing;
  if (!briefing) return true;
  if (normalizeBriefFocus(briefing.focus) === null) return false;
  if (new Set(briefing.read).size !== briefing.read.length) return false;
  if (new Set(briefing.feedback.map((entry) => entry.itemId)).size !== briefing.feedback.length)
    return false;
  for (const entry of briefing.feedback) {
    if (entry.kind === "later") {
      if (!entry.until || !Number.isFinite(Date.parse(entry.until))) return false;
    } else if (entry.until !== null) {
      return false;
    }
  }
  if (briefing.signals) {
    if (new Set(briefing.signals.map((signal) => signal.itemId)).size !== briefing.signals.length)
      return false;
    for (const signal of briefing.signals) {
      if (
        signal.sourceKind === "news" &&
        (!signal.topicId || !data.topics.some((t) => t.id === signal.topicId && t.enabled))
      )
        return false;
    }
  }
  return true;
}

export function projectBriefing(
  local: Conversation,
  projectedVisibleIds?: ReadonlySet<string>,
): PavraJournalBriefing {
  const visibleIds =
    projectedVisibleIds ?? new Set([...local.feed, ...local.ideas].map((item) => item.id));
  const enabledTopics = new Set(
    local.topics.filter((topic) => topic.enabled).map((topic) => topic.id),
  );
  const raw = local.briefing;
  const signals = (raw?.signals ?? []).filter(
    (signal) =>
      signal.sourceKind !== "news" ||
      (signal.topicId !== undefined && enabledTopics.has(signal.topicId)),
  );
  return {
    focus: raw?.focus ?? "",
    read: (raw?.read ?? []).filter((itemId) => visibleIds.has(itemId)),
    feedback: (raw?.feedback ?? []).filter((entry) => visibleIds.has(entry.itemId)),
    ...(signals.length ? { signals } : {}),
    ...(raw?.updatedAt !== undefined ? { updatedAt: raw.updatedAt } : {}),
  };
}

export function activeLaterIds(
  briefing: Conversation["briefing"],
  nowMs: number,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (!briefing) return out;
  for (const entry of briefing.feedback) {
    if (activeFeedbackKind(entry, nowMs) === "later") out.add(entry.itemId);
  }
  return out;
}

export function pruneBriefing(
  briefing: Conversation["briefing"],
  options: {
    readonly removeItemIds?: ReadonlySet<string>;
    readonly removeTopicId?: string;
    readonly nowMs?: number;
  },
): Conversation["briefing"] {
  if (!briefing) return undefined;
  const { removeItemIds, removeTopicId, nowMs } = options;
  const read = removeItemIds ? briefing.read.filter((id) => !removeItemIds.has(id)) : briefing.read;
  let feedback = removeItemIds
    ? briefing.feedback.filter((entry) => !removeItemIds.has(entry.itemId))
    : briefing.feedback;
  if (nowMs !== undefined) feedback = pruneExpiredLater(feedback, nowMs);
  const signals = (briefing.signals ?? []).filter((signal) => {
    if (removeItemIds?.has(signal.itemId)) return false;
    if (
      removeTopicId !== undefined &&
      signal.sourceKind === "news" &&
      signal.topicId === removeTopicId
    )
      return false;
    return true;
  });
  const sameRead = read.length === briefing.read.length;
  const sameFeedback = feedback.length === briefing.feedback.length;
  const sameSignals = signals.length === (briefing.signals?.length ?? 0);
  if (sameRead && sameFeedback && sameSignals) return briefing;
  return toStoredBriefing({
    focus: briefing.focus,
    read,
    feedback,
    signals,
    updatedAt: briefing.updatedAt ?? null,
  });
}

export function applyBriefChange(
  local: Conversation,
  visible: Conversation,
  change: BriefingChange,
  now: string,
): Conversation | "unchanged" | null {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) return null;
  const current = readBriefing(local);
  const commit = (next: NormalizedBriefing): Conversation => ({
    ...local,
    sequence: local.sequence + 1,
    briefing: toStoredBriefing({
      ...next,
      feedback: pruneExpiredLater(next.feedback, nowMs),
      updatedAt: now,
    }),
  });

  switch (change.action) {
    case "briefFocus": {
      const focus = normalizeBriefFocus(change.focus);
      if (focus === null) return null;
      if (current.focus === focus) return "unchanged";
      return commit({ ...current, focus });
    }
    case "briefRead": {
      if (!change.itemIds.length) return null;
      const visibleIds = new Set([...visible.feed, ...visible.ideas].map((item) => item.id));
      const existing = new Set(current.read);
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const itemId of change.itemIds) {
        if (seen.has(itemId)) continue;
        seen.add(itemId);
        deduped.push(itemId);
      }
      if (change.read) {
        const targets = deduped.filter((itemId) => visibleIds.has(itemId));
        if (!targets.length) return null;
        if (targets.every((itemId) => existing.has(itemId))) return "unchanged";
        const targetSet = new Set(targets);
        const read = [...targets, ...current.read.filter((itemId) => !targetSet.has(itemId))].slice(
          0,
          PAVRA_BRIEF_READ_MAX,
        );
        return commit({ ...current, read });
      }
      const targets = deduped.filter((itemId) => visibleIds.has(itemId) || existing.has(itemId));
      if (!targets.length) return null;
      const targetSet = new Set(targets);
      const read = current.read.filter((itemId) => !targetSet.has(itemId));
      if (read.length === current.read.length) return "unchanged";
      return commit({ ...current, read });
    }
    case "briefFeedback": {
      const item =
        visible.feed.find((row) => row.id === change.itemId) ??
        visible.ideas.find((row) => row.id === change.itemId);
      const existingEntry = current.feedback.find((entry) => entry.itemId === change.itemId);
      const existingSignal = current.signals.find((signal) => signal.itemId === change.itemId);

      if (change.kind === "undo") {
        if (!item && !existingEntry && !existingSignal) return null;
        if (!existingEntry && !existingSignal) return "unchanged";
        return commit({
          ...current,
          feedback: current.feedback.filter((entry) => entry.itemId !== change.itemId),
          signals: current.signals.filter((signal) => signal.itemId !== change.itemId),
        });
      }

      if (!item) return null;
      const until =
        change.kind === "later"
          ? DateTime.formatIso(DateTime.makeUnsafe(nowMs + PAVRA_BRIEF_LATER_MS))
          : null;
      const isNegativeSignal = change.kind === "irrelevant" || change.kind === "repetitive";

      if (
        change.kind !== "later" &&
        existingEntry?.kind === change.kind &&
        existingEntry.until === null &&
        (isNegativeSignal ? existingSignal?.kind === change.kind : !existingSignal)
      )
        return "unchanged";
      if (
        change.kind === "later" &&
        existingEntry?.kind === "later" &&
        existingEntry.until === until
      )
        return "unchanged";

      const nextEntry: PavraBriefFeedback = {
        itemId: item.id,
        kind: change.kind,
        until,
        updatedAt: now,
      };
      const nextFeedback = [
        nextEntry,
        ...pruneExpiredLater(current.feedback, nowMs).filter((entry) => entry.itemId !== item.id),
      ].slice(0, PAVRA_BRIEF_FEEDBACK_MAX);

      const withoutOldSignal = current.signals.filter((signal) => signal.itemId !== item.id);
      const topicId = item.source.kind === "news" ? item.source.topicId : undefined;
      const topicQuery =
        topicId !== undefined
          ? local.topics.find((topic) => topic.id === topicId && topic.enabled)?.query
          : undefined;
      const rawSignal = isNegativeSignal
        ? buildBriefSignal(item, change.kind, now, topicQuery)
        : null;
      const signalSources = [
        item.title,
        item.detail,
        topicQuery ?? "",
        [item.title, item.detail, topicQuery ?? ""].filter(Boolean).join("\n"),
      ];
      const safeSignal = rawSignal
        ? signalSources.some((part) => part.trim().length > 0 && isSensitivePersonalClause(part))
          ? { ...rawSignal, terms: [], sanitizedV2: true as const }
          : { ...rawSignal, sanitizedV2: true as const }
        : null;
      const nextSignals = safeSignal
        ? [safeSignal, ...withoutOldSignal].slice(0, PAVRA_BRIEF_SIGNALS_MAX)
        : withoutOldSignal;

      return commit({ ...current, feedback: nextFeedback, signals: nextSignals });
    }
  }
}

export interface MergeBriefOptions {
  readonly briefing?: Conversation["briefing"];
  readonly topics?: Conversation["topics"];
  readonly nowMs?: number;
  readonly dedupeIdeas?: boolean;
}

export function mergeBriefItems(
  incoming: readonly PavraJournalItem[],
  existing: readonly PavraJournalItem[],
  ignored: readonly string[],
  limit: number,
  priority?: ReadonlySet<string>,
  options?: MergeBriefOptions,
): readonly PavraJournalItem[] {
  const seen = new Set(ignored);
  const rows = [...incoming, ...existing].filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });

  const briefing = options?.briefing;
  const nowMs = options?.nowMs ?? Number.NaN;
  const feedbackMap = new Map<string, PavraBriefFeedback>();
  if (briefing) {
    for (const entry of briefing.feedback) {
      if (!feedbackMap.has(entry.itemId)) feedbackMap.set(entry.itemId, entry);
    }
  }
  const topicQueries = new Map<string, string>();
  for (const topic of options?.topics ?? []) {
    if (topic.enabled) topicQueries.set(topic.id, topic.query);
  }
  const focusTerms = briefing ? parseBriefFocusTerms(briefing.focus) : [];
  const signals = (briefing?.signals ?? []).filter(
    (signal) =>
      signal.sourceKind !== "news" ||
      (signal.topicId !== undefined && topicQueries.has(signal.topicId)),
  );

  const statusOf = (item: PavraJournalItem): "active" | "later" | "hidden" => {
    const entry = feedbackMap.get(item.id);
    if (!entry) return "active";
    const kind = Number.isFinite(nowMs) ? activeFeedbackKind(entry, nowMs) : entry.kind;
    if (kind === "later") return "later";
    if (kind === "hide" || kind === "irrelevant" || kind === "repetitive") return "hidden";
    return "active";
  };

  const tierOf = (item: PavraJournalItem): number => {
    if (priority?.has(item.id)) return 0;
    const status = statusOf(item);
    if (status === "later") return 5;
    if (status === "hidden") return 6;
    if (isUrgentBriefItem(item)) return 1;
    const topicQuery =
      item.source.kind === "news" ? topicQueries.get(item.source.topicId) : undefined;
    const focused = matchesBriefFocus(item, focusTerms, topicQuery);
    const reduced = signals.some((signal) => matchesBriefSignal(item, signal, topicQuery));
    if (focused && !reduced) return 2;
    if (reduced && !focused) return 4;
    return 3;
  };

  const sorted = rows
    .map((item) => ({ item, tier: tierOf(item), updatedMs: Date.parse(item.updatedAt) || 0 }))
    .sort((a, b) => a.tier - b.tier || b.updatedMs - a.updatedMs)
    .map((entry) => entry.item);

  if (!options?.dedupeIdeas) return sorted.slice(0, limit);

  // Deduplicate active ideas while keeping snoozed/hidden items intact for recovery or undo.
  const active: PavraJournalItem[] = [];
  const deferred: PavraJournalItem[] = [];
  for (const item of sorted) {
    if (statusOf(item) === "active") active.push(item);
    else deferred.push(item);
  }
  return [...dedupeBriefIdeas(active), ...deferred].slice(0, limit);
}
