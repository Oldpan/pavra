import { pavraTopicQuery } from "@t3tools/shared/pavra/news";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import {
  briefingForChat,
  clockTime,
  journalDraft,
  journalItemToActivity,
  journalGoal,
  mergeFilteredFeedReorder,
  resolveJournalItemPresentation,
  topicRefreshState,
  journalEntries,
} from "@t3tools/client-runtime/pavra/journal";
import {
  saveChange,
  sourceKey,
  type AssistantActivity,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_FEED_BRIEF_CHARS,
  PAVRA_SUMMARY_CHARS,
  PAVRA_TOPIC_CHARS,
  PAVRA_TOPICS_MAX,
  type PavraBriefFeedbackActionKind,
  type PavraIdeaFeedbackReason,
  type PavraJournal,
  type PavraJournalChange,
  type PavraJournalItem,
  type PavraJournalNote,
  type PavraJournalPreferences,
} from "@t3tools/contracts/pavraJournal";
import type { PavraSource } from "@t3tools/contracts/pavraWorkspace";
import { pavraBriefingCopy } from "@t3tools/shared/pavra/briefingCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import * as Dialog from "../../components/ui/Dialog";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { AssistantAvatar } from "./AssistantAvatar";
import {
  BriefChangesSummary,
  BriefFilterStrip,
  BriefFocusPreferencesSection,
  BriefIdeasUnreadBar,
  BriefItemRow,
  briefSourceDisplayLabel,
  openBriefItemSource,
} from "./AssistantBrief";
import {
  briefTabBuckets,
  buildBriefFeedbackChange,
  buildBriefReadChange,
  buildBriefSummary,
  canRetryJournalAction,
  hasActiveLaterFeedback,
  isBriefingEnabled,
  safeNewsExternalUrl,
  type BriefFilter,
} from "./AssistantBrief.logic";
import {
  buildQuietHoursPreferences,
  createQuietHoursDraft,
  evaluateQuietHoursDraft,
  evaluateShareNoteConflict,
  matchingJournalForThread,
  normalizeShareSummary,
  reloadQuietHoursDraft,
  reloadShareNoteDraft,
  type QuietHoursDraft,
  type ShareNoteDraft,
} from "./AssistantJournal.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

function useJournalMutation(session: AssistantSession) {
  const registry = useContext(RegistryContext);
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  const update = useAtomCommand(projectEnvironment.pavraUpdateJournal, { reportFailure: false });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const activeTarget = useRef({
    environmentId: session.threadRef.environmentId,
    threadId: session.threadRef.threadId,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async RPC completions after switching chats or unmounting.
  useEffect(() => {
    mounted.current = true;
    activeTarget.current = {
      environmentId: session.threadRef.environmentId,
      threadId: session.threadRef.threadId,
    };
    return () => {
      mounted.current = false;
    };
  }, [session.threadRef.environmentId, session.threadRef.threadId]);

  const run = async (
    key: string,
    revision: string,
    change: PavraJournalChange,
    options?: { readonly alertOnUnmountFailure?: string },
  ): Promise<"ok" | "failed" | "aborted"> => {
    const { environmentId, threadId } = session.threadRef;
    const permitted =
      canUpdate &&
      registry.get(projectEnvironment.pavraUpdateJournal.permissionAtom(environmentId));
    if (
      !permitted ||
      !mounted.current ||
      inFlight.current ||
      activeTarget.current.environmentId !== environmentId ||
      activeTarget.current.threadId !== threadId
    ) {
      return "aborted";
    }
    inFlight.current = true;
    setBusyKey(key);
    let outcome: Awaited<ReturnType<typeof update>>;
    try {
      outcome = await update({
        environmentId,
        input: { threadId, revision, change },
      });
    } catch {
      inFlight.current = false;
      if (
        !mounted.current ||
        activeTarget.current.environmentId !== environmentId ||
        activeTarget.current.threadId !== threadId
      ) {
        if (options?.alertOnUnmountFailure) Dialog.alert(options.alertOnUnmountFailure);
        return "aborted";
      }
      setBusyKey(null);
      return "failed";
    }
    inFlight.current = false;
    if (
      !mounted.current ||
      activeTarget.current.environmentId !== environmentId ||
      activeTarget.current.threadId !== threadId
    ) {
      if (outcome._tag !== "Success" && options?.alertOnUnmountFailure) {
        Dialog.alert(options.alertOnUnmountFailure);
      }
      return "aborted";
    }
    setBusyKey(null);
    return outcome._tag === "Success" ? "ok" : "failed";
  };

  return { canUpdate, busy: busyKey !== null, busyKey, run };
}

function IconAction({
  icon,
  label,
  disabled = false,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      className={cn(
        "h-11 w-11 items-center justify-center active:opacity-60",
        disabled && "opacity-40",
      )}
    >
      <SymbolView name={icon} size={20} tintColorClassName="accent-foreground-secondary" />
    </Pressable>
  );
}

export function AssistantJournalPreferencesToggle({
  session,
  expanded,
  onToggle,
}: {
  readonly session: AssistantSession;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  const jCopy = pavraJournalCopy(useMessages());
  const theme = usePersonalChatTheme();
  if (!canUpdate) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={jCopy.settings}
      accessibilityState={{ expanded }}
      onPress={onToggle}
      className="h-12 w-12 items-center justify-center rounded-full active:opacity-60"
      style={{ backgroundColor: expanded ? theme.controlFill : "transparent" }}
    >
      <SymbolView
        name="slider.horizontal.3"
        size={21}
        tintColorClassName={expanded ? "accent-foreground" : "accent-foreground-secondary"}
      />
    </Pressable>
  );
}

interface FeedProps {
  readonly session: AssistantSession;
  readonly tab: "feed" | "ideas";
  readonly tasks: readonly PavraTaskSummary[];
  readonly saved: boolean;
  readonly showPreferences: boolean;
  readonly renderSaved: (entry: AssistantActivity) => ReactNode;
}
interface FailedStreamAction {
  readonly key: string;
  readonly revision: string;
  readonly threadId: ThreadId;
  readonly change: PavraJournalChange;
  readonly dismissedIdea?: PavraJournalItem;
}

function isMuseOnlyJournalAction(action: PavraJournalChange["action"]): boolean {
  return (
    action === "feedReaction" ||
    action === "deleteFeedItem" ||
    action === "reorderFeed" ||
    action === "ideaFeedback" ||
    action === "activateIdea" ||
    action === "resetIdeas"
  );
}

export function AssistantJournalStream(props: FeedProps) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(props.session.threadRef.environmentId),
  );
  return canUpdate ? (
    <JournalStreamInner
      key={`${props.session.threadRef.environmentId}:${props.session.threadRef.threadId}:${props.tab}`}
      {...props}
    />
  ) : null;
}
function JournalStreamInner({
  session,
  tasks,
  tab,
  saved,
  showPreferences,
  renderSaved,
}: FeedProps) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const bCopy = pavraBriefingCopy(messages);
  const pCopy = pavraProactiveCopy(messages);
  const taskCopy = pavraTaskCopy(messages);
  const format = useMessageTimeFormatter();
  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const state = useAtomValue(journalAtom);
  const retryLoad = useAtomRefresh(journalAtom);
  const mutation = useJournalMutation(session);
  const [filter, setFilter] = useState<BriefFilter>("all");
  const [limit, setLimit] = useState(12);
  const [expandedWhyIds, setExpandedWhyIds] = useState<readonly string[]>([]);
  const [failedAction, setFailedAction] = useState<FailedStreamAction | null>(null);
  const [dismissedIdeaBanner, setDismissedIdeaBanner] = useState<PavraJournalItem | null>(null);
  const [ideaFeedbackTarget, setIdeaFeedbackTarget] = useState<PavraJournalItem | null>(null);
  const [ideaFeedbackReason, setIdeaFeedbackReason] =
    useState<PavraIdeaFeedbackReason>("not_relevant");
  const [ideaFeedbackNote, setIdeaFeedbackNote] = useState("");
  const theme = usePersonalChatTheme();
  const museSupported = session.museSupported === true;
  const museSupportedRef = useRef(museSupported);
  const museCapabilityGenRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep latest Muse capability and generation visible to async completions so downgrades invalidate in-flight Muse actions.
  useEffect(() => {
    museSupportedRef.current = museSupported;
    museCapabilityGenRef.current += 1;
  }, [museSupported]);
  const [prevMuseSupported, setPrevMuseSupported] = useState(museSupported);
  if (prevMuseSupported !== museSupported) {
    setPrevMuseSupported(museSupported);
    if (!museSupported) {
      setDismissedIdeaBanner(null);
      setIdeaFeedbackTarget(null);
      setIdeaFeedbackNote("");
      setFailedAction((current) =>
        current && isMuseOnlyJournalAction(current.change.action) ? null : current,
      );
    }
  }

  const journal =
    state._tag === "Success"
      ? matchingJournalForThread(state.value, session.threadRef.threadId)
      : null;
  const briefingEnabled = isBriefingEnabled(journal);
  const nowMs = useNowMinuteMs(hasActiveLaterFeedback(journal));
  const showSavedOnly = tab === "feed" && saved;

  const submitStreamAction = async (
    key: string,
    revision: string,
    change: PavraJournalChange,
    options?: {
      readonly dismissedIdea?: PavraJournalItem;
      readonly alertOnUnmountFailure?: string;
    },
  ): Promise<"ok" | "failed" | "aborted"> => {
    const museOnly = isMuseOnlyJournalAction(change.action);
    if (museOnly && !museSupportedRef.current) return "aborted";
    const startMuseGen = museCapabilityGenRef.current;
    setFailedAction(null);
    const status = await mutation.run(
      key,
      revision,
      change,
      options?.alertOnUnmountFailure
        ? { alertOnUnmountFailure: options.alertOnUnmountFailure }
        : undefined,
    );
    if (museOnly && (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen)) {
      return "aborted";
    }
    if (status === "ok" && options?.dismissedIdea && museSupportedRef.current) {
      setDismissedIdeaBanner(options.dismissedIdea);
    } else if (status === "failed") {
      setFailedAction({
        key,
        revision,
        threadId: session.threadRef.threadId,
        change,
        ...(options?.dismissedIdea ? { dismissedIdea: options.dismissedIdea } : {}),
      });
    }
    return status;
  };

  const dismissItem = (itemId: string, revision: string) =>
    void submitStreamAction(`dismiss:${itemId}`, revision, { action: "dismiss", itemId });

  const setItemRead = (itemId: string, read: boolean) => {
    if (!journal) return;
    const change = buildBriefReadChange([itemId], read);
    if (change) void submitStreamAction(`briefRead:${itemId}`, journal.revision, change);
  };

  const markAllRead = (itemIds: readonly string[]) => {
    if (!journal) return;
    const change = buildBriefReadChange(itemIds, true);
    if (change) void submitStreamAction("briefRead:all", journal.revision, change);
  };

  const sendFeedback = (itemId: string, kind: PavraBriefFeedbackActionKind) => {
    if (!journal) return;
    void submitStreamAction(
      `briefFeedback:${itemId}:${kind}`,
      journal.revision,
      buildBriefFeedbackChange(itemId, kind),
    );
  };

  const toggleLove = (itemId: string, love: boolean) => {
    if (!journal || !museSupported) return;
    void submitStreamAction(`feedReaction:${itemId}`, journal.revision, {
      action: "feedReaction",
      itemId,
      reaction: love ? "love" : "none",
    });
  };

  const deleteFeedItem = (itemId: string) => {
    if (!journal || !museSupported) return;
    void submitStreamAction(`deleteFeedItem:${itemId}`, journal.revision, {
      action: "deleteFeedItem",
      itemId,
    });
  };

  const moveFeedItem = (itemId: string, direction: "up" | "down") => {
    if (!journal || !activeBriefItems || !buckets || !museSupported) return;
    const visibleIds = activeBriefItems.map((entry) => entry.id);
    const index = visibleIds.indexOf(itemId);
    const swapIndex = direction === "up" ? index - 1 : index + 1;
    if (index === -1 || swapIndex < 0 || swapIndex >= visibleIds.length) return;
    const nextOrder = mergeFilteredFeedReorder(
      buckets.all.map((entry) => entry.id),
      visibleIds,
      index,
      swapIndex,
    );
    void submitStreamAction(`reorderFeed:${itemId}:${direction}`, journal.revision, {
      action: "reorderFeed",
      itemIds: nextOrder.slice(0, 24),
    });
  };

  const dismissIdeaWithBanner = (item: PavraJournalItem) => {
    if (!journal || !museSupported) return;
    void submitStreamAction(
      `ideaDismiss:${item.id}`,
      journal.revision,
      {
        action: "ideaFeedback",
        itemId: item.id,
        reason: "just_hide",
      },
      { dismissedIdea: item },
    );
  };

  const openIdeaFeedbackSheet = (item: PavraJournalItem) => {
    if (!museSupported) return;
    setDismissedIdeaBanner(null);
    setIdeaFeedbackTarget(item);
    setIdeaFeedbackReason("not_relevant");
    setIdeaFeedbackNote("");
  };

  const submitIdeaFeedback = async () => {
    if (!journal || !ideaFeedbackTarget || !museSupportedRef.current) return;
    const startMuseGen = museCapabilityGenRef.current;
    const target = ideaFeedbackTarget;
    const note = ideaFeedbackNote.trim();
    setFailedAction(null);
    const status = await mutation.run(`ideaFeedback:${target.id}`, journal.revision, {
      action: "ideaFeedback",
      itemId: target.id,
      reason: ideaFeedbackReason,
      ...(note ? { note } : {}),
    });
    if (!museSupportedRef.current || museCapabilityGenRef.current !== startMuseGen) {
      return;
    }
    if (status === "ok") {
      setFailedAction(null);
      setIdeaFeedbackTarget(null);
      setIdeaFeedbackNote("");
    } else if (status === "failed") {
      setFailedAction({
        key: `ideaFeedback:${target.id}`,
        revision: journal.revision,
        threadId: session.threadRef.threadId,
        change: {
          action: "ideaFeedback",
          itemId: target.id,
          reason: ideaFeedbackReason,
          ...(note ? { note } : {}),
        },
      });
    }
  };

  const resetIdeas = () => {
    if (!journal || !museSupported) return;
    setDismissedIdeaBanner(null);
    void submitStreamAction("resetIdeas", journal.revision, { action: "resetIdeas" });
  };

  const executeIdea = (item: PavraJournalItem, target?: "side_chat" | "goal" | "space") => {
    if (!journal || session.executableIdeasSupported !== true) return;
    if (session.executeIdea) {
      void session.executeIdea(item.id, target, journal.revision);
      return;
    }
    void submitStreamAction(
      `executeIdea:${item.id}:${target ?? "default"}`,
      journal.revision,
      {
        action: "executeIdea",
        itemId: item.id,
        ...(target !== undefined ? { target } : {}),
      },
      { alertOnUnmountFailure: copy.saveError },
    );
  };

  const activateIdea = (item: PavraJournalItem, target: "chat" | "goal" | "space") => {
    if (!journal || !museSupportedRef.current) return;
    if (session.activateIdea) {
      void session.activateIdea(item.id, target, journal.revision);
      return;
    }
    void submitStreamAction(
      `activateIdea:${item.id}:${target}`,
      journal.revision,
      {
        action: "activateIdea",
        itemId: item.id,
        target,
      },
      { alertOnUnmountFailure: copy.saveError },
    );
  };

  const toggleWhy = (itemId: string) => {
    setExpandedWhyIds((current) =>
      current.includes(itemId) ? current.filter((id) => id !== itemId) : [...current, itemId],
    );
  };

  const retryState = canRetryJournalAction(failedAction, journal, mutation.canUpdate);
  const savedKeys = new Set(session.workspace.saved.map((entry) => sourceKey(entry.source)));
  const briefingView =
    briefingEnabled && !showSavedOnly
      ? briefingForChat(journal, nowMs, session.threadRef.threadId)
      : null;
  const buckets =
    briefingEnabled && briefingView ? briefTabBuckets(journal, briefingView, tab, nowMs) : null;
  const summary =
    briefingEnabled && briefingView && tab === "feed"
      ? buildBriefSummary(journal, briefingView, nowMs)
      : null;
  const activeBriefItems = buckets ? buckets[filter] : null;
  const entries =
    !briefingEnabled || showSavedOnly
      ? journalEntries(
          journal,
          tab,
          saved,
          session.workspace.saved,
          nowMs,
          session.threadRef.threadId,
        )
      : [];

  return (
    <>
      {state._tag === "Failure" ? (
        <View className="mb-3 flex-row items-center gap-2 rounded-2xl border border-border-subtle px-3 py-2">
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
            {copy.loadError}
          </Text>
          <Button size="compact" label={copy.reload} onPress={retryLoad} />
        </View>
      ) : null}
      {tab === "feed" &&
      session.proactiveSupported !== false &&
      journal?.feedBrief !== undefined ? (
        <View className="mb-3 flex-row flex-wrap items-center justify-between gap-2">
          <Button
            size="compact"
            tone="secondary"
            icon="arrow.triangle.2.circlepath"
            label={journal.feedBrief.generating ? pCopy.generatingFeed : pCopy.generateFeedNow}
            loading={journal.feedBrief.generating || mutation.busyKey === "regenerateFeed"}
            disabled={mutation.busy || journal.feedBrief.generating}
            onPress={() =>
              void submitStreamAction("regenerateFeed", journal.revision, {
                action: "regenerateFeed",
              })
            }
          />
          {journal.feedBrief.lastResult ||
          journal.feedBrief.lastGeneratedAt ||
          journal.proactiveBudget ? (
            <Text className="text-xs text-foreground-muted">
              {[
                journal.proactiveBudget
                  ? `${pCopy.proactiveBudgetLabel}: ${journal.proactiveBudget.dailyEditionsUsed}/${journal.proactiveBudget.dailyEditionsMax}`
                  : null,
                journal.feedBrief.lastResult === "updated"
                  ? pCopy.feedUpdatedStatus
                  : journal.feedBrief.lastResult === "paused"
                    ? pCopy.feedPausedStatus
                    : journal.feedBrief.lastResult === "auto_briefs_off"
                      ? pCopy.feedAutoBriefsOffStatus
                      : journal.feedBrief.lastResult === "cooldown"
                        ? pCopy.feedCooldownStatus
                        : journal.feedBrief.lastResult === "unavailable"
                          ? pCopy.feedUnavailableStatus
                          : journal.feedBrief.lastResult === "error"
                            ? pCopy.feedErrorStatus
                            : journal.feedBrief.lastResult === "no_new_signal"
                              ? pCopy.feedNoSignalStatus
                              : null,
                journal.feedBrief.lastGeneratedAt
                  ? `${pCopy.lastGeneratedLabel}: ${format(journal.feedBrief.lastGeneratedAt)}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
        </View>
      ) : null}
      {tab === "ideas" && museSupported && journal ? (
        <View className="mb-2 flex-row flex-wrap items-center justify-end gap-2">
          <Button
            size="compact"
            tone="text"
            icon="arrow.uturn.backward"
            label={pCopy.resetIdeas}
            loading={mutation.busyKey === "resetIdeas"}
            disabled={mutation.busy}
            onPress={resetIdeas}
          />
        </View>
      ) : null}
      {tab === "ideas" && museSupported && dismissedIdeaBanner ? (
        <View
          className="mb-3 flex-row flex-wrap items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
            {pCopy.ideaDismissedToast}
          </Text>
          <View className="flex-row items-center gap-1.5">
            <Button
              size="compact"
              tone="contrast"
              label={pCopy.giveFeedback}
              onPress={() => openIdeaFeedbackSheet(dismissedIdeaBanner)}
            />
            <IconAction
              icon="xmark"
              label={copy.close}
              onPress={() => setDismissedIdeaBanner(null)}
            />
          </View>
        </View>
      ) : null}
      {tab === "feed" && showPreferences && journal ? (
        <JournalPreferencesPanel
          key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
          journal={journal}
          proactiveSupported={session.proactiveSupported !== false}
          mutation={mutation}
          format={format}
        />
      ) : null}
      {!showSavedOnly &&
      failedAction &&
      retryState !== "unavailable" &&
      (museSupported || !isMuseOnlyJournalAction(failedAction.change.action)) ? (
        <View className="mb-3 gap-2">
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={retryState === "conflict" ? jCopy.conflict : copy.saveError}
            onDismiss={() => setFailedAction(null)}
          />
          {retryState === "ready" ? (
            <Button
              size="compact"
              label={taskCopy.retry}
              loading={mutation.busyKey === failedAction.key}
              disabled={mutation.busy}
              onPress={() =>
                void submitStreamAction(
                  failedAction.key,
                  failedAction.revision,
                  failedAction.change,
                  failedAction.dismissedIdea
                    ? { dismissedIdea: failedAction.dismissedIdea }
                    : undefined,
                )
              }
            />
          ) : null}
        </View>
      ) : null}
      {state._tag === "Initial" ? (
        <View className="items-center py-8">
          <AppActivityIndicator />
        </View>
      ) : briefingEnabled && briefingView && buckets && activeBriefItems ? (
        <>
          {summary ? (
            <BriefChangesSummary
              summary={summary}
              session={session}
              tasks={tasks}
              busy={mutation.busy}
              busyKey={mutation.busyKey}
              onOpenSource={(item) => openBriefItemSource(item, session, copy.unavailable)}
              onMarkItemRead={(itemId) => setItemRead(itemId, true)}
              onMarkAllRead={markAllRead}
            />
          ) : null}
          {tab === "ideas" ? (
            <BriefIdeasUnreadBar
              unreadIds={buckets.unread.map((item) => item.id)}
              busy={mutation.busy}
              busyKey={mutation.busyKey}
              onMarkAllRead={markAllRead}
            />
          ) : null}
          <BriefFilterStrip
            filter={filter}
            buckets={buckets}
            onChange={(next) => {
              setFilter(next);
              setLimit(12);
            }}
          />
          {!activeBriefItems.length ? (
            <View className="my-5 gap-2">
              <Text className="text-base leading-relaxed text-foreground-muted">
                {filter === "unread"
                  ? bCopy.upToDate
                  : filter === "later" || filter === "hidden"
                    ? bCopy.empty
                    : tab === "ideas"
                      ? copy.emptyIdeas
                      : copy.emptyFeed}
              </Text>
              {filter === "all" && tab === "feed" ? (
                <Text className="text-sm leading-relaxed text-foreground-muted">
                  {jCopy.quietHint}
                </Text>
              ) : null}
            </View>
          ) : null}
          {activeBriefItems.slice(0, limit).map((item, idx) => (
            <BriefItemRow
              key={item.id}
              item={item}
              journal={journal}
              view={briefingView}
              filter={filter}
              nowMs={nowMs}
              saved={item.source.kind !== "news" && savedKeys.has(sourceKey(item.source))}
              ideas={tab === "ideas"}
              session={session}
              tasks={tasks}
              busy={mutation.busy}
              whyExpanded={expandedWhyIds.includes(item.id)}
              time={format(item.source.kind === "news" ? item.source.publishedAt : item.updatedAt)}
              formatTime={format}
              canMoveUp={tab === "feed" && museSupported && idx > 0}
              canMoveDown={
                tab === "feed" &&
                museSupported &&
                idx < Math.min(activeBriefItems.length, limit) - 1
              }
              onToggleWhy={() => toggleWhy(item.id)}
              onSetRead={(read) => setItemRead(item.id, read)}
              onFeedback={(kind) => sendFeedback(item.id, kind)}
              onToggleLove={
                tab === "feed" && museSupported ? (love) => toggleLove(item.id, love) : undefined
              }
              onDeleteItem={
                tab === "feed" && museSupported ? () => deleteFeedItem(item.id) : undefined
              }
              onMoveItem={
                tab === "feed" && museSupported ? (dir) => moveFeedItem(item.id, dir) : undefined
              }
              onDismissIdea={
                tab === "ideas" && museSupported ? () => dismissIdeaWithBanner(item) : undefined
              }
              onActivateIdea={
                tab === "ideas" && museSupported
                  ? (target) => activateIdea(item, target)
                  : undefined
              }
              onExecuteIdea={
                tab === "ideas" && session.executableIdeasSupported === true
                  ? (target) => executeIdea(item, target)
                  : undefined
              }
            />
          ))}
          {museSupported && ideaFeedbackTarget ? (
            <Sheet
              title={pCopy.ideaFeedbackTitle}
              dismissDisabled={mutation.busy}
              onClose={() => setIdeaFeedbackTarget(null)}
            >
              <SheetScrollView
                keyboardShouldPersistTaps="handled"
                automaticallyAdjustKeyboardInsets
                contentContainerStyle={{
                  paddingHorizontal: 18,
                  paddingTop: 14,
                  paddingBottom: 28,
                  gap: 14,
                }}
              >
                <Text className="font-t3-medium text-sm text-foreground">
                  {
                    resolveJournalItemPresentation(ideaFeedbackTarget, {
                      pcopy: pCopy,
                      fallbackWhy: "",
                    }).title
                  }
                </Text>
                <View className="gap-2">
                  {(
                    [
                      { id: "not_relevant", label: pCopy.ideaReasonNotRelevant },
                      { id: "too_repetitive", label: pCopy.ideaReasonTooRepetitive },
                      { id: "too_specific", label: pCopy.ideaReasonTooSpecific },
                      { id: "dont_like", label: pCopy.ideaReasonDontLike },
                      { id: "just_hide", label: pCopy.ideaReasonJustHide },
                    ] as const
                  ).map((option) => {
                    const selected = ideaFeedbackReason === option.id;
                    return (
                      <Pressable
                        key={option.id}
                        accessibilityRole="radio"
                        accessibilityState={{ selected }}
                        onPress={() => setIdeaFeedbackReason(option.id)}
                        className="min-h-12 flex-row items-center gap-3 rounded-2xl border px-3.5 py-2.5 active:opacity-70"
                        style={{
                          backgroundColor: selected ? theme.userBubble : theme.controlFill,
                          borderColor: selected ? theme.foreground : theme.controlBorder,
                        }}
                      >
                        <SymbolView
                          name={selected ? "checkmark.circle.fill" : "circle"}
                          size={18}
                          tintColorClassName={
                            selected ? "accent-foreground" : "accent-foreground-muted"
                          }
                        />
                        <Text
                          className={cn(
                            "text-sm",
                            selected
                              ? "font-t3-semibold text-foreground"
                              : "text-foreground-secondary",
                          )}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <View className="gap-1.5">
                  <Text className="text-xs font-t3-medium text-foreground-secondary">
                    {pCopy.ideaWriteSomething}
                  </Text>
                  <AppTextInput
                    multiline
                    maxLength={500}
                    editable={!mutation.busy}
                    accessibilityLabel={pCopy.ideaWriteSomething}
                    placeholder={pCopy.ideaNotePlaceholder}
                    value={ideaFeedbackNote}
                    onChangeText={setIdeaFeedbackNote}
                    textAlignVertical="top"
                    className="min-h-20 rounded-xl border p-3 text-sm text-foreground"
                    style={{ borderColor: theme.controlBorder }}
                  />
                </View>
                <View className="flex-row flex-wrap justify-end gap-2">
                  <Button
                    tone="secondary"
                    disabled={mutation.busy}
                    label={copy.cancel}
                    onPress={() => setIdeaFeedbackTarget(null)}
                  />
                  <Button
                    tone="contrast"
                    loading={mutation.busyKey === `ideaFeedback:${ideaFeedbackTarget.id}`}
                    disabled={mutation.busy}
                    label={copy.save}
                    onPress={() => void submitIdeaFeedback()}
                  />
                </View>
              </SheetScrollView>
            </Sheet>
          ) : null}
          {activeBriefItems.length > limit ? (
            <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
          ) : null}
        </>
      ) : (
        <>
          {briefingEnabled && showSavedOnly && entries.length > 0 ? (
            <Text className="mb-1 text-xs text-foreground-muted">{bCopy.allSaved}</Text>
          ) : null}
          {!entries.length ? (
            <View className="my-5 gap-2">
              <Text className="text-base leading-relaxed text-foreground-muted">
                {tab === "ideas" || saved ? copy.emptyIdeas : copy.emptyFeed}
              </Text>
              {journal && !saved ? (
                <Text className="text-sm leading-relaxed text-foreground-muted">
                  {jCopy.quietHint}
                </Text>
              ) : null}
            </View>
          ) : null}
          {entries
            .slice(0, limit)
            .map((entry) =>
              entry.kind === "journal" && journal ? (
                <JournalItemCard
                  key={entry.item.id}
                  item={entry.item}
                  saved={entry.saved}
                  ideas={tab === "ideas"}
                  session={session}
                  tasks={tasks}
                  busy={mutation.busy}
                  onDismiss={() => dismissItem(entry.item.id, journal.revision)}
                  time={format(
                    entry.item.source.kind === "news"
                      ? entry.item.source.publishedAt
                      : entry.item.updatedAt,
                  )}
                />
              ) : entry.kind === "saved" ? (
                renderSaved(entry.item)
              ) : null,
            )}
          {entries.length > limit ? (
            <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
          ) : null}
        </>
      )}
    </>
  );
}

function JournalItemCard({
  item,
  saved,
  ideas,
  session,
  tasks,
  busy,
  onDismiss,
  time,
}: {
  readonly item: PavraJournalItem;
  readonly saved: boolean;
  readonly ideas: boolean;
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly busy: boolean;
  readonly onDismiss: () => void;
  readonly time: string | null;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const pCopy = pavraProactiveCopy(messages);
  const theme = usePersonalChatTheme();
  const presentation = resolveJournalItemPresentation(item, { pcopy: pCopy, fallbackWhy: "" });
  const displayItem: PavraJournalItem =
    presentation.title === item.title && presentation.detail === item.detail
      ? item
      : { ...item, title: presentation.title, detail: presentation.detail };
  const source = item.source;
  const isNews = source.kind === "news";
  const trustedNews = !isNews || safeNewsExternalUrl(source) !== null;
  const canOpenSource = !presentation.syntheticSource && trustedNews;
  const label = briefSourceDisplayLabel(source, session, tasks, messages);
  const reasonLabel = jCopy[item.reason];
  const reasonTone =
    item.reason === "failed"
      ? "text-danger-foreground"
      : item.reason === "waiting"
        ? "text-warning-foreground"
        : "text-foreground-secondary";

  const openSource = () => {
    if (!canOpenSource) return;
    openBriefItemSource(displayItem, session, copy.unavailable);
  };

  const toggleSave = () => {
    if (source.kind === "news" || presentation.syntheticSource) return;
    const activity = journalItemToActivity(displayItem, saved);
    if (activity) void session.save(saveChange(source, activity.text, saved));
  };

  const discuss = () => {
    if (session.draft) {
      session.draft(journalDraft(copy.discussPrompt, displayItem));
      return;
    }
    const activity = journalItemToActivity(displayItem, saved);
    if (activity) session.discuss(activity);
  };

  const createGoal = () => session.edit(journalGoal(displayItem, saved));

  return (
    <View className="flex-row items-start gap-3 border-b border-border-subtle pt-4 pb-2">
      <View className="h-10 w-10 items-center justify-center">
        {isNews ? (
          <SymbolView name="globe" size={24} tintColorClassName="accent-foreground-secondary" />
        ) : source.kind === "task" ? (
          <SymbolView
            name="server.rack"
            size={24}
            tintColorClassName="accent-foreground-secondary"
          />
        ) : ideas ? (
          <IconBulb color={theme.secondary} size={25} />
        ) : (
          <AssistantAvatar size={40} />
        )}
      </View>
      <View className="min-w-0 flex-1">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={canOpenSource ? copy.source : undefined}
          disabled={!canOpenSource}
          onPress={openSource}
          className="gap-1.5 active:opacity-60"
        >
          <Text
            className={cn("font-t3-semibold", ideas ? "text-lg" : "text-base")}
            numberOfLines={3}
          >
            {displayItem.title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <Text
              numberOfLines={1}
              className="min-w-0 shrink text-xs font-t3-medium text-foreground-muted"
            >
              {label}
            </Text>
            <View
              className="rounded-full px-2 py-0.5"
              style={{ backgroundColor: theme.controlFill }}
            >
              <Text className={cn("text-xs", reasonTone)}>{reasonLabel}</Text>
            </View>
            {time ? (
              <Text className="text-xs text-foreground-muted tabular-nums">{time}</Text>
            ) : null}
          </View>
          {displayItem.detail ? (
            <Text
              className="text-base leading-relaxed text-foreground-secondary"
              numberOfLines={ideas ? 4 : 6}
            >
              {displayItem.detail}
            </Text>
          ) : null}
        </Pressable>
        <View className="mt-1 flex-row flex-wrap items-center">
          {!isNews && !presentation.syntheticSource ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: saved }}
              accessibilityLabel={saved ? copy.unlike : copy.like}
              onPress={toggleSave}
              hitSlop={4}
              className="h-11 w-11 justify-center active:opacity-60"
            >
              <IconHeart
                color={theme.foreground}
                fill={saved ? theme.foreground : "none"}
                size={21}
              />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copy.discuss}
            disabled={!session.draft && isNews}
            onPress={discuss}
            className={cn(
              "min-h-11 min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-60",
              !session.draft && isNews && "opacity-40",
            )}
          >
            <SymbolView name="bubble.left" size={19} tintColorClassName="accent-foreground" />
            <Text numberOfLines={1} className="shrink font-t3-medium text-sm">
              {copy.discuss}
            </Text>
          </Pressable>
          <IconAction icon="plus" label={copy.newGoal} onPress={createGoal} />
          {!presentation.syntheticSource ? (
            <IconAction
              icon={isNews ? "safari" : "info.circle"}
              label={copy.source}
              disabled={isNews && !trustedNews}
              onPress={openSource}
            />
          ) : null}
          <IconAction icon="xmark" label={jCopy.dismiss} disabled={busy} onPress={onDismiss} />
        </View>
      </View>
    </View>
  );
}

type FailedJournalAction = {
  readonly key: string;
  readonly revision: string;
  readonly change: PavraJournalChange;
};

function JournalPreferencesPanel({
  journal,
  proactiveSupported = true,
  mutation,
  format,
}: {
  readonly journal: PavraJournal;
  readonly proactiveSupported?: boolean;
  readonly mutation: ReturnType<typeof useJournalMutation>;
  readonly format: (iso: string) => string;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const pCopy = pavraProactiveCopy(messages);
  const taskCopy = pavraTaskCopy(messages);
  const theme = usePersonalChatTheme();
  const [quietDraft, setQuietDraft] = useState<QuietHoursDraft | null>(null);
  const [feedBriefDraft, setFeedBriefDraft] = useState<{
    readonly baseRevision: string;
    readonly text: string;
  } | null>(null);
  const [feedBriefFailed, setFeedBriefFailed] = useState(false);
  const [topicDraft, setTopicDraft] = useState<{
    readonly query: string;
    readonly baseRevision: string;
  } | null>(null);
  const [failedAction, setFailedAction] = useState<FailedJournalAction | null>(null);
  const [quietSaveFailed, setQuietSaveFailed] = useState(false);
  const [topicAddFailed, setTopicAddFailed] = useState(false);
  const now = useNowMinuteMs(journal.topics.length > 0);

  const feedBriefText = feedBriefDraft?.text ?? journal.feedBrief?.text ?? "";
  const feedBriefConflict =
    feedBriefDraft !== null && journal.revision !== feedBriefDraft.baseRevision;
  const saveFeedBrief = async () => {
    if (!feedBriefDraft || feedBriefConflict) return;
    setFeedBriefFailed(false);
    const status = await mutation.run("feedBrief", feedBriefDraft.baseRevision, {
      action: "setFeedBrief",
      text: feedBriefDraft.text.trim(),
    });
    if (status === "ok") setFeedBriefDraft(null);
    else if (status === "failed") setFeedBriefFailed(true);
  };

  const quietEval = evaluateQuietHoursDraft(quietDraft, journal);
  const fromText = quietDraft?.fromText ?? clockTime(journal.preferences.quietFrom);
  const untilText = quietDraft?.untilText ?? clockTime(journal.preferences.quietUntil);
  const topicText = topicDraft?.query ?? "";
  const normalizedTopic = pavraTopicQuery(topicText);
  const topicConflict = topicDraft !== null && journal.revision !== topicDraft.baseRevision;
  const failedConflict = failedAction !== null && journal.revision !== failedAction.revision;

  const submitAction = async (key: string, revision: string, change: PavraJournalChange) => {
    setFailedAction(null);
    const status = await mutation.run(key, revision, change);
    if (status === "failed") setFailedAction({ key, revision, change });
    return status;
  };

  const togglePreference = (
    field: "autoNotes" | "autoBriefs" | "importantReminders",
    value: boolean,
  ) => {
    const next: PavraJournalPreferences = { ...journal.preferences, [field]: value };
    void submitAction(`pref:${field}`, journal.revision, {
      action: "preferences",
      preferences: next,
    });
  };

  const updateQuietField = (field: "fromText" | "untilText", value: string) => {
    setQuietSaveFailed(false);
    setQuietDraft((current) => ({
      ...(current ?? createQuietHoursDraft(journal)),
      [field]: value,
    }));
  };

  const saveQuietHours = async () => {
    if (!quietDraft) return;
    const nextPrefs = buildQuietHoursPreferences(journal.preferences, quietEval);
    if (!nextPrefs) return;
    setQuietSaveFailed(false);
    const status = await mutation.run("quiet", quietDraft.baseRevision, {
      action: "preferences",
      preferences: nextPrefs,
    });
    if (status === "ok") setQuietDraft(null);
    else if (status === "failed") setQuietSaveFailed(true);
  };

  const addTopic = async () => {
    if (!topicDraft || !normalizedTopic || topicConflict) return;
    setTopicAddFailed(false);
    const status = await mutation.run("addTopic", topicDraft.baseRevision, {
      action: "addTopic",
      query: normalizedTopic,
    });
    if (status === "ok") setTopicDraft(null);
    else if (status === "failed") setTopicAddFailed(true);
  };

  const canAddMoreTopics = journal.topics.length < PAVRA_TOPICS_MAX;

  return (
    <View
      className="mb-4 gap-3 rounded-2xl border p-4"
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <View className="gap-1">
        <Text accessibilityRole="header" className="font-t3-semibold text-base">
          {jCopy.settings}
        </Text>
        <Text className="text-xs leading-relaxed text-foreground-muted">{jCopy.quietHint}</Text>
        <Text className="text-xs leading-relaxed text-foreground-muted">{jCopy.modelHint}</Text>
      </View>

      {failedAction ? (
        <View className="gap-2">
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={failedConflict ? jCopy.conflict : copy.saveError}
            onDismiss={() => setFailedAction(null)}
          />
          {!failedConflict ? (
            <Button
              size="compact"
              label={taskCopy.retry}
              disabled={mutation.busy}
              loading={mutation.busyKey === failedAction.key}
              onPress={() =>
                void submitAction(failedAction.key, failedAction.revision, failedAction.change)
              }
            />
          ) : null}
        </View>
      ) : null}

      <PreferenceSwitchRow
        label={jCopy.autoNotes}
        value={journal.preferences.autoNotes}
        disabled={mutation.busy}
        onChange={(value) => togglePreference("autoNotes", value)}
      />
      <PreferenceSwitchRow
        label={jCopy.autoBriefs}
        value={journal.preferences.autoBriefs}
        disabled={mutation.busy}
        onChange={(value) => togglePreference("autoBriefs", value)}
      />
      <PreferenceSwitchRow
        label={jCopy.importantReminders}
        value={journal.preferences.importantReminders}
        disabled={mutation.busy}
        onChange={(value) => togglePreference("importantReminders", value)}
      />

      <View className="gap-2 border-t border-border-subtle pt-3">
        <View className="flex-row gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-xs font-t3-medium text-foreground-secondary">
              {jCopy.quietFrom}
            </Text>
            <AppTextInput
              accessibilityLabel={jCopy.quietFrom}
              value={fromText}
              onChangeText={(value) => updateQuietField("fromText", value)}
              maxLength={5}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!mutation.busy}
              className="min-h-11 px-3 py-2 text-sm tabular-nums"
            />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-xs font-t3-medium text-foreground-secondary">
              {jCopy.quietUntil}
            </Text>
            <AppTextInput
              accessibilityLabel={jCopy.quietUntil}
              value={untilText}
              onChangeText={(value) => updateQuietField("untilText", value)}
              maxLength={5}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!mutation.busy}
              className="min-h-11 px-3 py-2 text-sm tabular-nums"
            />
          </View>
        </View>
        <Text
          className={cn(
            "text-xs leading-relaxed",
            quietDraft && !quietEval.valid ? "text-danger-foreground" : "text-foreground-muted",
          )}
        >
          {jCopy.quietHours}
        </Text>
        {quietEval.conflict ? (
          <View className="flex-row items-center gap-2">
            <Button
              size="compact"
              label={copy.reload}
              onPress={() => {
                setQuietDraft((current) =>
                  current ? reloadQuietHoursDraft(current, journal) : null,
                );
                setQuietSaveFailed(false);
              }}
            />
            <Text
              accessibilityRole="alert"
              className="min-w-0 flex-1 text-xs text-danger-foreground"
            >
              {jCopy.conflict}
            </Text>
          </View>
        ) : quietSaveFailed ? (
          <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
            {copy.saveError}
          </Text>
        ) : null}
        {quietDraft && (quietEval.dirty || quietSaveFailed) ? (
          <View className="flex-row flex-wrap justify-end gap-2">
            <Button
              size="compact"
              label={copy.cancel}
              disabled={mutation.busy}
              onPress={() => {
                setQuietDraft(null);
                setQuietSaveFailed(false);
              }}
            />
            <Button
              size="compact"
              tone="contrast"
              label={copy.save}
              loading={mutation.busyKey === "quiet"}
              disabled={mutation.busy || !quietEval.valid || quietEval.conflict || !quietEval.dirty}
              onPress={() => void saveQuietHours()}
            />
          </View>
        ) : null}
      </View>

      {journal.briefing !== undefined ? (
        <BriefFocusPreferencesSection
          journal={journal}
          busy={mutation.busy}
          busyKey={mutation.busyKey}
          onRun={mutation.run}
        />
      ) : null}

      {proactiveSupported && journal.feedBrief !== undefined ? (
        <View className="gap-2 border-t border-border-subtle pt-3">
          <View className="flex-row items-baseline justify-between gap-2">
            <Text accessibilityRole="header" className="font-t3-semibold text-sm">
              {pCopy.feedBriefTitle}
            </Text>
            <Text className="text-xs text-foreground-muted tabular-nums">
              {feedBriefText.length}/{PAVRA_FEED_BRIEF_CHARS}
            </Text>
          </View>
          <Text className="text-xs leading-relaxed text-foreground-muted">
            {pCopy.feedBriefHint}
          </Text>
          <AppTextInput
            accessibilityLabel={pCopy.feedBriefTitle}
            placeholder={pCopy.feedBriefPlaceholder}
            value={feedBriefText}
            multiline
            maxLength={PAVRA_FEED_BRIEF_CHARS}
            textAlignVertical="top"
            editable={!mutation.busy}
            onChangeText={(text) => {
              setFeedBriefFailed(false);
              setFeedBriefDraft((current) => ({
                baseRevision: current?.baseRevision ?? journal.revision,
                text,
              }));
            }}
            className="min-h-24 px-3 py-2 text-sm"
          />
          {feedBriefConflict ? (
            <View className="flex-row items-center gap-2">
              <Button
                size="compact"
                label={copy.reload}
                onPress={() => {
                  setFeedBriefDraft(null);
                  setFeedBriefFailed(false);
                }}
              />
              <Text
                accessibilityRole="alert"
                className="min-w-0 flex-1 text-xs text-danger-foreground"
              >
                {jCopy.conflict}
              </Text>
            </View>
          ) : feedBriefFailed ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {copy.saveError}
            </Text>
          ) : null}
          {feedBriefDraft !== null ? (
            <View className="flex-row flex-wrap justify-end gap-2">
              <Button
                size="compact"
                label={copy.cancel}
                disabled={mutation.busy}
                onPress={() => {
                  setFeedBriefDraft(null);
                  setFeedBriefFailed(false);
                }}
              />
              <Button
                size="compact"
                tone="contrast"
                label={copy.save}
                loading={mutation.busyKey === "feedBrief"}
                disabled={mutation.busy || feedBriefConflict}
                onPress={() => void saveFeedBrief()}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="gap-2 border-t border-border-subtle pt-3">
        <Text accessibilityRole="header" className="font-t3-semibold text-sm">
          {jCopy.topics}
        </Text>
        <Text className="text-xs leading-relaxed text-foreground-muted">{jCopy.topicHint}</Text>

        {canAddMoreTopics ? (
          <View className="gap-2">
            <View className="flex-row items-center gap-2">
              <AppTextInput
                accessibilityLabel={jCopy.query}
                placeholder={jCopy.query}
                value={topicText}
                maxLength={PAVRA_TOPIC_CHARS}
                editable={!mutation.busy}
                returnKeyType="done"
                onChangeText={(value) => {
                  setTopicAddFailed(false);
                  setTopicDraft((current) =>
                    value
                      ? { query: value, baseRevision: current?.baseRevision ?? journal.revision }
                      : null,
                  );
                }}
                onSubmitEditing={() => void addTopic()}
                className="min-h-11 min-w-0 flex-1 px-3 py-2 text-sm"
              />
              <Button
                size="compact"
                tone="contrast"
                label={jCopy.addTopic}
                loading={mutation.busyKey === "addTopic"}
                disabled={mutation.busy || !normalizedTopic || topicConflict}
                onPress={() => void addTopic()}
              />
            </View>
            {topicConflict ? (
              <View className="flex-row items-center gap-2">
                <Button
                  size="compact"
                  label={copy.reload}
                  onPress={() => {
                    setTopicAddFailed(false);
                    setTopicDraft((current) =>
                      current ? { ...current, baseRevision: journal.revision } : null,
                    );
                  }}
                />
                <Text
                  accessibilityRole="alert"
                  className="min-w-0 flex-1 text-xs text-danger-foreground"
                >
                  {jCopy.conflict}
                </Text>
              </View>
            ) : topicAddFailed ? (
              <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                {copy.saveError}
              </Text>
            ) : null}
          </View>
        ) : null}

        {journal.topics.map((topic) => {
          const state = topicRefreshState(topic, journal.preferences.autoBriefs, now);
          return (
            <View key={topic.id} className="gap-2 border-t border-border-subtle pt-3">
              <View className="flex-row flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <Text className="min-w-0 shrink font-t3-medium text-sm">{topic.query}</Text>
                {topic.lastCheckedAt ? (
                  <Text className="text-xs text-foreground-muted tabular-nums">
                    {format(topic.lastCheckedAt)}
                  </Text>
                ) : null}
              </View>
              {topic.failed ? (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {jCopy.failedTopic}
                </Text>
              ) : null}
              <View className="flex-row flex-wrap items-center gap-2">
                <Button
                  size="compact"
                  tone={topic.enabled ? "secondary" : "contrast"}
                  icon="globe"
                  label={topic.enabled ? jCopy.disableTopic : jCopy.enableTopic}
                  loading={mutation.busyKey === `enable:${topic.id}`}
                  disabled={mutation.busy}
                  onPress={() =>
                    void submitAction(`enable:${topic.id}`, journal.revision, {
                      action: "enableTopic",
                      id: topic.id,
                      enabled: !topic.enabled,
                    })
                  }
                />
                {topic.enabled ? (
                  <Button
                    size="compact"
                    tone="secondary"
                    icon="arrow.clockwise"
                    label={jCopy[state]}
                    loading={mutation.busyKey === `refresh:${topic.id}`}
                    disabled={mutation.busy || state !== "refresh"}
                    onPress={() =>
                      void submitAction(`refresh:${topic.id}`, journal.revision, {
                        action: "refreshTopic",
                        id: topic.id,
                      })
                    }
                  />
                ) : null}
                <Button
                  size="compact"
                  tone="text"
                  icon="trash"
                  label={copy.remove}
                  loading={mutation.busyKey === `remove:${topic.id}`}
                  disabled={mutation.busy}
                  onPress={() =>
                    void submitAction(`remove:${topic.id}`, journal.revision, {
                      action: "removeTopic",
                      id: topic.id,
                    })
                  }
                />
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function PreferenceSwitchRow({
  label,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
}) {
  return (
    <View className="min-h-11 flex-row items-center justify-between gap-3">
      <Text className="min-w-0 flex-1 text-sm leading-snug">{label}</Text>
      <ThemedSwitch
        accessibilityLabel={label}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
      />
    </View>
  );
}

export function AssistantJournalLibrarySections({
  session,
  tasks,
  expandNotesNonce = 0,
}: {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly expandNotesNonce?: number;
}) {
  const canUpdate = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  if (!canUpdate) return null;
  return (
    <JournalLibraryInner
      key={`${session.threadRef.environmentId}:${session.threadRef.threadId}`}
      session={session}
      tasks={tasks}
      expandNotesNonce={expandNotesNonce}
    />
  );
}

type ConfirmLibraryAction =
  | { readonly kind: "forget"; readonly noteId: string; readonly revision: string }
  | { readonly kind: "unshare"; readonly id: string; readonly revision: string };

function JournalLibraryInner({
  session,
  tasks,
  expandNotesNonce,
}: {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly expandNotesNonce: number;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const taskCopy = pavraTaskCopy(messages);
  const format = useMessageTimeFormatter();
  const journalAtom = projectEnvironment.pavraJournalAtom(session.threadRef);
  const state = useAtomValue(journalAtom);
  const retryLoad = useAtomRefresh(journalAtom);
  const mutation = useJournalMutation(session);
  const [notesExpanded, setNotesExpanded] = useState(() => expandNotesNonce > 0);
  const [prevExpandNotesNonce, setPrevExpandNotesNonce] = useState(expandNotesNonce);
  const [sharedExpanded, setSharedExpanded] = useState(false);
  const [confirming, setConfirming] = useState<ConfirmLibraryAction | null>(null);
  const [actionFailed, setActionFailed] = useState<ConfirmLibraryAction | null>(null);
  const [shareDraft, setShareDraft] = useState<ShareNoteDraft | null>(null);
  const [shareFailed, setShareFailed] = useState(false);
  if (prevExpandNotesNonce !== expandNotesNonce) {
    setPrevExpandNotesNonce(expandNotesNonce);
    if (expandNotesNonce > 0) setNotesExpanded(true);
  }

  const journal =
    state._tag === "Success"
      ? matchingJournalForThread(state.value, session.threadRef.threadId)
      : null;

  if (state._tag === "Failure") {
    return (
      <View className="mb-3 flex-row items-center gap-2 rounded-2xl border border-border-subtle px-3 py-2">
        <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
          {copy.loadError}
        </Text>
        <Button size="compact" label={copy.reload} onPress={retryLoad} />
      </View>
    );
  }
  if (!journal) return null;

  const openShare = (note: PavraJournalNote) => {
    setShareFailed(false);
    setShareDraft({
      noteId: note.id,
      baseRevision: journal.revision,
      initialSummary: note.summary,
      summary: note.summary,
    });
  };

  const confirmAction = async (action: ConfirmLibraryAction) => {
    setActionFailed(null);
    const key = action.kind === "forget" ? `forget:${action.noteId}` : `unshare:${action.id}`;
    const change: PavraJournalChange =
      action.kind === "forget"
        ? { action: "forget", noteId: action.noteId }
        : { action: "unshare", id: action.id };
    const status = await mutation.run(key, action.revision, change);
    if (status === "ok") setConfirming(null);
    else if (status === "failed") setActionFailed(action);
  };

  const submitShare = async () => {
    if (!shareDraft) return;
    if (evaluateShareNoteConflict(shareDraft, journal) !== "none") return;
    const summary = normalizeShareSummary(shareDraft.summary);
    if (!summary) return;
    setShareFailed(false);
    const status = await mutation.run(`share:${shareDraft.noteId}`, shareDraft.baseRevision, {
      action: "share",
      noteId: shareDraft.noteId,
      summary,
    });
    if (status === "ok") setShareDraft(null);
    else if (status === "failed") setShareFailed(true);
  };

  const confirmConflict = confirming !== null && journal.revision !== confirming.revision;
  const failedConflict = actionFailed !== null && journal.revision !== actionFailed.revision;

  return (
    <View className="mb-2 border-b border-border-subtle pb-2">
      {actionFailed ? (
        <View className="mb-2 gap-2">
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={failedConflict ? jCopy.conflict : copy.saveError}
            onDismiss={() => setActionFailed(null)}
          />
          {!failedConflict ? (
            <Button
              size="compact"
              label={taskCopy.retry}
              disabled={mutation.busy}
              onPress={() => void confirmAction(actionFailed)}
            />
          ) : null}
        </View>
      ) : null}

      <CollapsibleHeader
        icon="text.alignleft"
        title={jCopy.notes}
        count={journal.notes.length}
        expanded={notesExpanded}
        onPress={() => setNotesExpanded(!notesExpanded)}
      />
      {notesExpanded ? (
        <View className="gap-2 pb-3 pl-2">
          <Text className="text-xs leading-relaxed text-foreground-muted">{jCopy.privateHint}</Text>
          {!journal.notes.length ? (
            <Text className="py-2 text-sm leading-relaxed text-foreground-muted">
              {jCopy.noNotes}
            </Text>
          ) : null}
          {journal.notes.map((note) => {
            const isConfirming = confirming?.kind === "forget" && confirming.noteId === note.id;
            const noteSource: PavraSource = note.source;
            return (
              <View key={note.id} className="gap-1.5 border-t border-border-subtle pt-3">
                <Text selectable className="text-base leading-relaxed">
                  {note.summary}
                </Text>
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {briefSourceDisplayLabel(noteSource, session, tasks, messages)} ·{" "}
                  {format(note.updatedAt)}
                </Text>
                {isConfirming ? (
                  <View className="gap-2 pt-1">
                    {confirmConflict ? (
                      <View className="flex-row items-center gap-2">
                        <Button
                          size="compact"
                          label={copy.reload}
                          onPress={() =>
                            setConfirming({ ...confirming, revision: journal.revision })
                          }
                        />
                        <Text
                          accessibilityRole="alert"
                          className="min-w-0 flex-1 text-xs text-danger-foreground"
                        >
                          {jCopy.conflict}
                        </Text>
                      </View>
                    ) : null}
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Button
                        size="compact"
                        label={copy.cancel}
                        disabled={mutation.busy}
                        onPress={() => setConfirming(null)}
                      />
                      <Button
                        size="compact"
                        tone="danger"
                        label={jCopy.forget}
                        loading={mutation.busyKey === `forget:${note.id}`}
                        disabled={mutation.busy || confirmConflict}
                        onPress={() => void confirmAction(confirming)}
                      />
                    </View>
                  </View>
                ) : (
                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="compact"
                      tone="secondary"
                      icon="square.and.arrow.up"
                      label={jCopy.share}
                      disabled={mutation.busy}
                      onPress={() => openShare(note)}
                    />
                    <Button
                      size="compact"
                      tone="text"
                      icon="info.circle"
                      label={copy.source}
                      disabled={mutation.busy}
                      onPress={() => session.openSource(noteSource, note.summary)}
                    />
                    <Button
                      size="compact"
                      tone="text"
                      icon="trash"
                      label={jCopy.forget}
                      disabled={mutation.busy}
                      onPress={() =>
                        setConfirming({
                          kind: "forget",
                          noteId: note.id,
                          revision: journal.revision,
                        })
                      }
                    />
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ) : null}

      <CollapsibleHeader
        icon="brain"
        title={jCopy.shared}
        count={journal.shared.length}
        expanded={sharedExpanded}
        onPress={() => setSharedExpanded(!sharedExpanded)}
      />
      {sharedExpanded ? (
        <View className="gap-2 pb-3 pl-2">
          <Text className="text-xs leading-relaxed text-foreground-muted">{jCopy.shareHint}</Text>
          {journal.shared.map((entry) => {
            const isConfirming = confirming?.kind === "unshare" && confirming.id === entry.id;
            return (
              <View key={entry.id} className="gap-1.5 border-t border-border-subtle pt-3">
                <Text selectable className="text-base leading-relaxed">
                  {entry.summary}
                </Text>
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {format(entry.updatedAt)}
                </Text>
                {isConfirming ? (
                  <View className="gap-2 pt-1">
                    {confirmConflict ? (
                      <View className="flex-row items-center gap-2">
                        <Button
                          size="compact"
                          label={copy.reload}
                          onPress={() =>
                            setConfirming({ ...confirming, revision: journal.revision })
                          }
                        />
                        <Text
                          accessibilityRole="alert"
                          className="min-w-0 flex-1 text-xs text-danger-foreground"
                        >
                          {jCopy.conflict}
                        </Text>
                      </View>
                    ) : null}
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Button
                        size="compact"
                        label={copy.cancel}
                        disabled={mutation.busy}
                        onPress={() => setConfirming(null)}
                      />
                      <Button
                        size="compact"
                        tone="danger"
                        label={jCopy.unshare}
                        loading={mutation.busyKey === `unshare:${entry.id}`}
                        disabled={mutation.busy || confirmConflict}
                        onPress={() => void confirmAction(confirming)}
                      />
                    </View>
                  </View>
                ) : (
                  <View className="flex-row flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="compact"
                      tone="text"
                      icon="xmark.circle"
                      label={jCopy.unshare}
                      disabled={mutation.busy}
                      onPress={() =>
                        setConfirming({
                          kind: "unshare",
                          id: entry.id,
                          revision: journal.revision,
                        })
                      }
                    />
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ) : null}

      {shareDraft ? (
        <ShareNoteSheet
          draft={shareDraft}
          journal={journal}
          busy={mutation.busy}
          failed={shareFailed}
          onChange={(summary) => {
            setShareFailed(false);
            setShareDraft({ ...shareDraft, summary });
          }}
          onReload={() => {
            setShareFailed(false);
            setShareDraft(reloadShareNoteDraft(shareDraft, journal));
          }}
          onConfirm={() => void submitShare()}
          onClose={() => {
            setShareFailed(false);
            setShareDraft(null);
          }}
        />
      ) : null}
    </View>
  );
}

function CollapsibleHeader({
  icon,
  title,
  count,
  expanded,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly title: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={count > 0 ? `${title} (${count})` : title}
      accessibilityState={{ expanded }}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-4 py-2 active:opacity-60"
    >
      <SymbolView name={icon} size={23} tintColorClassName="accent-foreground-secondary" />
      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-base">
        {title}
      </Text>
      {count > 0 ? (
        <Text className="text-sm text-foreground-muted tabular-nums">{count}</Text>
      ) : null}
      <SymbolView
        name={expanded ? "chevron.up" : "chevron.down"}
        size={14}
        tintColorClassName="accent-foreground-muted"
      />
    </Pressable>
  );
}

function ShareNoteSheet({
  draft,
  journal,
  busy,
  failed,
  onChange,
  onReload,
  onConfirm,
  onClose,
}: {
  readonly draft: ShareNoteDraft;
  readonly journal: PavraJournal;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly onChange: (summary: string) => void;
  readonly onReload: () => void;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const messages = useMessages();
  const copy = pavraWorkspaceCopy(messages);
  const jCopy = pavraJournalCopy(messages);
  const theme = usePersonalChatTheme();
  const conflict = evaluateShareNoteConflict(draft, journal);
  const normalized = normalizeShareSummary(draft.summary);
  const count = draft.summary.trim().length;

  return (
    <Sheet title={jCopy.share} dismissDisabled={busy} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 14, gap: 14 }}
      >
        <Text className="text-sm leading-relaxed text-foreground-secondary">{jCopy.shareHint}</Text>
        <View className="gap-1.5">
          <AppTextInput
            accessibilityLabel={jCopy.share}
            value={draft.summary}
            multiline
            maxLength={PAVRA_SUMMARY_CHARS}
            textAlignVertical="top"
            className="min-h-28"
            editable={!busy}
            onChangeText={onChange}
          />
          <Text className="text-right text-xs text-foreground-muted tabular-nums">
            {count}/{PAVRA_SUMMARY_CHARS}
          </Text>
        </View>
        {normalized ? (
          <View
            className="gap-1.5 rounded-2xl border p-3.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">{jCopy.preview}</Text>
            <Text className="text-base leading-relaxed">{normalized}</Text>
          </View>
        ) : null}
        {!busy && conflict !== "none" ? (
          <View className="flex-row items-center gap-2">
            {conflict === "changed" ? (
              <Button size="compact" label={copy.reload} onPress={onReload} />
            ) : null}
            <Text
              accessibilityRole="alert"
              className="min-w-0 flex-1 text-sm text-danger-foreground"
            >
              {conflict === "missing" ? copy.unavailable : jCopy.conflict}
            </Text>
          </View>
        ) : null}
        {!busy && conflict === "none" && failed ? (
          <Notice tone="danger" icon="exclamationmark.triangle" message={copy.saveError} />
        ) : null}
        <View className="flex-row flex-wrap justify-end gap-2">
          <Button label={copy.cancel} disabled={busy} onPress={onClose} />
          <Button
            tone="contrast"
            label={jCopy.confirmShare}
            loading={busy}
            disabled={conflict !== "none" || normalized === null}
            onPress={onConfirm}
          />
        </View>
      </SheetScrollView>
    </Sheet>
  );
}
