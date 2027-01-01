import { computeAssistantTabBadges } from "@t3tools/client-runtime/pavra/assistantTabBadges";
import { pavraHostCapabilities } from "@t3tools/client-runtime/pavra/capabilities";
import { routineFailures, pendingReviewsForChat } from "@t3tools/client-runtime/pavra/workspace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { isQuiet } from "@t3tools/client-runtime/pavra/journal";
import { useChatRoutines } from "./useAssistantAttention";
import { AssistantWorkNotice } from "./AssistantWorkNotice";
import { AssistantWorkDialog } from "./AssistantWork";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { visibleReminder, visibleGoalReminder } from "@t3tools/client-runtime/pavra/journal";
import { visibleWatchAlert } from "@t3tools/client-runtime/pavra/tracking";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  assistantTabs,
  saveWorkspaceChange,
  discussionPrompt,
  workspaceActions,
  workspaceHasChat,
  workspaceMatchesThread,
  type AssistantSession,
  type AssistantTab,
  type WorkDraft,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraWorkspaceChange } from "@t3tools/contracts/pavraWorkspace";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { useGT, useMessages } from "gt-react";
import {
  BlocksIcon,
  BellDotIcon,
  EllipsisIcon,
  FolderIcon,
  PanelsTopLeftIcon,
  LightbulbIcon,
  MessageCircleIcon,
  NewspaperIcon,
  SearchIcon,
  SettingsIcon,
  SquareCheckBigIcon,
} from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { openThreadFindOnQuery } from "~/components/chat/threadFindStore";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useNowMinute } from "~/hooks/useNowMinute";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { useQuietThreadShell } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useNavigate } from "@tanstack/react-router";
import { AssistantActionsContext, AssistantSessionContext } from "./AssistantActions";
import { AssistantActivityDialog } from "./AssistantActivity";
import { AssistantDesktopPanel, AssistantDrawer, AssistantEditor } from "./AssistantDrawer";
import {
  ASSISTANT_DESKTOP_MEDIA_QUERY,
  clearAssistantPanelHandOff,
  isAssistantBodyWideForInlineDock,
  peekAssistantPanelHandOff,
  setAssistantPanelHandOff,
  type AssistantPanelState,
} from "./assistantPanelState";
import { AssistantGoalDetailDialog, WatchNotice } from "./AssistantGoalDetail";
import { GoalNotice } from "./AssistantGoals";
import { AssistantPages, type AssistantPageFocus } from "./AssistantPages";
import { useEnvironmentSupportsFamilyChat } from "./familyChatClient";
import { FAMILY_CHATS_PAGE_PATH } from "./familyRoutes";
import {
  FamilyShareActionContext,
  FamilyShareExcerptDialog,
  type FamilyShareTriggerRequest,
} from "./FamilyShareExcerptDialog";
import { AssistantQuickSearchDialog } from "./AssistantQuickSearchDialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { PavraTaskBody, PavraTaskDialog } from "./PavraTaskProgress";
import { SpaceProposalBanner } from "./SpaceProposalCards";
import "./assistant.css";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly tasksSupported: boolean;
  readonly journalSupported?: boolean;
  readonly routinesSupported?: boolean;
  readonly deliveriesSupported?: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onDraft: (prompt: string) => boolean;
  readonly onRevealMessage: (messageId: string) => boolean;
  readonly onSettings: () => void;
  readonly children: ReactNode;
}

const icons = {
  chat: MessageCircleIcon,
  feed: NewspaperIcon,
  ideas: LightbulbIcon,
  goals: SquareCheckBigIcon,
  library: BlocksIcon,
};
const idleJournalAtom = Atom.make(AsyncResult.initial<never, never>());
const WorkspaceContext = createContext<{
  readonly session: AssistantSession;
  readonly tab: AssistantTab;
  readonly show: (tab: AssistantTab) => void;
  readonly pageFocus: AssistantPageFocus | null;
  readonly onConsumePageFocus: (token: number) => void;
  readonly tasksSupported: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly isDesktop: boolean;
  readonly drawer: AssistantPanelState | null;
  readonly onSelectSpace: (spaceId: string | null) => void;
  readonly onPageOpenChange: (open: boolean) => void;
  readonly onSettings: () => void;
  readonly onCloseDrawer: () => void;
} | null>(null);
const AssistantBodyElementContext = createContext<((node: HTMLDivElement | null) => void) | null>(
  null,
);

export function AssistantWorkspace(props: Props) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(props.threadRef.environmentId),
  );
  if (!allowed) return props.children;
  return <PersonalWorkspace {...props} />;
}

function PersonalWorkspace({
  threadRef,
  children,
  tasksSupported,
  journalSupported,
  routinesSupported,
  deliveriesSupported,
  timestampFormat,
  onDraft,
  onRevealMessage,
  onOpenThread,
  onSettings,
}: Props) {
  const copy = pavraWorkspaceCopy(useMessages());
  const { environments } = useEnvironments();
  const hostCaps = pavraHostCapabilities(
    environments.find((entry) => entry.environmentId === threadRef.environmentId)?.serverConfig,
  );
  const registry = useContext(RegistryContext);
  const atom = projectEnvironment.pavraWorkspaceAtom(threadRef);
  const progress = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const update = useAtomCommand(projectEnvironment.pavraUpdateWorkspace, { reportFailure: false });
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const canReadTasks = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
  );
  const canSchedule = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(threadRef.environmentId),
  );
  const canDispatch = useAtomValue(
    projectEnvironment.pavraDispatchTask.permissionAtom(threadRef.environmentId),
  );
  const canSeeMachines = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(threadRef.environmentId),
  );
  const canRetrieve = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(threadRef.environmentId),
  );
  const [work, setWork] = useState<{ readonly draft: WorkDraft | null } | null>(null);
  const [familyShare, setFamilyShare] = useState<FamilyShareTriggerRequest | null>(null);
  const canShareToFamily = useEnvironmentSupportsFamilyChat(threadRef.environmentId);
  const canUseJournal = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(threadRef.environmentId),
  );
  const isDesktop = useMediaQuery(ASSISTANT_DESKTOP_MEDIA_QUERY);
  const assistantBodyRef = useRef<HTMLDivElement>(null);
  const threadKey = scopedThreadKey(threadRef);
  const [tab, show] = useState<AssistantTab>("chat");
  const [pageFocus, setPageFocus] = useState<
    (AssistantPageFocus & { readonly threadKey: string }) | null
  >(null);
  const focusTokenRef = useRef(0);
  const [drawer, setDrawer] = useState<AssistantPanelState | null>(() =>
    peekAssistantPanelHandOff(threadRef),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the one-shot desktop panel handoff after commit so StrictMode double-init reads the same initial state
  useEffect(() => {
    clearAssistantPanelHandOff(threadRef);
  }, [threadRef]);
  const closeDrawer = () => {
    clearAssistantPanelHandOff();
    setDrawer(null);
  };
  const [editor, setEditor] = useState<WorkspaceEditor | null>(null);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [activityThread, setActivityThread] = useState<string | null>(null);
  const [goalDetail, setGoalDetail] = useState<{
    readonly goalId: string;
    readonly threadKey: string;
  } | null>(null);
  const [selected, select] = useState<{
    id: string;
    confirm: boolean;
    threadKey: string;
    title?: string;
  } | null>(null);
  const workspace =
    progress._tag === "Success" && workspaceMatchesThread(progress.value, threadRef.threadId)
      ? progress.value
      : null;
  const threadShell = useQuietThreadShell(threadRef);
  const acknowledgedSeenMarkersRef = useRef<Set<string>>(new Set());
  const inFlightSeenMarkersRef = useRef<Set<string>>(new Set());
  const feedVisitSignaledRef = useRef<string | null>(null);
  const isViewingMainFeed =
    tab === "feed" &&
    workspace !== null &&
    threadRef.threadId === workspace.mainThreadId &&
    hostCaps.muse &&
    journalSupported === true &&
    canUseJournal;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Signal an explicit Feed visit only when the user actually views the main Feed tab while visible and focused, retrying once focus returns and never firing on generic journal badge subscriptions.
  useEffect(() => {
    if (!isViewingMainFeed) {
      feedVisitSignaledRef.current = null;
      return;
    }
    const visitKey = `${threadRef.environmentId}:${threadRef.threadId}`;
    const attemptVisitFeed = () => {
      if (feedVisitSignaledRef.current === visitKey) return;
      const isVisibleAndFocused =
        typeof document === "undefined" ||
        (document.visibilityState === "visible" &&
          (typeof document.hasFocus !== "function" || document.hasFocus()));
      if (!isVisibleAndFocused) return;
      feedVisitSignaledRef.current = visitKey;
      void updateJournal({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          revision: "0".repeat(64),
          change: { action: "visitFeed" },
        },
      });
    };
    attemptVisitFeed();
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const onFocusOrVisible = () => attemptVisitFeed();
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [isViewingMainFeed, threadRef.environmentId, threadRef.threadId, updateJournal]);
  const currentSideChat = workspace?.chats.find((chat) => chat.threadId === threadRef.threadId);
  const isViewingMainChat =
    tab === "chat" && workspace !== null && threadRef.threadId === workspace.mainThreadId;
  const mainActivityToken = threadShell
    ? `${threadShell.latestRun?.runId ?? "none"}:${threadShell.visibleItemCount}:${threadShell.itemCount}:${threadShell.updatedAt}`
    : "init";
  const observedMainSeenAt = (() => {
    if (!threadShell) return null;
    const candidates = [
      threadShell.latestRun?.completedAt,
      threadShell.latestUserMessageAt,
      threadShell.updatedAt,
    ];
    let bestMs = Number.NEGATIVE_INFINITY;
    let bestIso: string | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const ms = Date.parse(candidate);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        bestIso = candidate;
      }
    }
    return bestIso;
  })();
  const currentSideChatSeenMarker =
    tab === "chat" &&
    hostCaps.proactive &&
    currentSideChat &&
    !currentSideChat.archived &&
    currentSideChat.unread === true
      ? `${threadRef.threadId}:${currentSideChat.lastActivityAt ?? currentSideChat.updatedAt}`
      : isViewingMainChat && hostCaps.proactive
        ? `${workspace.mainThreadId}:main:${mainActivityToken}`
        : null;
  const currentObservedSeenAt =
    currentSideChat && !isViewingMainChat
      ? (currentSideChat.lastActivityAt ?? currentSideChat.updatedAt)
      : observedMainSeenAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mark active unread chat seen on server ONLY when tab === "chat", document is visible, and window is focused, tying each receipt to an observed timestamp and preserving successful acknowledgements across unrelated workspace updates.
  useEffect(() => {
    if (!currentSideChatSeenMarker) return;
    let active = true;
    const markerKey = `${threadRef.environmentId}:${currentSideChatSeenMarker}`;
    const attemptMarkSeen = () => {
      if (!active) return;
      if (
        typeof document !== "undefined" &&
        (document.visibilityState !== "visible" ||
          (typeof document.hasFocus === "function" && !document.hasFocus()))
      ) {
        return;
      }
      if (
        acknowledgedSeenMarkersRef.current.has(markerKey) ||
        inFlightSeenMarkersRef.current.has(markerKey)
      ) {
        return;
      }
      const latestWs = registry.get(atom);
      const revision =
        latestWs._tag === "Success" && workspaceMatchesThread(latestWs.value, threadRef.threadId)
          ? latestWs.value.revision
          : 0;
      const seenAt = currentObservedSeenAt ?? new Date().toISOString();
      inFlightSeenMarkersRef.current.add(markerKey);
      void update({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          revision,
          change: {
            action: "markChatSeen",
            targetThreadId: threadRef.threadId,
            seenAt,
          },
        },
      }).then((outcome) => {
        inFlightSeenMarkersRef.current.delete(markerKey);
        if (outcome._tag === "Success") {
          acknowledgedSeenMarkersRef.current.add(markerKey);
        }
      });
    };
    attemptMarkSeen();
    if (typeof document === "undefined") return;
    document.addEventListener("visibilitychange", attemptMarkSeen);
    window.addEventListener("focus", attemptMarkSeen);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", attemptMarkSeen);
      window.removeEventListener("focus", attemptMarkSeen);
    };
  }, [
    atom,
    currentObservedSeenAt,
    currentSideChatSeenMarker,
    registry,
    threadRef.environmentId,
    threadRef.threadId,
    update,
  ]);
  const hasActivity = workspace !== null && workspace.activity?.threadId === threadRef.threadId;
  const hasTracking = workspace !== null && workspace.tracking?.threadId === threadRef.threadId;
  const activityOpen = hasActivity && activityThread === threadKey;
  const canWork =
    routinesSupported === true &&
    hasActivity &&
    tasksSupported &&
    canReadTasks &&
    canSchedule &&
    canDispatch &&
    canSeeMachines;
  if (work && !canWork) setWork(null);
  const openWork = (draft?: WorkDraft) => {
    setEditor(null);
    select(null);
    setActivityThread(null);
    setGoalDetail(null);
    closeDrawer();
    setWork({ draft: draft ?? null });
  };
  const activeGoalId =
    hasTracking && goalDetail && goalDetail.threadKey === threadKey ? goalDetail.goalId : null;
  const activePageFocus = pageFocus && pageFocus.threadKey === threadKey ? pageFocus : null;
  const activeSelected = selected && selected.threadKey === threadKey ? selected : null;
  const edit = (next: WorkspaceEditor | null) => {
    if (next !== null) {
      setGoalDetail(null);
      setActivityThread(null);
    }
    setEditor(next);
  };
  const showTab = (next: AssistantTab) => {
    setPageFocus(null);
    show(next);
  };
  const openActivity = () => {
    closeDrawer();
    setGoalDetail(null);
    setEditor(null);
    setActivityThread(threadKey);
  };
  const closeActivity = () => setActivityThread(null);
  const openGoal = (goalId: string) => {
    closeDrawer();
    setActivityThread(null);
    setEditor(null);
    select(null);
    setGoalDetail({ goalId, threadKey });
  };
  const openFeedPreferences = () => {
    focusTokenRef.current += 1;
    closeDrawer();
    setActivityThread(null);
    setGoalDetail(null);
    setPageFocus({ target: "feed-prefs", token: focusTokenRef.current, threadKey });
    show("feed");
  };
  const openLibraryMemory = () => {
    focusTokenRef.current += 1;
    closeDrawer();
    setActivityThread(null);
    setGoalDetail(null);
    setPageFocus({ target: "library-memory", token: focusTokenRef.current, threadKey });
    show("library");
  };
  const openLibrary = (path?: string, kind?: "file" | "directory", readOnly?: boolean) => {
    if (path) {
      focusTokenRef.current += 1;
      closeDrawer();
      setActivityThread(null);
      setGoalDetail(null);
      setPageFocus({
        target: "library-file",
        path,
        ...(kind ? { kind } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
        token: focusTokenRef.current,
        threadKey,
      });
      show("library");
      return;
    }
    showTab("library");
  };
  const consumePageFocus = (token: number) => {
    setPageFocus((current) => (current && current.token === token ? null : current));
  };
  const executeIdea = async (
    itemId: string,
    target: "side_chat" | "goal" | "space" | undefined,
    journalRevision: string,
  ): Promise<boolean> => {
    const canExecuteNow = () => {
      const liveServerConfig = registry
        .get(environmentPresentations.presentationsAtom)
        .get(threadRef.environmentId)?.serverConfig;
      const liveCaps = pavraHostCapabilities(liveServerConfig);
      return (
        liveCaps.executableIdeas &&
        liveServerConfig?.pavraJournal === true &&
        registry.get(projectEnvironment.pavraUpdateJournal.permissionAtom(threadRef.environmentId))
      );
    };
    if (!canExecuteNow()) {
      return false;
    }
    const outcome = await updateJournal({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        revision: journalRevision,
        change: {
          action: "executeIdea",
          itemId,
          ...(target !== undefined ? { target } : {}),
        },
      },
    });
    if (!canExecuteNow()) {
      return false;
    }
    if (outcome._tag !== "Success") {
      toastManager.add({ type: "error", title: copy.saveError });
      return false;
    }
    return true;
  };
  const activateIdea = async (
    itemId: string,
    target: "chat" | "goal" | "space",
    journalRevision: string,
  ): Promise<boolean> => {
    const canActivateNow = () => {
      const liveServerConfig = registry
        .get(environmentPresentations.presentationsAtom)
        .get(threadRef.environmentId)?.serverConfig;
      const liveCaps = pavraHostCapabilities(liveServerConfig);
      return (
        liveCaps.muse &&
        liveServerConfig?.pavraJournal === true &&
        registry.get(projectEnvironment.pavraUpdateJournal.permissionAtom(threadRef.environmentId))
      );
    };
    if (!canActivateNow()) {
      return false;
    }
    const outcome = await updateJournal({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        revision: journalRevision,
        change: { action: "activateIdea", itemId, target },
      },
    });
    if (!canActivateNow()) {
      return false;
    }
    if (outcome._tag !== "Success") {
      toastManager.add({ type: "error", title: copy.saveError });
      return false;
    }
    return true;
  };
  const save = async (change: PavraWorkspaceChange) => {
    if (!workspace) return false;
    const ok = await saveWorkspaceChange(
      workspace,
      change,
      () => {
        const latest = registry.get(atom);
        return latest._tag === "Success" && workspaceMatchesThread(latest.value, threadRef.threadId)
          ? latest.value
          : null;
      },
      async (revision) => {
        const outcome = await update({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, revision, change },
        });
        return outcome._tag === "Success";
      },
    );
    if (!ok) toastManager.add({ type: "error", title: copy.saveError });
    return ok;
  };
  const openChat = (id: ThreadId) => {
    setWork(null);
    setActivityThread(null);
    setGoalDetail(null);
    setPageFocus(null);
    show("chat");
    const viewingPage =
      journalSupported === true &&
      canUseJournal &&
      drawer !== null &&
      drawer.spaceId !== null &&
      drawer.pageOpen;
    const preserveDesktopPanel =
      isDesktop &&
      drawer !== null &&
      isAssistantBodyWideForInlineDock(assistantBodyRef.current, viewingPage);
    if (preserveDesktopPanel) {
      if (threadRef.threadId !== id) {
        setAssistantPanelHandOff({ environmentId: threadRef.environmentId, threadId: id }, drawer);
      }
    } else {
      closeDrawer();
    }
    if (threadRef.threadId !== id) onOpenThread(id, threadRef.environmentId);
  };
  const openSettings = () => {
    closeDrawer();
    onSettings();
  };
  const selectDrawerSpace = (spaceId: string | null) => {
    setDrawer((current) => (current ? { spaceId, pageOpen: false } : null));
  };
  const setDrawerPageOpen = (pageOpen: boolean) => {
    setDrawer((current) => (current ? { ...current, pageOpen } : null));
  };
  const session: AssistantSession | null = workspace
    ? {
        threadRef,
        workspace,
        deliveriesSupported:
          deliveriesSupported === true && tasksSupported && canReadTasks && canRetrieve,
        ...(canWork ? { routinesSupported: true, openWork } : {}),
        journalSupported: journalSupported === true && canUseJournal,
        tasksSupported: tasksSupported && canReadTasks,
        proactiveSupported: hostCaps.proactive,
        proactiveOutreachSupported: hostCaps.proactiveOutreach,
        executableIdeasSupported: hostCaps.executableIdeas,
        goalBookkeepingSupported: hostCaps.goalBookkeeping,
        interactiveSpacesSupported: hostCaps.interactiveSpaces,
        memorySupported: hostCaps.memory,
        museSupported: hostCaps.muse,
        openQuickSearch: () => setQuickSearchOpen(true),
        openLibrary,
        ...(hostCaps.muse && journalSupported === true && canUseJournal ? { activateIdea } : {}),
        ...(hostCaps.executableIdeas && journalSupported === true && canUseJournal
          ? { executeIdea }
          : {}),
        ...(hasTracking ? { openGoal } : {}),
        save,
        edit,
        openChat,
        openSpace: (spaceId, options) => {
          setActivityThread(null);
          setGoalDetail(null);
          setDrawer({ spaceId, pageOpen: options?.openPage === true });
        },
        draft(text) {
          flushSync(() => showTab("chat"));
          const applied = onDraft(text);
          if (!applied) toastManager.add({ type: "info", title: copy.draftBusy });
          return applied;
        },
        openSource(source, text) {
          if (source.kind === "task") {
            setWork(null);
            if (tasksSupported && canReadTasks) {
              setActivityThread(null);
              setGoalDetail(null);
              select({ id: source.taskId, confirm: false, threadKey, title: text });
            } else toastManager.add({ type: "info", title: copy.unavailable });
            return;
          }
          if (!workspaceHasChat(workspace, source.threadId)) {
            toastManager.add({ type: "info", title: copy.unavailable });
            return;
          }
          flushSync(() => openChat(source.threadId));
          if (source.threadId === threadRef.threadId && onRevealMessage(source.messageId)) return;
          const query = text.trim().split(/\s+/u)[0]?.slice(0, 40);
          if (query)
            openThreadFindOnQuery(
              scopedThreadKey({
                environmentId: threadRef.environmentId,
                threadId: source.threadId,
              }),
              {
                query,
                start: { entryId: source.messageId, occurrence: 0 },
              },
            );
        },
        discuss(entry) {
          flushSync(() => showTab("chat"));
          if (!onDraft(discussionPrompt(copy, entry, workspace))) {
            toastManager.add({ type: "info", title: copy.draftBusy });
          }
        },
      }
    : null;
  const baseActions = workspace
    ? workspaceActions(
        threadRef.threadId,
        workspace,
        () => {
          setActivityThread(null);
          setGoalDetail(null);
          clearAssistantPanelHandOff();
          setDrawer((current) => (current ? null : { spaceId: null, pageOpen: false }));
        },
        () => showTab("library"),
        save,
        edit,
      )
    : null;
  const actions = baseActions
    ? {
        ...baseActions,
        drawerOpen: drawer !== null,
        showChatTab: () => flushSync(() => showTab("chat")),
        openQuickSearch: () => setQuickSearchOpen(true),
        ...(hasActivity ? { openActivity, compactHeader: tab !== "chat" } : {}),
      }
    : null;
  const openFamilyShare = (request: FamilyShareTriggerRequest) => {
    if (!canShareToFamily) return;
    closeDrawer();
    setEditor(null);
    setActivityThread(null);
    setGoalDetail(null);
    setFamilyShare(request);
  };
  const onBodyElement = (node: HTMLDivElement | null) => {
    assistantBodyRef.current = node;
  };
  return (
    <AssistantActionsContext value={actions}>
      <AssistantSessionContext value={session}>
        <FamilyShareActionContext value={canShareToFamily ? openFamilyShare : null}>
          <AssistantBodyElementContext value={onBodyElement}>
            <WorkspaceContext
              value={
                session
                  ? {
                      session,
                      tab,
                      show: showTab,
                      pageFocus: activePageFocus,
                      onConsumePageFocus: consumePageFocus,
                      tasksSupported: tasksSupported && canReadTasks,
                      timestampFormat,
                      isDesktop,
                      drawer,
                      onSelectSpace: selectDrawerSpace,
                      onPageOpenChange: setDrawerPageOpen,
                      onSettings: openSettings,
                      onCloseDrawer: closeDrawer,
                    }
                  : null
              }
            >
              {children}
              {!session && progress._tag !== "Initial" && (
                <div
                  className="absolute inset-x-0 top-16 z-10 mx-auto flex w-fit max-w-full items-center justify-center gap-2 rounded-xl border border-border bg-background px-3 py-2 text-sm"
                  role="alert"
                >
                  {copy.loadError}
                  <Button size="sm" variant="outline" onClick={retry}>
                    {copy.reload}
                  </Button>
                </div>
              )}
            </WorkspaceContext>
          </AssistantBodyElementContext>
          {session && canWork && work && (
            <AssistantWorkDialog
              session={session}
              draft={work.draft}
              onClose={() => setWork(null)}
            />
          )}
          {session && !isDesktop && drawer && (
            <AssistantDrawer
              spaceId={drawer.spaceId}
              pageOpen={drawer.pageOpen}
              onSelectSpace={selectDrawerSpace}
              onPageOpenChange={setDrawerPageOpen}
              session={session}
              onSettings={openSettings}
              onClose={closeDrawer}
            />
          )}
          {session && actions && activityOpen && (
            <AssistantActivityDialog
              key={threadKey}
              session={session}
              tasksSupported={tasksSupported && canReadTasks}
              timestampFormat={timestampFormat}
              editIdentity={actions.editIdentity}
              onOpenPreferences={openFeedPreferences}
              onOpenMemory={openLibraryMemory}
              onClose={closeActivity}
            />
          )}
          {session && activeGoalId && (
            <AssistantGoalDetailDialog
              key={`${threadKey}:${activeGoalId}`}
              session={session}
              goalId={activeGoalId}
              timestampFormat={timestampFormat}
              onClose={() => setGoalDetail(null)}
            />
          )}
          {session && editor && (
            <AssistantEditor editor={editor} session={session} onClose={() => edit(null)} />
          )}
          {session && quickSearchOpen && (
            <AssistantQuickSearchDialog
              session={session}
              timestampFormat={timestampFormat}
              onClose={() => setQuickSearchOpen(false)}
            />
          )}
          {session && canShareToFamily && familyShare ? (
            <FamilyShareWorkspaceDialog
              key={`${threadRef.environmentId}:${familyShare.threadId}:${familyShare.initialMessageId ?? ""}`}
              environmentId={threadRef.environmentId}
              request={familyShare}
              assistantDisplayName={session.workspace.displayName}
              onClose={() => setFamilyShare(null)}
            />
          ) : null}
          {session && activeSelected && tasksSupported && canReadTasks && (
            <LiveTaskSource
              key={threadKey}
              session={session}
              threadRef={threadRef}
              timestampFormat={timestampFormat}
              selection={activeSelected}
              select={(next) =>
                select(
                  next
                    ? {
                        ...next,
                        threadKey,
                        ...(activeSelected.title ? { title: activeSelected.title } : {}),
                      }
                    : null,
                )
              }
              onOpenThread={onOpenThread}
            />
          )}
        </FamilyShareActionContext>
      </AssistantSessionContext>
    </AssistantActionsContext>
  );
}

function FamilyShareWorkspaceDialog({
  environmentId,
  request,
  assistantDisplayName,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: FamilyShareTriggerRequest;
  readonly assistantDisplayName: string;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  return (
    <FamilyShareExcerptDialog
      environmentId={environmentId}
      sourceThreadId={request.threadId}
      initialTitle={request.initialTitle}
      initialMessageId={request.initialMessageId}
      initialExcerptText={request.initialExcerptText}
      assistantDisplayName={assistantDisplayName}
      onShared={({ roomId, environmentId: sharedEnvironmentId }) => {
        void navigate({
          to: FAMILY_CHATS_PAGE_PATH,
          search: { roomId, environmentId: sharedEnvironmentId },
        });
      }}
      onClose={onClose}
    />
  );
}

function TaskSourceDialog({
  session,
  threadRef,
  taskId,
  taskTitle,
  timestampFormat,
  onOpenThread,
  onClose,
}: Pick<Props, "threadRef" | "onOpenThread" | "timestampFormat"> & {
  readonly session: AssistantSession;
  readonly taskId: string;
  readonly taskTitle?: string;
  readonly onClose: () => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const title =
    taskTitle?.trim() ||
    session.workspace.activity?.links.find((link) => link.taskId === taskId)?.title ||
    copy.source;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle dir="auto">
            <span className="line-clamp-3 wrap-anywhere">{title}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <PavraTaskBody
              threadRef={threadRef}
              task={taskId}
              timestampFormat={timestampFormat}
              onOpenThread={(id, environmentId) => {
                onClose();
                onOpenThread(id, environmentId);
              }}
            />
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function LiveTaskSource({
  session,
  threadRef,
  selection,
  select,
  timestampFormat,
  onOpenThread,
}: Pick<Props, "threadRef" | "onOpenThread" | "timestampFormat"> & {
  readonly session: AssistantSession;
  readonly selection: { id: string; confirm: boolean; title?: string };
  readonly select: (value: { id: string; confirm: boolean } | null) => void;
}) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(threadRef));
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(threadRef.environmentId),
  );
  const task =
    progress._tag === "Success" ? progress.value.find((row) => row.id === selection.id) : undefined;
  if (!task)
    return (
      <TaskSourceDialog
        session={session}
        threadRef={threadRef}
        timestampFormat={timestampFormat}
        onOpenThread={onOpenThread}
        taskId={selection.id}
        {...(selection.title ? { taskTitle: selection.title } : {})}
        onClose={() => select(null)}
      />
    );
  return (
    <PavraTaskDialog
      key={task.id}
      threadRef={threadRef}
      task={task}
      timestampFormat={timestampFormat}
      onOpenThread={onOpenThread}
      canCancel={canCancel}
      selection={selection}
      select={select}
    />
  );
}

function JournalNotice({ session }: { readonly session: AssistantSession }) {
  const m = useMessages();
  const labels = pavraJournalCopy(m);
  const { threadRef, workspace } = session;
  const routines = useChatRoutines(session);
  const failed = routineFailures(routines, threadRef.threadId)[0];
  const pendingSchedule = routines?.proposals[0];
  const archived = workspace.chats.some(
    (row) => row.threadId === threadRef.threadId && row.archived,
  );
  const progress = useAtomValue(projectEnvironment.pavraJournalAtom(threadRef));
  const update = useAtomCommand(projectEnvironment.pavraUpdateJournal, { reportFailure: false });
  const now = new Date(useNowMinute() + ":00Z");
  const [pending, setPending] = useState(false);
  const spaceId = workspace.chats.find(
    (item) => item.threadId === threadRef.threadId && item.pageEditor,
  )?.spaceId;
  const journal =
    progress._tag === "Success" && progress.value.threadId === threadRef.threadId
      ? progress.value
      : null;
  const localMinutes = now.getHours() * 60 + now.getMinutes();
  const goal = journal && visibleGoalReminder(workspace, journal, localMinutes);
  const item =
    !goal && journal && visibleReminder(journal, localMinutes, now.getTime(), threadRef.threadId);
  const watchGoal =
    !goal && !item && journal && workspace.tracking?.threadId === threadRef.threadId
      ? visibleWatchAlert(session, journal, localMinutes)
      : null;
  const quiet = !journal || isQuiet(journal, localMinutes);
  const available =
    !archived && !goal && !item && !watchGoal && !pendingReviewsForChat(session).length;
  const issue =
    available && !pendingSchedule && !quiet && journal?.preferences.importantReminders && failed;
  const acknowledge = async () => {
    if (!journal || !item || pending) return;
    setPending(true);
    const result = await update({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        revision: journal.revision,
        change: { action: "acknowledge", itemId: item.id },
      },
    });
    setPending(false);
    if (result._tag !== "Success")
      toastManager.add({ type: "error", title: pavraWorkspaceCopy(m).saveError });
  };
  if (!issue && !spaceId && !item && !goal && !watchGoal) return null;
  return (
    <div className="mx-auto flex w-full max-w-2xl shrink-0 items-center justify-center gap-2 px-3 pb-1">
      {spaceId && (
        <Button variant="outline" size="sm" onClick={() => session.openSpace(spaceId)}>
          <PanelsTopLeftIcon />
          {labels.page}
        </Button>
      )}
      {routines && issue && (
        <AssistantWorkNotice
          session={session}
          revision={routines.revision}
          issue={issue}
          key={issue.routine.id + issue.at}
        />
      )}
      {goal && <GoalNotice key={goal.id} session={session} goal={goal} />}
      {item && (
        <>
          <button
            type="button"
            aria-live="polite"
            className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 text-start text-sm"
            onClick={() => {
              if (item.source.kind === "task") session.openSource(item.source, item.title);
            }}
          >
            <BellDotIcon className="size-4 shrink-0 text-warning-foreground" />
            <span className="truncate">
              {labels.important} · {item.title}
            </span>
          </button>
          <Button
            variant="ghost-muted"
            size="sm"
            disabled={pending}
            onClick={() => void acknowledge()}
          >
            {labels.acknowledge}
          </Button>
        </>
      )}
      {watchGoal && <WatchNotice key={watchGoal.id} session={session} goal={watchGoal} />}
    </div>
  );
}

export function AssistantChatBody({ children }: { readonly children: ReactNode }) {
  const model = useContext(WorkspaceContext);
  const onBodyElement = useContext(AssistantBodyElementContext);
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const gt = useGT();
  const reading = model !== null && model.tab !== "chat";
  const journalAtom =
    model?.session.journalSupported === true
      ? projectEnvironment.pavraJournalAtom(model.session.threadRef)
      : idleJournalAtom;
  const journalState = useAtomValue(journalAtom);
  const badgeJournal =
    model?.session.journalSupported === true &&
    journalState._tag === "Success" &&
    journalState.value.threadId === model.session.threadRef.threadId
      ? journalState.value
      : null;
  const tabBadges = model
    ? computeAssistantTabBadges({
        workspace: model.session.workspace,
        journal: badgeJournal,
        threadId: model.session.threadRef.threadId,
        activeTab: model.tab,
      })
    : { chat: false, chatUnreadCount: 0, feed: false, ideas: false, goals: false };
  if (!model) {
    return <div className="relative flex min-h-0 min-w-0 flex-1">{children}</div>;
  }
  const scrollChatToLatest = () => {
    const scroller = document.querySelector<HTMLElement>(
      "[data-pavra-assistant-body] [data-messages-scroller], [data-pavra-assistant-body] [role='log']",
    );
    if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  };
  return (
    <div
      ref={onBodyElement}
      data-pavra-assistant-body=""
      className="@container/assistant-body relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {model.isDesktop && model.drawer !== null && (
        <AssistantDesktopPanel
          session={model.session}
          spaceId={model.drawer.spaceId}
          pageOpen={model.drawer.pageOpen}
          onSelectSpace={model.onSelectSpace}
          onPageOpenChange={model.onPageOpenChange}
          onSettings={model.onSettings}
          onClose={model.onCloseDrawer}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {model.tab === "chat" && model.session.journalSupported && (
          <JournalNotice session={model.session} />
        )}
        {model.tab === "chat" && model.session.interactiveSpacesSupported && (
          <SpaceProposalBanner session={model.session} />
        )}
        <div
          className={cn("relative flex min-h-0 min-w-0 flex-1", reading && "hidden")}
          inert={reading}
        >
          {children}
        </div>
        {model.tab !== "chat" && (
          <div
            key={model.tab}
            data-pavra-page-enter=""
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <AssistantPages
              tab={model.tab}
              session={model.session}
              pageFocus={model.pageFocus}
              onConsumePageFocus={model.onConsumePageFocus}
              tasksSupported={model.tasksSupported}
              timestampFormat={model.timestampFormat}
            />
          </div>
        )}
        <nav
          aria-label={model.session.workspace.displayName}
          className="@container mx-auto grid w-full max-w-xl shrink-0 grid-cols-6 items-center gap-1 px-3 pt-1"
          style={{ paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
        >
          {assistantTabs.map((tab) => {
            const Icon = icons[tab];
            const active = model.tab === tab;
            const hasUnreadDot =
              (tab === "chat" && tabBadges.chat) ||
              (!active &&
                ((tab === "feed" && tabBadges.feed) ||
                  (tab === "ideas" && tabBadges.ideas) ||
                  (tab === "goals" && tabBadges.goals)));
            return (
              <button
                key={tab}
                type="button"
                aria-label={
                  tab === "chat" && tabBadges.chat ? pcopy.chatNewMessagesBadge : copy[tab]
                }
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-2xl text-sm outline-none motion-safe:transition-[background-color,color] motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring hover:text-foreground",
                  active
                    ? "font-medium text-foreground @min-[30rem]:bg-foreground/8"
                    : "text-muted-foreground",
                )}
                onClick={() => {
                  if (tab === "chat" && active) scrollChatToLatest();
                  else model.show(tab);
                }}
              >
                <span
                  className={cn(
                    "relative inline-flex h-8 w-12 max-w-full items-center justify-center rounded-full motion-safe:transition-colors motion-safe:duration-150 @min-[30rem]:size-auto",
                    active && "@max-[30rem]:bg-foreground/10",
                  )}
                >
                  <Icon
                    aria-hidden
                    className="size-5.5 @min-[30rem]:size-4.5"
                    strokeWidth={active ? 2.6 : 1.8}
                    fill={active && (tab === "chat" || tab === "ideas") ? "currentColor" : "none"}
                  />
                  {hasUnreadDot && (
                    <span
                      aria-hidden="true"
                      data-pavra-tab-badge={tab}
                      className="absolute right-2 top-0.5 size-2 rounded-full bg-primary @min-[30rem]:-right-1 @min-[30rem]:-top-0.5"
                    />
                  )}
                </span>
                <span className="hidden @min-[30rem]:inline">
                  {tab === "feed"
                    ? gt({ context: "short label for the assistant activity feed" })`Feed`
                    : copy[tab]}
                </span>
              </button>
            );
          })}
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={pcopy.moreTab}
                  className="flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-2xl text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <EllipsisIcon aria-hidden className="size-5.5 @min-[30rem]:size-4.5" />
              <span className="hidden @min-[30rem]:inline">{pcopy.moreTab}</span>
            </MenuTrigger>
            <MenuPopup align="end" side="top">
              {model.session.openQuickSearch && (
                <MenuItem onClick={model.session.openQuickSearch}>
                  <SearchIcon aria-hidden />
                  {pcopy.searchPavra}
                </MenuItem>
              )}
              {model.session.workspace.spaces.slice(0, 4).map((space) => (
                <MenuItem key={space.id} onClick={() => model.session.openSpace(space.id)}>
                  <FolderIcon aria-hidden />
                  {space.title}
                </MenuItem>
              ))}
              {model.session.workspace.chats
                .filter((c) => !c.archived)
                .slice(0, 3)
                .map((chat) => (
                  <MenuItem
                    key={chat.threadId}
                    onClick={() => model.session.openChat(chat.threadId)}
                  >
                    <MessageCircleIcon aria-hidden />
                    {chat.title}
                  </MenuItem>
                ))}
              <MenuSeparator />
              <MenuItem onClick={model.onSettings}>
                <SettingsIcon aria-hidden />
                {copy.settings}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </nav>
      </div>
    </div>
  );
}
