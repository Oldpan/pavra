import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  briefingForChat,
  isSyntheticJournalMessageSource,
  journalDraft,
  journalEntries,
  journalGoal,
  journalItemToActivity,
  mergeFilteredFeedReorder,
  resolveJournalItemPresentation,
} from "@t3tools/client-runtime/pavra/journal";
import {
  saveChange,
  sourceKey,
  type AssistantActivity,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_BRIEF_READ_BATCH_MAX,
  isUrgentBriefItem,
  type PavraBriefFeedbackActionKind,
  type PavraIdeaFeedbackReason,
  type PavraJournalChange,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ExternalLinkIcon,
  GlobeIcon,
  HeartIcon,
  InfoIcon,
  LightbulbIcon,
  MessageCircleIcon,
  MonitorIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { AssistantAvatar } from "./AssistantAvatar";
import { AssistantBriefItem } from "./AssistantBriefItem";
import {
  AssistantBriefFilters,
  AssistantBriefSummary,
  activeFeedbackMap,
  buildBriefChangeSummary,
  canSubmitJournalUpdate,
  journalSourceLabel,
  selectBriefViewItems,
  type BriefFilter,
  type BriefHighlight,
} from "./AssistantBriefSummary";
import { AssistantJournalMemory } from "./AssistantJournalMemory";
import { AssistantJournalPreferences } from "./AssistantJournalPreferences";

export { journalSourceLabel };

interface FeedProps {
  readonly session: AssistantSession;
  readonly tab: "feed" | "ideas";
  readonly timestampFormat: TimestampFormat;
  readonly tasks: readonly PavraTaskSummary[];
  readonly initialPrefsOpen?: boolean;
  readonly focusToken?: number;
  readonly renderSaved: (item: AssistantActivity) => ReactNode;
}
export function AssistantJournalFeedPage(props: FeedProps) {
  const { session, tab, focusToken } = props;
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  return allowed ? (
    <AuthorizedJournalFeedPage
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}:${tab}:${focusToken ?? 0}`}
      {...props}
    />
  ) : null;
}

function AuthorizedJournalFeedPage({
  session,
  tab,
  timestampFormat,
  tasks,
  initialPrefsOpen = false,
  renderSaved,
}: FeedProps) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const bcopy = pavraBriefingCopy(m);
  const pcopy = pavraProactiveCopy(m);

  const registry = useContext(RegistryContext);
  const permissionAtom = projectEnvironment.pavraUpdateJournal.permissionAtom(
    session.threadRef.environmentId,
  );
  const canUpdate = useAtomValue(permissionAtom);
  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const progress = useAtomValue(journalAtom);
  const retry = useAtomRefresh(journalAtom);
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const nowMs = Date.parse(useNowMinute() + ":00Z");

  const [savedOnly, setSavedOnly] = useState(false);
  const [filter, setFilter] = useState<BriefFilter>("all");
  const [prefsOpen, setPrefsOpen] = useState(initialPrefsOpen);
  const [limit, setLimit] = useState(12);
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const [actionFailed, setActionFailed] = useState(false);
  const [ideaFeedbackTarget, setIdeaFeedbackTarget] = useState<PavraJournalItem | null>(null);
  const [ideaFeedbackReason, setIdeaFeedbackReason] =
    useState<PavraIdeaFeedbackReason>("not_relevant");
  const [ideaFeedbackNote, setIdeaFeedbackNote] = useState("");

  const journal =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;

  const briefing = journal?.briefing;
  const briefingEnabled = journal !== null && briefing !== undefined;
  const museSupported = session.museSupported === true;
  const museSupportedRef = useRef(museSupported);
  const museCapabilityGenRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest Muse capability and generation visible to async callbacks so downgrades invalidate in-flight Muse actions and toasts.
  useEffect(() => {
    museSupportedRef.current = museSupported;
    museCapabilityGenRef.current += 1;
  }, [museSupported]);
  const [prevMuseSupported, setPrevMuseSupported] = useState(museSupported);
  if (prevMuseSupported !== museSupported) {
    setPrevMuseSupported(museSupported);
    if (!museSupported) {
      setIdeaFeedbackTarget(null);
      setIdeaFeedbackNote("");
      setActionFailed(false);
    }
  }

  const isMuseOnlyChange = (action: PavraJournalChange["action"]) =>
    action === "feedReaction" ||
    action === "deleteFeedItem" ||
    action === "reorderFeed" ||
    action === "ideaFeedback" ||
    action === "activateIdea" ||
    action === "resetIdeas";

  const submitUpdate = async (revision: string, change: PavraJournalChange) => {
    const museOnly = isMuseOnlyChange(change.action);
    if (museOnly && !museSupportedRef.current) return false;
    const startMuseGen = museCapabilityGenRef.current;
    const latestProgress = registry.get(journalAtom);
    const latestJournal =
      latestProgress._tag === "Success" &&
      latestProgress.value.threadId === session.threadRef.threadId
        ? latestProgress.value
        : null;
    if (
      !canSubmitJournalUpdate({
        allowed: canUpdate && registry.get(permissionAtom),
        journal: latestJournal,
        expectedThreadId: session.threadRef.threadId,
        expectedRevision: revision,
        busy: inFlightRef.current || busy,
      })
    ) {
      return false;
    }
    inFlightRef.current = true;
    setBusy(true);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, revision, change },
    });
    if (!sectionRef.current?.isConnected || !registry.get(permissionAtom)) return false;
    inFlightRef.current = false;
    setBusy(false);
    if (museOnly && (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen)) {
      return false;
    }
    return outcome._tag === "Success";
  };

  const dismissItem = async (itemId: string) => {
    if (!journal || busy) return;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, { action: "dismiss", itemId });
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const markRead = async (itemId: string, read: boolean) => {
    if (!journal || !briefingEnabled || busy) return;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "briefRead",
      itemIds: [itemId],
      read,
    });
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const markAllRead = async (itemIds: readonly string[]) => {
    if (!journal || !briefingEnabled || busy) return;
    const batch = Array.from(new Set(itemIds)).slice(0, PAVRA_BRIEF_READ_BATCH_MAX);
    if (!batch.length) return;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "briefRead",
      itemIds: batch,
      read: true,
    });
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const sendFeedback = async (itemId: string, kind: PavraBriefFeedbackActionKind) => {
    if (!journal || !briefingEnabled || busy) return;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "briefFeedback",
      itemId,
      kind,
    });
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const toggleLove = async (itemId: string, love: boolean) => {
    if (!journal || busy || !museSupportedRef.current) return;
    const startMuseGen = museCapabilityGenRef.current;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "feedReaction",
      itemId,
      reaction: love ? "love" : "none",
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const deleteFeedItem = async (itemId: string) => {
    if (!journal || busy || !museSupportedRef.current) return;
    const startMuseGen = museCapabilityGenRef.current;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "deleteFeedItem",
      itemId,
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const moveFeedItem = async (itemId: string, direction: "up" | "down") => {
    if (!journal || busy || !museSupportedRef.current) return;
    const startMuseGen = museCapabilityGenRef.current;
    const visibleIds = briefItems.map((row) => row.id);
    const idx = visibleIds.indexOf(itemId);
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (idx < 0 || targetIdx < 0 || targetIdx >= visibleIds.length) return;
    const nextIds = mergeFilteredFeedReorder(
      activeAllItems.map((row) => row.id),
      visibleIds,
      idx,
      targetIdx,
    );
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "reorderFeed",
      itemIds: nextIds.slice(0, 24),
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const dismissIdeaImmediate = async (item: PavraJournalItem) => {
    if (!journal || busy || !museSupported) return;
    const startMuseGen = museCapabilityGenRef.current;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "ideaFeedback",
      itemId: item.id,
      reason: "just_hide",
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (ok) {
      toastManager.add({
        type: "info",
        title: pcopy.ideaDismissedToast,
        actionProps: {
          children: pcopy.giveFeedback,
          onClick: () => {
            if (!sectionRef.current?.isConnected || !museSupportedRef.current) return;
            setIdeaFeedbackReason("not_relevant");
            setIdeaFeedbackNote("");
            setIdeaFeedbackTarget(item);
          },
        },
      });
    } else if (sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const submitDetailedIdeaFeedback = async () => {
    if (!journal || !ideaFeedbackTarget || busy || !museSupported) return;
    const startMuseGen = museCapabilityGenRef.current;
    const note = ideaFeedbackNote.trim();
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, {
      action: "ideaFeedback",
      itemId: ideaFeedbackTarget.id,
      reason: ideaFeedbackReason,
      ...(note ? { note: note.slice(0, 500) } : {}),
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (ok) {
      setIdeaFeedbackTarget(null);
      setIdeaFeedbackNote("");
    } else if (sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const executeIdea = async (item: PavraJournalItem, target?: "side_chat" | "goal" | "space") => {
    if (!journal || session.executableIdeasSupported !== true) return;
    if (session.executeIdea) {
      await session.executeIdea(item.id, target, journal.revision);
      return;
    }
    if (busy) return;
    setActionFailed(false);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: journal.revision,
        change: {
          action: "executeIdea",
          itemId: item.id,
          ...(target !== undefined ? { target } : {}),
        },
      },
    });
    if (outcome._tag !== "Success" && registry.get(permissionAtom)) {
      if (sectionRef.current?.isConnected) setActionFailed(true);
      else toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const activateIdea = async (item: PavraJournalItem, target: "chat" | "goal" | "space") => {
    if (!journal || !museSupportedRef.current) return;
    if (session.activateIdea) {
      await session.activateIdea(item.id, target, journal.revision);
      return;
    }
    if (busy) return;
    const startMuseGen = museCapabilityGenRef.current;
    setActionFailed(false);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: journal.revision,
        change: { action: "activateIdea", itemId: item.id, target },
      },
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (outcome._tag !== "Success" && registry.get(permissionAtom)) {
      if (sectionRef.current?.isConnected) setActionFailed(true);
      else toastManager.add({ type: "error", title: copy.saveError });
    }
  };

  const resetIdeas = async () => {
    if (!journal || busy || !museSupportedRef.current) return;
    const startMuseGen = museCapabilityGenRef.current;
    setActionFailed(false);
    const ok = await submitUpdate(journal.revision, { action: "resetIdeas" });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) return;
    if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
      setActionFailed(true);
    }
  };

  const legacyItems = !briefingEnabled
    ? journalEntries(
        journal,
        tab,
        savedOnly,
        session.workspace.saved,
        nowMs,
        session.threadRef.threadId,
      )
    : [];

  const brief = briefingEnabled
    ? briefingForChat(journal, nowMs, session.threadRef.threadId)
    : null;
  const activeFilter: BriefFilter = tab === "feed" ? filter : filter === "saved" ? "all" : filter;
  const feedbackMap = briefingEnabled ? activeFeedbackMap(journal, nowMs) : null;
  const summary =
    briefingEnabled && brief ? buildBriefChangeSummary(journal, brief, tab, nowMs) : null;

  const activeAllItems =
    briefingEnabled && brief
      ? selectBriefViewItems({ journal, brief, tab, filter: "all", nowMs })
      : [];
  const unreadItems =
    briefingEnabled && brief
      ? selectBriefViewItems({ journal, brief, tab, filter: "unread", nowMs })
      : [];
  const laterItems =
    briefingEnabled && brief
      ? selectBriefViewItems({ journal, brief, tab, filter: "later", nowMs })
      : [];
  const hiddenItems =
    briefingEnabled && brief
      ? selectBriefViewItems({ journal, brief, tab, filter: "hidden", nowMs })
      : [];
  const briefSavedEntries =
    briefingEnabled && tab === "feed" && activeFilter === "saved"
      ? journalEntries(
          journal,
          "feed",
          true,
          session.workspace.saved,
          nowMs,
          session.threadRef.threadId,
        )
      : [];

  const briefItems =
    activeFilter === "unread"
      ? unreadItems
      : activeFilter === "later"
        ? laterItems
        : activeFilter === "hidden"
          ? hiddenItems
          : activeAllItems;

  const savedKeys = new Set(session.workspace.saved.map((entry) => sourceKey(entry.source)));
  const reminderIds = new Set(journal?.reminders ?? []);
  const readIds = new Set(briefing?.read ?? []);
  const feedIds = new Set(journal?.feed.map((item) => item.id) ?? []);
  const ideaIds = new Set(journal?.ideas.map((item) => item.id) ?? []);
  const enabledTopics = new Map(
    (journal?.topics ?? [])
      .filter((topic) => topic.enabled)
      .map((topic) => [topic.id, topic.query]),
  );

  const selectFilter = (next: BriefFilter) => {
    setActionFailed(false);
    setFilter(next);
    setLimit(12);
  };

  const selectHighlight = (highlight: BriefHighlight) => {
    if (highlight.originTab !== tab) {
      if (
        highlight.item.source.kind !== "news" &&
        highlight.item.origin !== "onboarding" &&
        !isSyntheticJournalMessageSource(highlight.item.source)
      ) {
        session.openSource(highlight.item.source, highlight.item.detail || highlight.item.title);
      }
      return;
    }
    const targetList = activeFilter === "unread" ? unreadItems : activeAllItems;
    const index = targetList.findIndex((item) => item.id === highlight.item.id);
    const needsSwitch = activeFilter !== "all" && activeFilter !== "unread";
    const needsExpand = index >= limit;
    if (needsSwitch || needsExpand) {
      flushSync(() => {
        if (needsSwitch) setFilter("all");
        if (needsExpand) setLimit(index + 4);
      });
    }
    const element = sectionRef.current?.ownerDocument.getElementById(
      `brief-item-${highlight.item.id}`,
    );
    if (element) {
      element.scrollIntoView({ block: "nearest" });
      element.focus();
    }
  };

  const briefEmptyCopy =
    activeFilter === "unread"
      ? bcopy.upToDate
      : activeFilter === "later" || activeFilter === "hidden"
        ? bcopy.empty
        : tab === "ideas"
          ? copy.emptyIdeas
          : copy.emptyFeed;

  return (
    <section
      ref={sectionRef}
      aria-label={copy[tab]}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both"
    >
      <div className="mx-auto w-full max-w-2xl px-4 pt-5 pb-10 sm:px-8 sm:pt-10">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-2xl font-semibold tracking-tight">{copy[tab]}</h2>
          {tab === "ideas" && journal && session.museSupported === true && (
            <Button
              size="sm-multiline"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void resetIdeas()}
            >
              <RefreshCwIcon aria-hidden />
              <span>{pcopy.resetIdeas}</span>
            </Button>
          )}
          {tab === "feed" && (
            <div className="flex flex-wrap items-center gap-1.5">
              {!briefingEnabled && (
                <Button
                  size="sm"
                  variant={savedOnly ? "secondary" : "ghost-muted"}
                  aria-pressed={savedOnly}
                  onClick={() => setSavedOnly(!savedOnly)}
                >
                  <HeartIcon fill={savedOnly ? "currentColor" : "none"} />
                  {copy.saved}
                </Button>
              )}
              {session.proactiveSupported !== false && journal?.feedBrief !== undefined && (
                <Button
                  size="sm-multiline"
                  variant="outline"
                  disabled={busy || journal.feedBrief.generating}
                  onClick={() => {
                    setActionFailed(false);
                    void submitUpdate(journal.revision, { action: "regenerateFeed" }).then((ok) => {
                      if (!ok && sectionRef.current?.isConnected && registry.get(permissionAtom)) {
                        setActionFailed(true);
                      }
                    });
                  }}
                >
                  <RefreshCwIcon
                    aria-hidden
                    className={cn(journal.feedBrief.generating && "animate-spin")}
                  />
                  <span>
                    {journal.feedBrief.generating ? pcopy.generatingFeed : pcopy.generateFeedNow}
                  </span>
                </Button>
              )}
              {journal && (
                <Button
                  size="sm-multiline"
                  variant={prefsOpen ? "secondary" : "ghost-muted"}
                  aria-label={jcopy.settings}
                  aria-expanded={prefsOpen}
                  onClick={() => setPrefsOpen(!prefsOpen)}
                >
                  <SlidersHorizontalIcon aria-hidden />
                  <span className="hidden sm:inline">{jcopy.settings}</span>
                </Button>
              )}
            </div>
          )}
        </div>

        {tab === "feed" &&
          session.proactiveSupported !== false &&
          journal?.feedBrief &&
          (journal.feedBrief.lastResult ||
            journal.feedBrief.lastGeneratedAt ||
            journal.proactiveBudget) && (
            <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {journal.feedBrief.lastResult && (
                <span>
                  {journal.feedBrief.lastResult === "updated"
                    ? pcopy.feedUpdatedStatus
                    : journal.feedBrief.lastResult === "paused"
                      ? pcopy.feedPausedStatus
                      : journal.feedBrief.lastResult === "auto_briefs_off"
                        ? pcopy.feedAutoBriefsOffStatus
                        : journal.feedBrief.lastResult === "cooldown"
                          ? pcopy.feedCooldownStatus
                          : journal.feedBrief.lastResult === "unavailable"
                            ? pcopy.feedUnavailableStatus
                            : journal.feedBrief.lastResult === "error"
                              ? pcopy.feedErrorStatus
                              : pcopy.feedNoSignalStatus}
                </span>
              )}
              {journal.feedBrief.lastGeneratedAt && (
                <span className="inline-flex items-center gap-1">
                  <span>{pcopy.lastGeneratedLabel}:</span>
                  <TimelineRowTimestamp
                    alwaysVisible
                    createdAt={journal.feedBrief.lastGeneratedAt}
                    timestampFormat={timestampFormat}
                  />
                </span>
              )}
              {journal.proactiveBudget && (
                <span className="tabular-nums">
                  · {pcopy.proactiveBudgetLabel}: {journal.proactiveBudget.dailyEditionsUsed}/
                  {journal.proactiveBudget.dailyEditionsMax}
                </span>
              )}
            </div>
          )}

        {progress._tag === "Failure" ? (
          <div
            role="alert"
            className="my-6 flex flex-wrap items-center gap-3 rounded-2xl border border-border/80 bg-muted/25 px-4 py-3 text-sm"
          >
            <span className="min-w-0 flex-1">{copy.loadError}</span>
            <Button size="sm" variant="outline" onClick={retry}>
              {copy.reload}
            </Button>
          </div>
        ) : !journal ? (
          <p role="status" className="my-8 text-sm text-muted-foreground">
            {gt`Loading…`}
          </p>
        ) : (
          <>
            {tab === "feed" && prefsOpen && (
              <AssistantJournalPreferences
                key={journal.threadId}
                journal={journal}
                busy={busy}
                proactiveSupported={session.proactiveSupported !== false}
                timestampFormat={timestampFormat}
                onUpdate={submitUpdate}
              />
            )}

            {actionFailed && (
              <div
                role="alert"
                className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
              >
                <span className="min-w-0 flex-1">{copy.saveError}</span>
                <Button
                  size="xs-multiline"
                  variant="outline"
                  onClick={() => {
                    setActionFailed(false);
                    retry();
                  }}
                >
                  {copy.reload}
                </Button>
              </div>
            )}

            {briefingEnabled && brief && summary && feedbackMap ? (
              <>
                {activeFilter !== "saved" && (
                  <AssistantBriefSummary
                    summary={summary}
                    tab={tab}
                    hasActiveItems={activeAllItems.length > 0}
                    busy={busy}
                    onMarkAllRead={(ids) => void markAllRead(ids)}
                    onSelectHighlight={selectHighlight}
                  />
                )}

                <AssistantBriefFilters
                  tab={tab}
                  filter={activeFilter}
                  unreadCount={unreadItems.length}
                  laterCount={laterItems.length}
                  hiddenCount={hiddenItems.length}
                  onSelect={selectFilter}
                />

                {activeFilter === "saved" ? (
                  briefSavedEntries.length === 0 ? (
                    <p className="my-8 text-muted-foreground">{copy.emptyIdeas}</p>
                  ) : (
                    <>
                      <p className="mb-2 text-xs text-muted-foreground">{bcopy.allSaved}</p>
                      <div className="divide-y divide-border">
                        {briefSavedEntries
                          .slice(0, limit)
                          .map((entry) =>
                            entry.kind === "saved" ? renderSaved(entry.item) : null,
                          )}
                      </div>
                      {briefSavedEntries.length > limit && (
                        <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                          {copy.more}
                        </Button>
                      )}
                    </>
                  )
                ) : briefItems.length === 0 ? (
                  <p className="my-8 text-muted-foreground">{briefEmptyCopy}</p>
                ) : (
                  <>
                    <div className="flex flex-col gap-3">
                      {briefItems.slice(0, limit).map((item, idx, list) => {
                        const activeFeedback = feedbackMap.get(item.id) ?? null;
                        const itemIsIdea =
                          tab === "ideas" || (!feedIds.has(item.id) && ideaIds.has(item.id));
                        const itemUnread =
                          activeFeedback === null
                            ? brief.unread.has(item.id)
                            : !readIds.has(item.id);
                        const itemSaved =
                          item.source.kind !== "news" && savedKeys.has(sourceKey(item.source));
                        const topicQuery =
                          item.source.kind === "news"
                            ? enabledTopics.get(item.source.topicId)
                            : undefined;
                        return (
                          <AssistantBriefItem
                            key={item.id}
                            item={item}
                            session={session}
                            ideas={itemIsIdea}
                            saved={itemSaved}
                            unread={itemUnread}
                            important={reminderIds.has(item.id) || isUrgentBriefItem(item)}
                            focused={brief.focused.has(item.id)}
                            reduced={brief.reduced.has(item.id)}
                            activeFeedback={activeFeedback}
                            focusText={briefing.focus}
                            {...(topicQuery !== undefined ? { topicQuery } : {})}
                            tasks={tasks}
                            timestampFormat={timestampFormat}
                            busy={busy}
                            canMoveUp={
                              session.museSupported === true &&
                              !itemIsIdea &&
                              activeFilter !== "later" &&
                              activeFilter !== "hidden" &&
                              idx > 0
                            }
                            canMoveDown={
                              session.museSupported === true &&
                              !itemIsIdea &&
                              activeFilter !== "later" &&
                              activeFilter !== "hidden" &&
                              idx < list.length - 1
                            }
                            onMarkRead={(id, read) => void markRead(id, read)}
                            onFeedback={(id, kind) => void sendFeedback(id, kind)}
                            {...(session.museSupported === true
                              ? {
                                  onToggleLove: (id, love) => void toggleLove(id, love),
                                  onDeleteItem: (id) => void deleteFeedItem(id),
                                  onMoveItem: (id, dir) => void moveFeedItem(id, dir),
                                  onDismissIdea: (it) => void dismissIdeaImmediate(it),
                                  onActivateIdea: (it, target) => void activateIdea(it, target),
                                }
                              : {})}
                            {...(session.executableIdeasSupported === true
                              ? {
                                  onExecuteIdea: (it, target) => void executeIdea(it, target),
                                }
                              : {})}
                          />
                        );
                      })}
                    </div>

                    {briefItems.length > limit && (
                      <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                        {copy.more}
                      </Button>
                    )}
                  </>
                )}

                {museSupported && ideaFeedbackTarget && (
                  <Dialog
                    open
                    onOpenChange={(open) => {
                      if (!open) setIdeaFeedbackTarget(null);
                    }}
                  >
                    <DialogPopup className="max-w-md">
                      <DialogHeader>
                        <DialogTitle>{pcopy.ideaFeedbackTitle}</DialogTitle>
                      </DialogHeader>
                      <DialogPanel>
                        <div className="flex flex-col gap-3">
                          <p className="m-0 text-sm font-medium text-foreground">
                            {
                              resolveJournalItemPresentation(ideaFeedbackTarget, {
                                pcopy,
                                fallbackWhy: "",
                              }).title
                            }
                          </p>
                          <div className="flex flex-col gap-1.5">
                            {(
                              [
                                ["not_relevant", pcopy.ideaReasonNotRelevant],
                                ["too_repetitive", pcopy.ideaReasonTooRepetitive],
                                ["too_specific", pcopy.ideaReasonTooSpecific],
                                ["dont_like", pcopy.ideaReasonDontLike],
                                ["just_hide", pcopy.ideaReasonJustHide],
                              ] as const
                            ).map(([value, label]) => (
                              <Button
                                key={value}
                                type="button"
                                size="sm"
                                variant={ideaFeedbackReason === value ? "secondary" : "outline"}
                                aria-pressed={ideaFeedbackReason === value}
                                className="justify-start"
                                onClick={() => setIdeaFeedbackReason(value)}
                              >
                                {label}
                              </Button>
                            ))}
                          </div>
                          <div className="flex flex-col gap-1">
                            <label className="text-xs font-medium text-muted-foreground">
                              {pcopy.ideaWriteSomething}
                            </label>
                            <Textarea
                              rows={2}
                              maxLength={500}
                              aria-label={pcopy.ideaWriteSomething}
                              placeholder={pcopy.ideaNotePlaceholder}
                              value={ideaFeedbackNote}
                              onChange={(e) => setIdeaFeedbackNote(e.currentTarget.value)}
                            />
                          </div>
                        </div>
                      </DialogPanel>
                      <DialogFooter>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setIdeaFeedbackTarget(null)}
                        >
                          {copy.cancel}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => void submitDetailedIdeaFeedback()}
                        >
                          {copy.save}
                        </Button>
                      </DialogFooter>
                    </DialogPopup>
                  </Dialog>
                )}
              </>
            ) : (
              <>
                {legacyItems.length === 0 ? (
                  <p className="my-8 text-muted-foreground">
                    {tab === "ideas" || savedOnly ? copy.emptyIdeas : copy.emptyFeed}
                  </p>
                ) : (
                  <div className="divide-y divide-border">
                    {legacyItems
                      .slice(0, limit)
                      .map((entry) =>
                        entry.kind === "saved" ? (
                          renderSaved(entry.item)
                        ) : (
                          <JournalItemCard
                            key={entry.item.id}
                            item={entry.item}
                            session={session}
                            ideas={tab === "ideas"}
                            saved={entry.saved}
                            tasks={tasks}
                            timestampFormat={timestampFormat}
                            busy={busy}
                            onDismiss={(itemId) => void dismissItem(itemId)}
                          />
                        ),
                      )}
                  </div>
                )}

                {legacyItems.length > limit && (
                  <Button variant="ghost-muted" onClick={() => setLimit(limit + 12)}>
                    {copy.more}
                  </Button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function JournalItemCard({
  item,
  session,
  ideas,
  saved,
  tasks,
  timestampFormat,
  busy,
  onDismiss,
}: {
  readonly item: PavraJournalItem;
  readonly session: AssistantSession;
  readonly ideas: boolean;
  readonly saved: boolean;
  readonly tasks: readonly PavraTaskSummary[];
  readonly timestampFormat: TimestampFormat;
  readonly busy: boolean;
  readonly onDismiss: (itemId: string) => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const jcopy = pavraJournalCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);

  const presentation = resolveJournalItemPresentation(item, { pcopy, fallbackWhy: "" });
  const displayItem: PavraJournalItem =
    presentation.title === item.title && presentation.detail === item.detail
      ? item
      : { ...item, title: presentation.title, detail: presentation.detail };
  const isNews = item.source.kind === "news";
  const safeNewsUrl = item.source.kind === "news" ? pavraNewsUrl(item.source.url) : null;
  const activity = journalItemToActivity(displayItem, saved);
  const reasonLabel = jcopy[item.reason];
  const sourceLabel = journalSourceLabel(item, session.workspace, tasks, {
    savedExcerpt: copy.savedExcerpt,
    unknownMachine: taskCopy.unknownMachine,
    tasks: taskCopy.tasks,
    taskStatus: (status) => pavraTaskStatusLabel(status, m),
  });
  const createdAt = item.source.kind === "news" ? item.source.publishedAt : item.updatedAt;
  const taskId = item.source.kind === "task" ? item.source.taskId : null;
  const matchedTask = taskId ? tasks.find((task) => task.id === taskId) : undefined;

  const discuss = () => {
    if (session.draft) {
      session.draft(journalDraft(copy.discussPrompt, displayItem));
    } else if (activity) {
      session.discuss(activity);
    }
  };

  const toggleSave = () => {
    if (activity && !presentation.syntheticSource) {
      void session.save(saveChange(activity.source, activity.text, saved));
    }
  };

  const createGoal = () => session.edit(journalGoal(displayItem, saved));

  const body = (
    <>
      <span dir="auto" className="block text-base leading-snug font-semibold wrap-anywhere">
        {displayItem.title}
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground/80">{sourceLabel}</span>
        <span aria-hidden>·</span>
        <span>{reasonLabel}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0">
          <TimelineRowTimestamp
            alwaysVisible
            createdAt={createdAt}
            timestampFormat={timestampFormat}
          />
        </span>
      </span>
      {displayItem.detail.trim() && (
        <span
          dir="auto"
          className={cn(
            "mt-1.5 block text-sm leading-relaxed whitespace-pre-line wrap-anywhere",
            ideas ? "line-clamp-4 text-muted-foreground" : "line-clamp-6 text-foreground/90",
          )}
        >
          {displayItem.detail}
        </span>
      )}
    </>
  );

  return (
    <article className="flex gap-3 py-5 sm:gap-4">
      <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground">
        {isNews ? (
          <GlobeIcon aria-hidden className="size-4.5" />
        ) : item.source.kind === "task" ? (
          <MonitorIcon aria-hidden className="size-4.5" />
        ) : ideas ? (
          <LightbulbIcon aria-hidden className="size-4.5" />
        ) : (
          <AssistantAvatar className="size-10" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        {isNews ? (
          safeNewsUrl ? (
            <a
              href={safeNewsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {body}
            </a>
          ) : (
            <div className="w-full text-start wrap-anywhere">{body}</div>
          )
        ) : presentation.syntheticSource ? (
          <div className="w-full text-start wrap-anywhere">{body}</div>
        ) : (
          <button
            type="button"
            className="block w-full cursor-pointer rounded-lg text-start wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => {
              if (item.source.kind !== "news") {
                session.openSource(item.source, displayItem.detail || displayItem.title);
              }
            }}
          >
            {body}
          </button>
        )}

        {matchedTask?.unreachable && (
          <p className="mt-1 text-xs text-warning-foreground">{taskCopy.unreachable}</p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-0.5 sm:gap-1.5">
          {!isNews && !presentation.syntheticSource && (
            <Button
              size="icon"
              variant="ghost"
              aria-pressed={saved}
              aria-label={saved ? copy.unlike : copy.like}
              onClick={toggleSave}
            >
              <HeartIcon fill={saved ? "currentColor" : "none"} />
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={discuss}>
            <MessageCircleIcon aria-hidden />
            {copy.discuss}
          </Button>
          <Button size="icon" variant="ghost-muted" aria-label={copy.newGoal} onClick={createGoal}>
            <PlusIcon aria-hidden />
          </Button>
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={jcopy.dismiss}
            title={jcopy.dismiss}
            disabled={busy}
            onClick={() => onDismiss(item.id)}
          >
            <XIcon aria-hidden />
          </Button>
          <span className="flex-1" />
          {isNews ? (
            safeNewsUrl ? (
              <Button
                size="icon"
                variant="ghost-muted"
                aria-label={copy.source}
                render={<a href={safeNewsUrl} target="_blank" rel="noopener noreferrer" />}
              >
                <ExternalLinkIcon aria-hidden />
              </Button>
            ) : null
          ) : !presentation.syntheticSource ? (
            <Button
              size="icon"
              variant="ghost-muted"
              aria-label={copy.source}
              onClick={() => {
                if (item.source.kind !== "news") {
                  session.openSource(item.source, displayItem.detail || displayItem.title);
                }
              }}
            >
              <InfoIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function AssistantJournalLibrarySections({
  session,
  timestampFormat,
  initialNotesOpen = false,
  focusToken,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialNotesOpen?: boolean;
  readonly focusToken?: number;
}) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  if (!allowed) return null;
  return (
    <AuthorizedJournalLibrarySections
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}:${focusToken ?? 0}`}
      session={session}
      timestampFormat={timestampFormat}
      initialNotesOpen={initialNotesOpen}
    />
  );
}

function AuthorizedJournalLibrarySections({
  session,
  timestampFormat,
  initialNotesOpen,
}: {
  readonly session: AssistantSession;
  readonly timestampFormat: TimestampFormat;
  readonly initialNotesOpen: boolean;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const registry = useContext(RegistryContext);
  const permissionAtom = projectEnvironment.pavraUpdateJournal.permissionAtom(
    session.threadRef.environmentId,
  );
  const canUpdate = useAtomValue(permissionAtom);
  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const progress = useAtomValue(journalAtom);
  const retry = useAtomRefresh(journalAtom);
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);

  const journal =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;

  const submitUpdate = async (revision: string, change: PavraJournalChange) => {
    const latestProgress = registry.get(journalAtom);
    const latestJournal =
      latestProgress._tag === "Success" &&
      latestProgress.value.threadId === session.threadRef.threadId
        ? latestProgress.value
        : null;
    if (
      !canSubmitJournalUpdate({
        allowed: canUpdate && registry.get(permissionAtom),
        journal: latestJournal,
        expectedThreadId: session.threadRef.threadId,
        expectedRevision: revision,
        busy: inFlightRef.current || busy,
      })
    ) {
      return false;
    }
    inFlightRef.current = true;
    setBusy(true);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, revision, change },
    });
    if (!registry.get(permissionAtom)) return false;
    inFlightRef.current = false;
    setBusy(false);
    return outcome._tag === "Success";
  };

  if (progress._tag === "Failure") {
    return (
      <div
        role="alert"
        className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-border/80 bg-muted/25 px-3.5 py-2.5 text-xs"
      >
        <span className="min-w-0 flex-1">{copy.loadError}</span>
        <Button size="xs" variant="outline" onClick={retry}>
          {copy.reload}
        </Button>
      </div>
    );
  }

  if (!journal) return null;

  return (
    <AssistantJournalMemory
      session={session}
      journal={journal}
      busy={busy}
      timestampFormat={timestampFormat}
      initialNotesOpen={initialNotesOpen}
      onUpdate={submitUpdate}
    />
  );
}
