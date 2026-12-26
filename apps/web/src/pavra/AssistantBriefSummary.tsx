import {
  resolveJournalItemPresentation,
  type BriefingView,
} from "@t3tools/client-runtime/pavra/journal";
import { clipped } from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_BRIEF_READ_BATCH_MAX,
  activeFeedbackKind,
  dedupeBriefIdeas,
  isUrgentBriefItem,
  matchesBriefFocus,
  parseBriefFocusTerms,
  type PavraBriefFeedback,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import { useState, useId } from "react";
import { CheckCheckIcon, CheckIcon, ExternalLinkIcon, ChevronDownIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

export type BriefFilter = "all" | "unread" | "saved" | "later" | "hidden";

export interface BriefHighlight {
  readonly item: PavraJournalItem;
  readonly important: boolean;
  readonly focused: boolean;
  readonly originTab: "feed" | "ideas";
}

export interface BriefChangeSummary {
  readonly unreadFeedCount: number;
  readonly unreadIdeasCount: number;
  readonly totalUnreadCount: number;
  readonly highlights: readonly BriefHighlight[];
  readonly markAllIds: readonly string[];
}

export function journalSourceLabel(
  item: PavraJournalItem,
  workspace: PavraWorkspace,
  tasks: readonly PavraTaskSummary[],
  labels: {
    readonly savedExcerpt: string;
    readonly unknownMachine: string;
    readonly tasks: string;
    readonly taskStatus: (status: PavraTaskSummary["status"]) => string;
  },
): string {
  const { source } = item;
  if (source.kind === "news") return source.publisher;
  if (source.kind === "task") {
    const task = tasks.find((row) => row.id === source.taskId);
    if (!task) return labels.tasks;
    return `${task.machineName ?? labels.unknownMachine} · ${labels.taskStatus(task.status)}`;
  }
  if (source.threadId === workspace.mainThreadId) return workspace.displayName;
  return (
    workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ?? labels.savedExcerpt
  );
}

export function canSubmitJournalUpdate(input: {
  readonly allowed: boolean;
  readonly journal: PavraJournal | null;
  readonly expectedThreadId: ThreadId;
  readonly expectedRevision: string;
  readonly busy: boolean;
}): boolean {
  return (
    input.allowed &&
    !input.busy &&
    input.journal !== null &&
    input.journal.threadId === input.expectedThreadId &&
    input.journal.revision === input.expectedRevision
  );
}

export function activeFeedbackMap(
  journal: PavraJournal,
  nowMs: number,
): ReadonlyMap<string, PavraBriefFeedback> {
  const map = new Map<string, PavraBriefFeedback>();
  const entries = journal.briefing?.feedback;
  if (!entries) return map;
  for (const entry of entries) {
    if (map.has(entry.itemId)) continue;
    if (activeFeedbackKind(entry, nowMs) === null) continue;
    map.set(entry.itemId, entry);
  }
  return map;
}

function dedupeJournalItems(
  items: readonly PavraJournalItem[],
  options?: { readonly dedupeContent?: boolean },
): readonly PavraJournalItem[] {
  const seen = new Set<string>();
  const unique: PavraJournalItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return options?.dedupeContent ? dedupeBriefIdeas(unique) : unique;
}

export function selectBriefViewItems(input: {
  readonly journal: PavraJournal;
  readonly brief: BriefingView;
  readonly tab: "feed" | "ideas";
  readonly filter: Exclude<BriefFilter, "saved">;
  readonly nowMs: number;
}): readonly PavraJournalItem[] {
  const { journal, brief, tab, filter, nowMs } = input;
  const feedback = activeFeedbackMap(journal, nowMs);
  const liveIds = new Set([...journal.feed, ...journal.ideas].map((item) => item.id));
  const ideaIds = new Set(journal.ideas.map((item) => item.id));

  if (filter === "later") {
    return dedupeJournalItems(
      brief.later.filter(
        (item) =>
          liveIds.has(item.id) &&
          feedback.get(item.id)?.kind === "later" &&
          (tab === "feed" || ideaIds.has(item.id)),
      ),
    );
  }

  if (filter === "hidden") {
    return dedupeJournalItems(
      brief.hidden.filter((item) => {
        if (!liveIds.has(item.id)) return false;
        if (tab === "ideas" && !ideaIds.has(item.id)) return false;
        const kind = feedback.get(item.id)?.kind;
        return kind === "hide" || kind === "irrelevant" || kind === "repetitive";
      }),
    );
  }

  const active = dedupeJournalItems(
    (tab === "feed" ? brief.feed : brief.ideas).filter(
      (item) => liveIds.has(item.id) && !feedback.has(item.id),
    ),
    { dedupeContent: tab === "ideas" },
  );
  if (filter === "unread") {
    return active.filter((item) => brief.unread.has(item.id));
  }
  return active;
}

function highlightPriority(
  item: PavraJournalItem,
  reminderIds: ReadonlySet<string>,
  focused: ReadonlySet<string>,
): number {
  if (reminderIds.has(item.id)) return 0;
  if (isUrgentBriefItem(item)) return 1;
  if (focused.has(item.id)) return 2;
  if (item.reason === "decision" || item.reason === "report" || item.reason === "followUp") {
    return 3;
  }
  return 4;
}

export function buildBriefChangeSummary(
  journal: PavraJournal,
  brief: BriefingView,
  tab: "feed" | "ideas",
  nowMs: number,
): BriefChangeSummary {
  const unreadFeed = selectBriefViewItems({
    journal,
    brief,
    tab: "feed",
    filter: "unread",
    nowMs,
  });
  const unreadIdeas = selectBriefViewItems({
    journal,
    brief,
    tab: "ideas",
    filter: "unread",
    nowMs,
  });

  const reminderIds = new Set(journal.reminders);
  const candidates: {
    readonly item: PavraJournalItem;
    readonly originTab: "feed" | "ideas";
    readonly priority: number;
    readonly updatedMs: number;
  }[] = [];

  const seenIds = new Set<string>();
  const addCandidates = (items: readonly PavraJournalItem[], originTab: "feed" | "ideas") => {
    for (const item of items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      candidates.push({
        item,
        originTab,
        priority: highlightPriority(item, reminderIds, brief.focused),
        updatedMs: Date.parse(item.updatedAt) || 0,
      });
    }
  };

  if (tab === "feed") {
    addCandidates(unreadFeed, "feed");
    addCandidates(unreadIdeas, "ideas");
  } else {
    addCandidates(unreadIdeas, "ideas");
  }

  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.updatedMs - a.updatedMs ||
      Number(a.originTab !== tab) - Number(b.originTab !== tab) ||
      a.item.id.localeCompare(b.item.id),
  );

  const originById = new Map(candidates.map((entry) => [entry.item.id, entry.originTab]));
  const dedupedHighlights = dedupeBriefIdeas(candidates.map((entry) => entry.item)).slice(0, 3);
  const highlights: BriefHighlight[] = dedupedHighlights.map((item) => ({
    item,
    important: reminderIds.has(item.id) || isUrgentBriefItem(item),
    focused: brief.focused.has(item.id),
    originTab: originById.get(item.id) ?? tab,
  }));

  const markAllIds = candidates.map((entry) => entry.item.id).slice(0, PAVRA_BRIEF_READ_BATCH_MAX);

  return {
    unreadFeedCount: unreadFeed.length,
    unreadIdeasCount: unreadIdeas.length,
    totalUnreadCount: candidates.length,
    highlights,
    markAllIds,
  };
}

export function buildIdeaSpaceDraftTitle(item: PavraJournalItem): string {
  return clipped(item.title.replace(/\s+/gu, " "), 80);
}

// Only include the selected idea's necessary text so nothing from the wider chat leaks into work drafts.
export function buildIdeaWorkDraftText(item: PavraJournalItem): string {
  const parts: string[] = [];
  const title = item.title.trim();
  const detail = item.detail.trim();
  if (title) parts.push(title);
  if (detail && detail !== title) parts.push(detail);
  if (item.source.kind === "news") {
    const credit = `${item.source.publisher.trim()} · ${item.source.publishedAt.slice(0, 10)}`;
    const safeUrl = pavraNewsUrl(item.source.url);
    parts.push(safeUrl ? `${credit}\n${safeUrl}` : credit);
  }
  return clipped(parts.join("\n\n"), 2000);
}

export function matchedFocusTerms(
  item: PavraJournalItem,
  focus: string,
  topicQuery?: string,
): readonly string[] {
  const terms = parseBriefFocusTerms(focus);
  if (!terms.length) return [];
  const matched: string[] = [];
  for (const term of terms) {
    if (matchesBriefFocus(item, [term], topicQuery)) {
      matched.push(term);
      if (matched.length >= 4) break;
    }
  }
  return matched;
}

export function AssistantBriefSummary({
  summary,
  tab,
  hasActiveItems,
  busy,
  onMarkAllRead,
  onSelectHighlight,
}: {
  readonly summary: BriefChangeSummary;
  readonly tab: "feed" | "ideas";
  readonly hasActiveItems: boolean;
  readonly busy: boolean;
  readonly onMarkAllRead: (itemIds: readonly string[]) => void;
  readonly onSelectHighlight: (highlight: BriefHighlight) => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const bcopy = pavraBriefingCopy(m);

  const [expanded, setExpanded] = useState(false);
  const highlightsId = useId();
  const hasHighlights = tab === "feed" && summary.highlights.length > 0;
  if (summary.totalUnreadCount === 0) {
    if (!hasActiveItems) return null;
    return (
      <div role="status" className="mb-4 flex items-center gap-2 text-xs text-muted-foreground">
        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="wrap-anywhere">{bcopy.upToDate}</span>
      </div>
    );
  }

  const summaryMeta = (
    <>
      <span className="inline-flex items-center gap-1 text-sm font-medium text-foreground">
        {bcopy.changes}
        {hasHighlights && (
          <ChevronDownIcon aria-hidden className={expanded ? "size-4 rotate-180" : "size-4"} />
        )}
      </span>
      <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
        {tab === "feed" && summary.unreadFeedCount > 0 && (
          <span>
            {copy.feed} {summary.unreadFeedCount}
          </span>
        )}
        {tab === "feed" && summary.unreadFeedCount > 0 && summary.unreadIdeasCount > 0 && (
          <span aria-hidden>·</span>
        )}
        {summary.unreadIdeasCount > 0 && (
          <span>
            {copy.ideas} {summary.unreadIdeasCount}
          </span>
        )}
      </span>
    </>
  );

  return (
    <section aria-label={bcopy.changes} className="@container mb-2 border-b border-border/70 pb-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {hasHighlights ? (
          <button
            type="button"
            className="flex min-h-10 min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-expanded={expanded}
            aria-controls={highlightsId}
            onClick={() => setExpanded(!expanded)}
          >
            {summaryMeta}
          </button>
        ) : (
          <div className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
            {summaryMeta}
          </div>
        )}
        {summary.markAllIds.length > 0 && (
          <Button
            size="xs-multiline"
            aria-label={bcopy.markAllRead}
            variant="ghost-muted"
            disabled={busy}
            onClick={() => onMarkAllRead(summary.markAllIds)}
          >
            <CheckCheckIcon aria-hidden />
            <span className="hidden @[21rem]:inline">{bcopy.markAllRead}</span>
          </Button>
        )}
      </div>

      {hasHighlights && (
        <ul id={highlightsId} hidden={!expanded} className="mt-1.5 m-0 list-none p-0">
          {summary.highlights.map((highlight) => {
            const { item } = highlight;
            const pcopy = pavraProactiveCopy(m);
            const presentation = resolveJournalItemPresentation(item, { pcopy, fallbackWhy: "" });
            const safeNewsUrl = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
            const nonNavigableSynthetic =
              presentation.syntheticSource && highlight.originTab !== tab;
            const rowContent = (
              <span className="flex min-w-0 flex-1 items-center gap-2">
                {highlight.important ? (
                  <Badge size="sm" variant="warning" className="@max-[18rem]:sr-only">
                    {bcopy.important}
                  </Badge>
                ) : highlight.focused ? (
                  <Badge size="sm" variant="info" className="@max-[18rem]:sr-only">
                    {bcopy.focused}
                  </Badge>
                ) : (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
                )}
                <span
                  dir="auto"
                  className="min-w-0 flex-1 text-sm leading-snug text-foreground wrap-anywhere line-clamp-2 @max-[18rem]:text-xs"
                >
                  {presentation.title}
                </span>
                {safeNewsUrl && (
                  <ExternalLinkIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                )}
              </span>
            );

            return (
              <li key={item.id} className="py-0.5">
                {item.source.kind === "news" ? (
                  safeNewsUrl ? (
                    <a
                      href={safeNewsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex w-full items-center rounded-md py-1 text-start outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      {rowContent}
                    </a>
                  ) : (
                    <div className="flex w-full items-center py-1 text-start">{rowContent}</div>
                  )
                ) : nonNavigableSynthetic ? (
                  <div className="flex w-full items-center py-1 text-start">{rowContent}</div>
                ) : (
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center rounded-md py-1 text-start outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => onSelectHighlight(highlight)}
                  >
                    {rowContent}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AssistantBriefFilters({
  tab,
  filter,
  unreadCount: _unreadCount,
  laterCount,
  hiddenCount,
  onSelect,
}: {
  readonly tab: "feed" | "ideas";
  readonly filter: BriefFilter;
  readonly unreadCount: number;
  readonly laterCount: number;
  readonly hiddenCount: number;
  readonly onSelect: (next: BriefFilter) => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const bcopy = pavraBriefingCopy(m);
  const gt = useGT();

  const items: readonly {
    readonly value: BriefFilter;
    readonly label: string;
    readonly count?: number;
  }[] =
    tab === "feed"
      ? [
          { value: "all", label: bcopy.all },
          { value: "unread", label: bcopy.unread },
          { value: "saved", label: gt({ context: "filter for saved assistant updates" })`Saved` },
          { value: "later", label: bcopy.later, count: laterCount },
          { value: "hidden", label: bcopy.hidden, count: hiddenCount },
        ]
      : [
          { value: "all", label: bcopy.all },
          { value: "unread", label: bcopy.unread },
          { value: "later", label: bcopy.later, count: laterCount },
          { value: "hidden", label: bcopy.hidden, count: hiddenCount },
        ];

  return (
    <div role="group" aria-label={copy[tab]} className="mb-1 flex flex-wrap items-center gap-1">
      {items.map((entry) => {
        const active = filter === entry.value;
        if (!active && !entry.count && (entry.value === "hidden" || entry.value === "later"))
          return null;
        return (
          <Button
            key={entry.value}
            size="xs-multiline"
            variant={active ? "secondary" : "ghost-muted"}
            aria-label={entry.value === "saved" ? copy.saved : undefined}
            aria-pressed={active}
            onClick={() => onSelect(entry.value)}
          >
            <span>{entry.label}</span>
            {entry.count !== undefined && entry.count > 0 && (
              <span className="tabular-nums opacity-75">{entry.count}</span>
            )}
          </Button>
        );
      })}
    </div>
  );
}
