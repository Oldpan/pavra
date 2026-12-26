import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_TOPIC_REFRESH_MS,
  type PavraSpacePage,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { isPavraSideChat, type PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { clipped, sourceKey, type AssistantActivity, type WorkspaceEditor } from "./workspace.ts";
import * as DateTime from "effect/DateTime";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import { briefingForChat, isSyntheticJournalMessageSource } from "./briefing.ts";
import {
  searchLibrary as searchLibraryBase,
  type LibraryHit,
  type LibrarySearchInput,
} from "./librarySearch.ts";
export {
  briefingForChat,
  isSyntheticJournalMessageSource,
  mergeFilteredFeedReorder,
  resolveJournalItemPresentation,
  type BriefingView,
} from "./briefing.ts";
export { openLibraryHit, type LibraryHit, type LibrarySearchInput } from "./librarySearch.ts";

export function searchLibrary(
  input: LibrarySearchInput,
  journal: PavraJournal | null,
  rawQuery: string,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): LibraryHit[] {
  if (!journal) return searchLibraryBase(input, null, rawQuery);
  const view = briefingForChat(journal, nowMs, input.session.threadRef.threadId);
  return searchLibraryBase(input, { ...journal, feed: view.feed, ideas: view.ideas }, rawQuery);
}

type JournalEntry =
  | { readonly kind: "journal"; readonly item: PavraJournalItem; readonly saved: boolean }
  | { readonly kind: "saved"; readonly item: AssistantActivity };

/** Empty and dismissed feeds stay empty. Saved items are explicit, persistent excerpts,
 * independent of the live feed window or the messages loaded into a conversation. */
export function journalEntries(
  journal: PavraJournal | null,
  tab: "feed" | "ideas",
  savedOnly: boolean,
  saved: PavraWorkspace["saved"],
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  expectedThreadId?: ThreadId,
): readonly JournalEntry[] {
  if (!journal || (expectedThreadId !== undefined && journal.threadId !== expectedThreadId))
    return [];
  if (tab === "feed" && savedOnly)
    return [...saved]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((entry) => ({ kind: "saved", item: { ...entry, saved: true } }));
  const keys = new Set(saved.map((entry) => sourceKey(entry.source)));
  const items = briefingForChat(journal, nowMs, expectedThreadId)[tab];
  return items.map((item) => ({
    kind: "journal",
    item,
    saved: item.source.kind !== "news" && keys.has(sourceKey(item.source)),
  }));
}

export function topicRefreshState(
  topic: PavraJournal["topics"][number],
  autoBriefs: boolean,
  nowMs: number,
) {
  if (!topic.enabled || !autoBriefs) return "paused";
  if (!topic.lastCheckedAt) return "refreshing";
  if (nowMs - Date.parse(topic.lastCheckedAt) < PAVRA_TOPIC_REFRESH_MS) return "cooldown";
  return topic.refreshing ? "refreshing" : "refresh";
}

export function clockTime(minutes: number) {
  return [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

export function parseClockTime(input: string): number | null {
  const match = /^([01]?\d|2[0-3])[:：]([0-5]\d)$/u.exec(input.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function isQuiet(journal: PavraJournal, localMinutes: number) {
  const { quietFrom, quietUntil } = journal.preferences;
  return quietFrom < quietUntil
    ? localMinutes >= quietFrom && localMinutes < quietUntil
    : quietFrom > quietUntil && (localMinutes >= quietFrom || localMinutes < quietUntil);
}

export function visibleReminder(
  journal: PavraJournal,
  localMinutes: number,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  expectedThreadId?: ThreadId,
) {
  if (
    (expectedThreadId !== undefined && journal.threadId !== expectedThreadId) ||
    !journal.preferences.importantReminders ||
    !journal.reminders.length ||
    isQuiet(journal, localMinutes)
  )
    return null;
  const view = briefingForChat(journal, nowMs, expectedThreadId);
  return view.feed.find((item) => journal.reminders.includes(item.id)) ?? null;
}

// Explicit follow-ups respect quiet hours independently of the optional machine alerts.
export function visibleGoalReminder(
  workspace: PavraWorkspace,
  journal: PavraJournal,
  localMinutes: number,
) {
  if (
    !workspace.goalTracking ||
    isQuiet(journal, localMinutes) ||
    workspace.chats.some((chat) => chat.threadId === journal.threadId && chat.archived)
  )
    return null;
  let next: PavraWorkspace["goals"][number] | null = null;
  for (const goal of workspace.goals) {
    const reminder = goal.followUp;
    if (
      !goal.completed &&
      reminder?.threadId === journal.threadId &&
      reminder.state === "due" &&
      (!next?.followUp || reminder.nextAt < next.followUp.nextAt)
    )
      next = goal;
  }
  return next;
}

export function journalDraft(intro: string, item: PavraJournalItem) {
  const news = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
  return (
    intro +
    "\n\n> " +
    [item.title, item.detail, news].filter(Boolean).join("\n").replaceAll("\n", "\n> ")
  );
}

export function journalItemToActivity(
  item: PavraJournalItem,
  saved: boolean,
): AssistantActivity | null {
  if (item.source.kind === "news") return null;
  const detail = item.detail.trim();
  return {
    source: item.source,
    text: clipped(detail ? item.title + "\n" + detail : item.title, 500),
    updatedAt: item.updatedAt,
    saved,
  };
}

// News is local to a chat and may disappear when the topic is switched off.
// Offer a draft with public attribution. Never synthesize a message/task source
// or copy a truncated URL into a cross-device workspace goal.
export function journalGoal(
  item: PavraJournalItem,
  saved: boolean,
  options?: {
    readonly prefillIdea?: boolean;
    readonly onSaved?: () => void | Promise<void>;
  },
): WorkspaceEditor {
  const onSavedField = options?.onSaved ? { onSaved: options.onSaved } : {};
  if (item.source.kind !== "news") {
    const synthetic = item.origin === "onboarding" || isSyntheticJournalMessageSource(item.source);
    const activity = synthetic ? null : journalItemToActivity(item, saved);
    if (options?.prefillIdea) {
      return {
        type: "goal",
        ...(activity ? { activity } : {}),
        ideaDraft: {
          title: clipped(item.title, 120),
          detail: clipped(item.detail, 500),
        },
        ...onSavedField,
      };
    }
    return activity
      ? { type: "goal", activity, ...onSavedField }
      : { type: "goal", ...onSavedField };
  }
  const { publisher, publishedAt } = item.source;
  const credit = publisher + " · " + publishedAt.slice(0, 10);
  const url = pavraNewsUrl(item.source.url);
  const detail = url && credit.length + 1 + url.length <= 500 ? credit + "\n" + url : credit;
  return { type: "goal", newsDraft: { title: item.title, detail }, ...onSavedField };
}

// A mutation result may bridge the delay before a live update, but cannot
// stand in for a missing, failed, or differently scoped subscription.
export interface PendingSpacePageReturn {
  readonly fromRevision: string;
  readonly page: PavraSpacePage;
}

export function resolveActiveSpacePage(
  streamPage: PavraSpacePage | null,
  pendingReturn: PendingSpacePageReturn | null,
  expectedSpaceId: string,
): PavraSpacePage | null {
  const validStream =
    streamPage !== null && streamPage.spaceId === expectedSpaceId ? streamPage : null;
  if (
    pendingReturn !== null &&
    pendingReturn.page.spaceId === expectedSpaceId &&
    validStream?.revision === pendingReturn.fromRevision
  ) {
    return pendingReturn.page;
  }
  return validStream;
}

export function resolveOpenEditorThreadId(
  result: PavraSpacePage,
  expectedSpaceId: string,
): ThreadId | null {
  const id = result.editorThreadId;
  return result.spaceId === expectedSpaceId && !result.editorArchived && id && isPavraSideChat(id)
    ? id
    : null;
}
