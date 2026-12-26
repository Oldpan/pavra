import type { BriefingView } from "@t3tools/client-runtime/pavra/journal";
import { clipped, sourceKey } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_BRIEF_FOCUS_CHARS,
  PAVRA_BRIEF_READ_BATCH_MAX,
  activeFeedbackKind,
  isUrgentBriefItem,
  matchesBriefFocus,
  normalizeBriefFocus,
  parseBriefFocusTerms,
  type PavraBriefFeedbackActionKind,
  type PavraBriefFeedbackKind,
  type PavraJournal,
  type PavraJournalBriefing,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";

export const BRIEF_FILTERS = ["all", "unread", "later", "hidden"] as const;
export type BriefFilter = (typeof BRIEF_FILTERS)[number];

export const PAVRA_SPACE_DRAFT_TITLE_CHARS = 80;
export const PAVRA_WORK_DRAFT_CHARS = 2000;

const MAX_WHY_FOCUS_TERMS = 4;

export interface BriefTabBuckets {
  readonly all: readonly PavraJournalItem[];
  readonly unread: readonly PavraJournalItem[];
  readonly later: readonly PavraJournalItem[];
  readonly hidden: readonly PavraJournalItem[];
}

export interface BriefHighlight {
  readonly item: PavraJournalItem;
  readonly tab: "feed" | "ideas";
  readonly urgent: boolean;
  readonly focused: boolean;
}

export interface BriefSummary {
  readonly unreadFeedCount: number;
  readonly unreadIdeasCount: number;
  readonly unreadTotal: number;
  readonly unreadIds: readonly string[];
  readonly highlights: readonly BriefHighlight[];
  readonly hasAnyItems: boolean;
}

export interface BriefWhySignals {
  readonly urgent: boolean;
  readonly reminder: boolean;
  readonly focused: boolean;
  readonly matchedFocusTerms: readonly string[];
  readonly reduced: boolean;
  readonly feedbackKind: PavraBriefFeedbackKind | null;
  readonly feedbackUntil: string | null;
  readonly topicQuery: string | null;
}

export interface BriefFocusDraft {
  readonly baseRevision: string;
  readonly initialFocus: string;
  readonly text: string;
}

export interface BriefFocusEvaluation {
  readonly normalized: string | null;
  readonly valid: boolean;
  readonly dirty: boolean;
  readonly conflict: boolean;
  readonly length: number;
}

export interface ActiveItemFeedback {
  readonly kind: PavraBriefFeedbackKind;
  readonly until: string | null;
}

export function isBriefingEnabled(journal: PavraJournal | null): journal is PavraJournal & {
  readonly briefing: PavraJournalBriefing;
} {
  return journal !== null && journal.briefing !== undefined;
}

export function safeNewsExternalUrl(source: PavraJournalItem["source"]): string | null {
  return source.kind === "news" ? pavraNewsUrl(source.url) : null;
}

function collapseLine(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function normalizedTitleKey(title: string): string {
  return collapseLine(title)
    .toLowerCase()
    .replace(/[.,!?;:。！？；：]+$/gu, "");
}

function itemContentDedupeKey(item: PavraJournalItem): string {
  if (item.source.kind === "news") {
    const safeUrl = pavraNewsUrl(item.source.url);
    return safeUrl ? `news:${safeUrl}` : `news-raw:${item.source.topicId}:${item.source.url}`;
  }
  return `${sourceKey(item.source)}\0${normalizedTitleKey(item.title)}\0${normalizedTitleKey(item.detail)}`;
}

export function dedupeBriefItems(items: readonly PavraJournalItem[]): readonly PavraJournalItem[] {
  const seenIds = new Set<string>();
  const seenNewsUrls = new Set<string>();
  const out: PavraJournalItem[] = [];
  for (const item of items) {
    if (seenIds.has(item.id)) continue;
    if (item.source.kind === "news") {
      const safeUrl = pavraNewsUrl(item.source.url);
      if (safeUrl) {
        if (seenNewsUrls.has(safeUrl)) continue;
        seenNewsUrls.add(safeUrl);
      }
    }
    seenIds.add(item.id);
    out.push(item);
  }
  return out;
}

export function isBriefItemUnread(
  journal: PavraJournal,
  view: BriefingView,
  itemId: string,
): boolean {
  if (!journal.briefing) return false;
  if (view.unread.has(itemId)) return true;
  if (
    view.later.some((item) => item.id === itemId) ||
    view.hidden.some((item) => item.id === itemId)
  ) {
    return !journal.briefing.read.includes(itemId);
  }
  return false;
}

export function activeItemFeedback(
  briefing: PavraJournalBriefing | undefined,
  itemId: string,
  nowMs: number,
): ActiveItemFeedback | null {
  if (!briefing) return null;
  for (const entry of briefing.feedback) {
    if (entry.itemId !== itemId) continue;
    const kind = activeFeedbackKind(entry, nowMs);
    if (kind === null) return null;
    return { kind, until: kind === "later" ? entry.until : null };
  }
  return null;
}

function suppressedItemIds(
  journal: PavraJournal,
  view: BriefingView,
  nowMs: number,
): ReadonlySet<string> {
  const suppressed = new Set<string>();
  for (const item of view.hidden) suppressed.add(item.id);
  for (const item of view.later) suppressed.add(item.id);
  for (const entry of journal.briefing?.feedback ?? []) {
    if (activeFeedbackKind(entry, nowMs) !== null) {
      suppressed.add(entry.itemId);
    }
  }
  return suppressed;
}

export function briefTabBuckets(
  journal: PavraJournal,
  view: BriefingView,
  tab: "feed" | "ideas",
  nowMs: number,
): BriefTabBuckets {
  const suppressed = suppressedItemIds(journal, view, nowMs);
  const feedIds = new Set(journal.feed.map((item) => item.id));
  const ideaIds = new Set(journal.ideas.map((item) => item.id));
  const belongsToTab = (item: PavraJournalItem) =>
    tab === "ideas" ? ideaIds.has(item.id) : feedIds.has(item.id) || !ideaIds.has(item.id);

  const activeSource = tab === "feed" ? view.feed : view.ideas;
  const all = dedupeBriefItems(activeSource.filter((item) => !suppressed.has(item.id)));
  const unread = all.filter((item) => view.unread.has(item.id));
  const later = dedupeBriefItems(view.later.filter(belongsToTab));
  const hidden = dedupeBriefItems(view.hidden.filter(belongsToTab));

  return { all, unread, later, hidden };
}

function itemTimestampMs(item: PavraJournalItem): number {
  const raw = item.source.kind === "news" ? item.source.publishedAt : item.updatedAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildBriefSummary(
  journal: PavraJournal,
  view: BriefingView,
  nowMs: number,
  maxHighlights = 3,
): BriefSummary {
  const suppressed = suppressedItemIds(journal, view, nowMs);
  const activeFeed = dedupeBriefItems(view.feed.filter((item) => !suppressed.has(item.id)));
  const activeIdeas = dedupeBriefItems(view.ideas.filter((item) => !suppressed.has(item.id)));
  const unreadFeed = activeFeed.filter((item) => view.unread.has(item.id));
  const unreadIdeas = activeIdeas.filter((item) => view.unread.has(item.id));

  const unreadIds: string[] = [];
  const seenUnreadIds = new Set<string>();
  for (const item of [...unreadFeed, ...unreadIdeas]) {
    if (seenUnreadIds.has(item.id)) continue;
    seenUnreadIds.add(item.id);
    unreadIds.push(item.id);
  }

  const reminderIds = new Set(journal.reminders);
  const candidates: {
    readonly item: PavraJournalItem;
    readonly tab: "feed" | "ideas";
    readonly urgent: boolean;
    readonly focused: boolean;
    readonly priority: number;
    readonly timeMs: number;
  }[] = [];

  const pushCandidate = (item: PavraJournalItem, tab: "feed" | "ideas") => {
    const reminder = reminderIds.has(item.id);
    const urgent = reminder || isUrgentBriefItem(item);
    const focused = view.focused.has(item.id);
    const reduced = view.reduced.has(item.id);
    const priority = reminder
      ? 0
      : urgent
        ? 1
        : focused && !reduced
          ? 2
          : reduced && !focused
            ? 4
            : 3;
    candidates.push({
      item,
      tab,
      urgent,
      focused,
      priority,
      timeMs: itemTimestampMs(item),
    });
  };

  for (const item of unreadFeed) pushCandidate(item, "feed");
  for (const item of unreadIdeas) pushCandidate(item, "ideas");

  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.timeMs - a.timeMs ||
      (a.tab === b.tab ? 0 : a.tab === "feed" ? -1 : 1) ||
      a.item.id.localeCompare(b.item.id),
  );

  const highlights: BriefHighlight[] = [];
  const seenHighlightIds = new Set<string>();
  const seenContent = new Set<string>();
  for (const candidate of candidates) {
    if (highlights.length >= maxHighlights) break;
    if (seenHighlightIds.has(candidate.item.id)) continue;
    const contentKey = itemContentDedupeKey(candidate.item);
    if (seenContent.has(contentKey)) continue;
    seenHighlightIds.add(candidate.item.id);
    seenContent.add(contentKey);
    highlights.push({
      item: candidate.item,
      tab: candidate.tab,
      urgent: candidate.urgent,
      focused: candidate.focused,
    });
  }

  return {
    unreadFeedCount: unreadFeed.length,
    unreadIdeasCount: unreadIdeas.length,
    unreadTotal: unreadIds.length,
    unreadIds,
    highlights,
    hasAnyItems: activeFeed.length > 0 || activeIdeas.length > 0,
  };
}

export function buildBriefReadChange(
  itemIds: readonly string[],
  read: boolean,
): Extract<PavraJournalChange, { action: "briefRead" }> | null {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of itemIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
    if (deduped.length >= PAVRA_BRIEF_READ_BATCH_MAX) break;
  }
  if (!deduped.length) return null;
  return { action: "briefRead", itemIds: deduped, read };
}

export function buildBriefFeedbackChange(
  itemId: string,
  kind: PavraBriefFeedbackActionKind,
): Extract<PavraJournalChange, { action: "briefFeedback" }> {
  return { action: "briefFeedback", itemId, kind };
}

export function briefWhySignals(
  journal: PavraJournal,
  view: BriefingView,
  item: PavraJournalItem,
  nowMs: number,
): BriefWhySignals {
  const newsTopicId = item.source.kind === "news" ? item.source.topicId : null;
  const topicQuery = newsTopicId
    ? (journal.topics.find((topic) => topic.enabled && topic.id === newsTopicId)?.query ?? null)
    : null;
  const focusTerms = parseBriefFocusTerms(journal.briefing?.focus ?? "");
  const matchedFocusTerms: string[] = [];
  if (view.focused.has(item.id)) {
    for (const term of focusTerms) {
      if (matchesBriefFocus(item, [term], topicQuery ?? undefined)) {
        matchedFocusTerms.push(term);
        if (matchedFocusTerms.length >= MAX_WHY_FOCUS_TERMS) break;
      }
    }
  }
  const feedback = activeItemFeedback(journal.briefing, item.id, nowMs);
  return {
    urgent: isUrgentBriefItem(item),
    reminder: journal.reminders.includes(item.id),
    focused: view.focused.has(item.id),
    matchedFocusTerms,
    reduced: view.reduced.has(item.id),
    feedbackKind: feedback?.kind ?? null,
    feedbackUntil: feedback?.until ?? null,
    topicQuery,
  };
}

export function ideaSpaceDraftTitle(item: PavraJournalItem): string {
  return clipped(collapseLine(item.title), PAVRA_SPACE_DRAFT_TITLE_CHARS);
}

/**
 * Prefill-only work review draft derived solely from the selected idea.
 * Never includes chat history, private notes, or untrusted/truncated URLs.
 */
export function ideaMachineWorkDraft(item: PavraJournalItem): string | null {
  const title = item.title.trim();
  const detail = item.detail.trim();
  const parts: string[] = [];
  if (title) parts.push(title);
  if (detail && detail !== title) parts.push(detail);

  if (item.source.kind === "news") {
    const credit = `${item.source.publisher.trim()} · ${item.source.publishedAt.slice(0, 10)}`;
    if (credit.trim()) parts.push(credit);
    const body = clipped(parts.join("\n\n"), PAVRA_WORK_DRAFT_CHARS);
    const safeUrl = pavraNewsUrl(item.source.url);
    if (safeUrl && body.length + 1 + safeUrl.length <= PAVRA_WORK_DRAFT_CHARS) {
      return `${body}\n${safeUrl}`;
    }
    return body || null;
  }

  const combined = clipped(parts.join("\n\n"), PAVRA_WORK_DRAFT_CHARS);
  return combined || null;
}

export function createBriefFocusDraft(journal: PavraJournal): BriefFocusDraft | null {
  if (!journal.briefing) return null;
  return {
    baseRevision: journal.revision,
    initialFocus: journal.briefing.focus,
    text: journal.briefing.focus,
  };
}

export function evaluateBriefFocusDraft(
  draft: BriefFocusDraft | null,
  journal: PavraJournal,
): BriefFocusEvaluation {
  const serverFocus = journal.briefing?.focus ?? "";
  if (draft === null) {
    const normalized = normalizeBriefFocus(serverFocus);
    return {
      normalized,
      valid: normalized !== null,
      dirty: false,
      conflict: false,
      length: serverFocus.trim().length,
    };
  }
  const normalized = normalizeBriefFocus(draft.text);
  const initialNormalized = normalizeBriefFocus(draft.initialFocus) ?? draft.initialFocus.trim();
  const valid = normalized !== null;
  const dirty = valid ? normalized !== initialNormalized : draft.text !== draft.initialFocus;
  const conflict = !journal.briefing || journal.revision !== draft.baseRevision;
  return {
    normalized,
    valid,
    dirty,
    conflict,
    length: draft.text.replace(/\r\n?/gu, "\n").trim().length,
  };
}

export function buildBriefFocusChange(
  evaluation: BriefFocusEvaluation,
): Extract<PavraJournalChange, { action: "briefFocus" }> | null {
  if (
    !evaluation.valid ||
    !evaluation.dirty ||
    evaluation.conflict ||
    evaluation.normalized === null
  ) {
    return null;
  }
  if (evaluation.normalized.length > PAVRA_BRIEF_FOCUS_CHARS) return null;
  return { action: "briefFocus", focus: evaluation.normalized };
}

export function reloadBriefFocusDraft(
  draft: BriefFocusDraft,
  journal: PavraJournal,
): BriefFocusDraft | null {
  if (!journal.briefing) return null;
  if (journal.briefing.focus === draft.initialFocus) {
    return { ...draft, baseRevision: journal.revision };
  }
  return null;
}

export function hasActiveLaterFeedback(journal: PavraJournal | null): boolean {
  if (!journal?.briefing) return false;
  return journal.briefing.feedback.some((entry) => entry.kind === "later" && entry.until !== null);
}

export function canRetryJournalAction(
  failed: { readonly revision: string; readonly threadId: ThreadId } | null,
  journal: PavraJournal | null,
  canUpdate: boolean,
): "ready" | "conflict" | "unavailable" {
  if (!failed || !journal || !canUpdate) return "unavailable";
  if (journal.threadId !== failed.threadId) return "unavailable";
  if (journal.revision !== failed.revision) return "conflict";
  return "ready";
}

export type BriefMenuActionId =
  | "createGoal"
  | "createSpace"
  | "sendToMachine"
  | "saveExcerpt"
  | "why"
  | "markRead"
  | "markUnread"
  | "moveUp"
  | "moveDown"
  | "undo"
  | "later"
  | "irrelevant"
  | "repetitive"
  | "hide"
  | "delete";

export type BriefMenuActionImage =
  | "plus"
  | "folder.badge.plus"
  | "server.rack"
  | "star"
  | "info.circle"
  | "checkmark.circle"
  | "circle"
  | "arrow.up"
  | "arrow.down"
  | "arrow.uturn.backward"
  | "clock"
  | "minus"
  | "slash.circle"
  | "eye.slash"
  | "trash";

export interface BriefMenuActionSpec {
  readonly id: BriefMenuActionId;
  readonly title: string;
  readonly image: BriefMenuActionImage;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly checked?: boolean;
}

export function buildBriefMenuActions(input: {
  readonly ideas: boolean;
  readonly canReviewWork: boolean;
  readonly canSaveExcerpt?: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly canDelete?: boolean;
  readonly isUnread: boolean;
  readonly whyExpanded: boolean;
  readonly activeFeedback: ActiveItemFeedback | null;
  readonly busy: boolean;
  readonly labels: {
    readonly newGoal: string;
    readonly createSpace: string;
    readonly sendToMachine: string;
    readonly saveExcerpt?: string;
    readonly why: string;
    readonly markRead: string;
    readonly markUnread: string;
    readonly moveUp?: string;
    readonly moveDown?: string;
    readonly undo: string;
    readonly later: string;
    readonly irrelevant: string;
    readonly repetitive: string;
    readonly hide: string;
    readonly delete?: string;
  };
}): readonly BriefMenuActionSpec[] {
  const {
    ideas,
    canReviewWork,
    canSaveExcerpt,
    canMoveUp,
    canMoveDown,
    canDelete,
    isUnread,
    whyExpanded,
    activeFeedback,
    busy,
    labels,
  } = input;
  const actions: BriefMenuActionSpec[] = [
    { id: "createGoal", title: labels.newGoal, image: "plus" },
  ];
  if (canSaveExcerpt && labels.saveExcerpt) {
    actions.push({
      id: "saveExcerpt",
      title: labels.saveExcerpt,
      image: "star",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (ideas) {
    actions.push({ id: "createSpace", title: labels.createSpace, image: "folder.badge.plus" });
    if (canReviewWork) {
      actions.push({ id: "sendToMachine", title: labels.sendToMachine, image: "server.rack" });
    }
  }
  actions.push(
    {
      id: "why",
      title: labels.why,
      image: "info.circle",
      ...(whyExpanded ? { checked: true } : {}),
    },
    {
      id: isUnread ? "markRead" : "markUnread",
      title: isUnread ? labels.markRead : labels.markUnread,
      image: isUnread ? "checkmark.circle" : "circle",
      ...(busy ? { disabled: true } : {}),
    },
  );
  if (canMoveUp && labels.moveUp) {
    actions.push({
      id: "moveUp",
      title: labels.moveUp,
      image: "arrow.up",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (canMoveDown && labels.moveDown) {
    actions.push({
      id: "moveDown",
      title: labels.moveDown,
      image: "arrow.down",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (activeFeedback) {
    actions.push({
      id: "undo",
      title: labels.undo,
      image: "arrow.uturn.backward",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (activeFeedback?.kind !== "later") {
    actions.push({
      id: "later",
      title: labels.later,
      image: "clock",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (activeFeedback?.kind !== "irrelevant") {
    actions.push({
      id: "irrelevant",
      title: labels.irrelevant,
      image: "minus",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (activeFeedback?.kind !== "repetitive") {
    actions.push({
      id: "repetitive",
      title: labels.repetitive,
      image: "slash.circle",
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (activeFeedback?.kind !== "hide") {
    actions.push({
      id: "hide",
      title: labels.hide,
      image: "eye.slash",
      destructive: true,
      ...(busy ? { disabled: true } : {}),
    });
  }
  if (canDelete && labels.delete) {
    actions.push({
      id: "delete",
      title: labels.delete,
      image: "trash",
      destructive: true,
      ...(busy ? { disabled: true } : {}),
    });
  }
  return actions;
}
