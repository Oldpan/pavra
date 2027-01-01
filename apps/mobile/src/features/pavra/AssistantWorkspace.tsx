import * as Haptics from "expo-haptics";
import { computeAssistantTabBadges } from "@t3tools/client-runtime/pavra/assistantTabBadges";
import { routineFailures } from "@t3tools/client-runtime/pavra/workspace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { isQuiet } from "@t3tools/client-runtime/pavra/journal";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { useChatRoutines } from "./useAssistantAttention";
import { AssistantWorkNotice } from "./AssistantWorkNotice";
import { AssistantWorkSheet } from "./AssistantWork";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import IconMessageCircle from "@tabler/icons-react-native/IconMessageCircle";
import IconNews from "@tabler/icons-react-native/IconNews";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import IconApps from "@tabler/icons-react-native/IconApps";
import { isPavraTaskProgressSupported } from "@t3tools/client-runtime/pavra/taskProgress";
import {
  isPavraExecutableIdeasSupported,
  pavraHostCapabilities,
} from "@t3tools/client-runtime/pavra/capabilities";
import { visibleReminder, visibleGoalReminder } from "@t3tools/client-runtime/pavra/journal";
import { visibleWatchAlert } from "@t3tools/client-runtime/pavra/tracking";
import {
  assistantTabs,
  saveWorkspaceChange,
  pendingReviewsForChat,
  routineForReview,
  discussionPrompt,
  workspaceActions,
  workspaceHasChat,
  workspaceMatchesThread,
  type AssistantGoal,
  type AssistantSession,
  type AssistantTab,
  type WorkDraft,
  type WorkspaceEditor,
} from "@t3tools/client-runtime/pavra/workspace";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isPavraPersonalThread } from "@t3tools/contracts/pavraAssistant";
import type { PavraWorkspaceChange } from "@t3tools/contracts/pavraWorkspace";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Keyboard, Pressable, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  FadeIn,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useHardwareBack } from "../../lib/backHandler";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ThreadDetailScreenProps } from "../threads/ThreadDetailScreen";
import {
  clearThreadMessageHighlight,
  requestThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { linkedThreadStep } from "../../lib/android-workspace-navigation";
import {
  AssistantActionsContext,
  AssistantDraftContext,
  AssistantNameContext,
  AssistantSessionContext,
  useAssistantDraft,
} from "./AssistantActions";
import { AssistantActivitySheet, PlanProposalNotice } from "./AssistantActivity";
import { resolveProposalViewSelection, type ActivitySheetState } from "./AssistantActivity.logic";
import { AssistantDrawer, AssistantEditor } from "./AssistantDrawer";
import { AssistantGoalDetailSheet } from "./AssistantGoalDetail";
import { GoalNotice } from "./AssistantGoals";
import { AssistantPages } from "./AssistantPages";
import { AssistantQuickSearchSheet } from "./AssistantQuickSearchSheet";
import { PavraTaskSheet } from "./PavraTaskProgressCard";
import { PersonalChatSearchBar } from "./PersonalChatSearchBar";
import { SpaceProposalBanner } from "./SpaceProposalBanner";
import { usePersonalChatTheme } from "./PersonalChatTheme";

interface Props {
  readonly screen: ThreadDetailScreenProps;
  readonly header: ReactNode;
  readonly children: ReactNode;
}

export function AssistantWorkspace(props: Props) {
  const allowed = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(props.screen.environmentId),
  );
  if (!allowed)
    return (
      <>
        {props.header}
        <ScreenContent surface="canvas">{props.children}</ScreenContent>
      </>
    );
  return (
    <PersonalWorkspace
      key={`${props.screen.environmentId}:${props.screen.selectedThread.id}`}
      {...props}
    />
  );
}

const icons = {
  chat: IconMessageCircle,
  feed: IconNews,
  ideas: IconBulb,
  goals: IconCheckbox,
  library: IconApps,
};
const idleJournalAtom = Atom.make(AsyncResult.initial<never, never>());
const PAGE_ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const TAB_PILL_WIDTH = 56;
const TAB_PILL_SPRING = {
  damping: 22,
  stiffness: 320,
  mass: 0.65,
  reduceMotion: ReduceMotion.System,
} as const;

function PersonalWorkspace({ header, children, screen }: Props) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const focused = useIsFocused();
  const navigation = useNavigation();
  const keyboard = useKeyboardState((state) => state.isVisible);
  const insets = useSafeAreaInsets();
  const { surface, foreground, timestampColor, controlFill } = usePersonalChatTheme();
  const { environmentId, selectedThread } = screen;
  const threadId = selectedThread.id;
  const threadRef: ScopedThreadRef = { environmentId, threadId };
  const registry = useContext(RegistryContext);
  const atom = projectEnvironment.pavraWorkspaceAtom(threadRef);
  const state = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const update = useAtomCommand(projectEnvironment.pavraUpdateWorkspace, { reportFailure: false });
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const canReadTasks = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(environmentId),
  );
  const canSchedule = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(environmentId),
  );
  const canDispatch = useAtomValue(
    projectEnvironment.pavraDispatchTask.permissionAtom(environmentId),
  );
  const canSeeMachines = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(environmentId),
  );
  const canRetrieve = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(environmentId),
  );
  const [work, setWork] = useState<{ readonly draft: WorkDraft | null } | null>(null);
  const canUseJournal = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(environmentId),
  );
  const canFamilyChatCommand = useAtomValue(
    projectEnvironment.pavraFamilyChatCommand.permissionAtom(environmentId),
  );
  const canFamilyChatSubscribe = useAtomValue(
    projectEnvironment.pavraFamilyChatSubscribe.permissionAtom(environmentId),
  );
  const familyChatSupported =
    isPavraPersonalThread(threadId) &&
    screen.serverConfig?.pavraFamily === true &&
    screen.serverConfig?.pavraFamilyChat === true &&
    canFamilyChatCommand &&
    canFamilyChatSubscribe;
  const [tab, setTab] = useState<AssistantTab>("chat");
  const [drawer, setDrawer] = useState<{
    readonly spaceId: string | null;
    readonly pageOpen?: boolean;
  } | null>(null);
  const [editor, edit] = useState<WorkspaceEditor | null>(null);
  const [selectedTask, setSelectedTask] = useState<{
    readonly id: string;
    readonly title?: string;
  } | null>(null);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [activitySheet, setActivitySheet] = useState<ActivitySheetState | null>(null);
  const [openPreferencesNonce, setOpenPreferencesNonce] = useState(0);
  const [openMemoryNonce, setOpenMemoryNonce] = useState(0);
  const [libraryReveal, setLibraryReveal] = useState<{
    readonly path: string;
    readonly kind?: "file" | "directory";
    readonly readOnly?: boolean;
    readonly token: number;
  } | null>(null);
  const libraryRevealTokenRef = useRef(0);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track OS app foreground state so backgrounded sessions never mark incoming chat messages seen.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppActive(nextState === "active");
    });
    return () => subscription.remove();
  }, []);
  const { ref: draft, insert } = useAssistantDraft();
  const hostCaps = pavraHostCapabilities(screen.serverConfig);
  const museSupported = screen.serverConfig?.pavraMuse === true;
  const workspace =
    state._tag === "Success" && workspaceMatchesThread(state.value, threadId) ? state.value : null;
  const acknowledgedSeenMarkersRef = useRef<Set<string>>(new Set());
  const inFlightSeenMarkersRef = useRef<Set<string>>(new Set());
  const feedVisitSignaledRef = useRef<string | null>(null);
  const isMainChat = workspace !== null && threadId === workspace.mainThreadId;
  const isOnMainFeedTab =
    tab === "feed" &&
    isMainChat &&
    museSupported &&
    screen.serverConfig?.pavraJournal === true &&
    canUseJournal;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reset the Feed visit marker only when leaving the main Feed tab or switching conversations, never on transient backgrounding or screen blur.
  useEffect(() => {
    if (!isOnMainFeedTab) {
      feedVisitSignaledRef.current = null;
    }
  }, [isOnMainFeedTab]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Signal an explicit Feed visit only when the user actually views the main Feed tab in the foreground, never on generic journal badge subscriptions or background/resume of the same visit.
  useEffect(() => {
    if (!isOnMainFeedTab || !appActive || !focused) return;
    const visitKey = `${environmentId}:${threadId}`;
    if (feedVisitSignaledRef.current === visitKey) return;
    feedVisitSignaledRef.current = visitKey;
    void updateJournal({
      environmentId,
      input: {
        threadId,
        revision: "0".repeat(64),
        change: { action: "visitFeed" },
      },
    });
  }, [appActive, environmentId, focused, isOnMainFeedTab, threadId, updateJournal]);
  const currentSideChat = workspace?.chats.find((chat) => chat.threadId === threadId);
  const mainActivityToken = `${selectedThread.latestRun?.runId ?? "none"}:${selectedThread.visibleItemCount}:${selectedThread.itemCount}:${selectedThread.updatedAt}`;
  const observedMainSeenAt = (() => {
    const candidates = [
      selectedThread.latestRun?.completedAt,
      selectedThread.latestUserMessageAt,
      selectedThread.updatedAt,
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
  const currentChatSeenMarker =
    hostCaps.proactive && appActive && focused && tab === "chat" && workspace
      ? isMainChat
        ? `${threadId}:main:${mainActivityToken}`
        : currentSideChat && !currentSideChat.archived && currentSideChat.unread === true
          ? `${threadId}:${currentSideChat.lastActivityAt ?? currentSideChat.updatedAt}`
          : null
      : null;
  const currentObservedSeenAt =
    !isMainChat && currentSideChat
      ? (currentSideChat.lastActivityAt ?? currentSideChat.updatedAt)
      : observedMainSeenAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mark active unread main or side chat seen on server only while focused on the chat tab, tying each receipt to an observed timestamp and preserving successful acknowledgements across backgrounding or unrelated workspace updates.
  useEffect(() => {
    if (!currentChatSeenMarker) return;
    const markerKey = `${environmentId}:${currentChatSeenMarker}`;
    if (
      acknowledgedSeenMarkersRef.current.has(markerKey) ||
      inFlightSeenMarkersRef.current.has(markerKey)
    ) {
      return;
    }
    const latestWs = registry.get(atom);
    const revision =
      latestWs._tag === "Success" && workspaceMatchesThread(latestWs.value, threadId)
        ? latestWs.value.revision
        : 0;
    const seenAt = currentObservedSeenAt ?? new Date().toISOString();
    inFlightSeenMarkersRef.current.add(markerKey);
    void update({
      environmentId,
      input: {
        threadId,
        revision,
        change: {
          action: "markChatSeen",
          targetThreadId: threadId,
          seenAt,
        },
      },
    }).then((outcome) => {
      inFlightSeenMarkersRef.current.delete(markerKey);
      if (outcome._tag === "Success") {
        acknowledgedSeenMarkersRef.current.add(markerKey);
      }
    });
  }, [
    atom,
    currentChatSeenMarker,
    currentObservedSeenAt,
    environmentId,
    registry,
    threadId,
    update,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear search highlight when switching threads or unmounting (PersonalWorkspace remounts per thread key).
  useEffect(() => {
    const key = scopedThreadKey(environmentId, threadId);
    clearThreadMessageHighlight(key);
    return () => {
      clearThreadMessageHighlight(key);
    };
  }, [environmentId, threadId]);
  const hasActivity = workspace !== null && workspace.activity?.threadId === threadId;
  const hasTracking = workspace !== null && workspace.tracking?.threadId === threadId;
  const tasksSupported =
    canReadTasks &&
    workspace !== null &&
    isPavraTaskProgressSupported({
      threadId,
      serverConfig: screen.serverConfig,
    });
  const [prevTasksSupported, setPrevTasksSupported] = useState(tasksSupported);
  if (prevTasksSupported !== tasksSupported) {
    setPrevTasksSupported(tasksSupported);
    if (!tasksSupported) setSelectedTask(null);
  }
  const [prevHasActivity, setPrevHasActivity] = useState(hasActivity);
  if (prevHasActivity !== hasActivity) {
    setPrevHasActivity(hasActivity);
    if (!hasActivity) setActivitySheet(null);
  }
  const canWork =
    screen.serverConfig?.pavraHost?.routines === true &&
    hasActivity &&
    tasksSupported &&
    canReadTasks &&
    canSchedule &&
    canDispatch &&
    canSeeMachines;
  if (work && !canWork) setWork(null);
  const openWork = (draft?: WorkDraft) => {
    Keyboard.dismiss();
    edit(null);
    setSelectedTask(null);
    setActivitySheet(null);
    setSelectedGoalId(null);
    setQuickSearchOpen(false);
    setDrawer(null);
    setWork({ draft: draft ?? null });
  };
  const openQuickSearch = () => {
    Keyboard.dismiss();
    setDrawer(null);
    edit(null);
    setWork(null);
    setSelectedTask(null);
    setSelectedGoalId(null);
    setActivitySheet(null);
    setQuickSearchOpen(true);
  };
  const activeGoalId =
    hasTracking &&
    selectedGoalId !== null &&
    workspace.goals.some((row) => row.id === selectedGoalId)
      ? selectedGoalId
      : null;
  if (selectedGoalId !== null && activeGoalId === null) {
    setSelectedGoalId(null);
  }
  const pendingProposals = hasActivity ? pendingReviewsForChat({ workspace, threadRef }) : [];
  const resolvedActivitySheet =
    hasActivity && activitySheet
      ? resolveProposalViewSelection(pendingProposals, activitySheet)
      : null;
  if (hasActivity && activitySheet !== null && activitySheet !== resolvedActivitySheet) {
    setActivitySheet(resolvedActivitySheet);
  }
  const show = (next: AssistantTab) => {
    if (next !== tab) void Haptics.selectionAsync();
    if (next !== "chat") {
      Keyboard.dismiss();
      setChatSearchOpen(false);
      clearThreadMessageHighlight(scopedThreadKey(environmentId, threadId));
    }
    setTab(next);
    if (next !== "feed") setOpenPreferencesNonce(0);
    if (next !== "library") {
      setOpenMemoryNonce(0);
      setLibraryReveal(null);
    }
    setQuickSearchOpen(false);
    setSelectedTask(null);
    setSelectedGoalId(null);
    setActivitySheet(null);
  };
  useHardwareBack(
    tab !== "chat" &&
      !drawer &&
      !editor &&
      !work &&
      !quickSearchOpen &&
      !selectedTask &&
      !activeGoalId &&
      !resolvedActivitySheet,
    () => {
      show("chat");
      return true;
    },
  );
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
    if (!ok && navigation.isFocused()) Dialog.alert(copy.saveError);
    return ok && navigation.isFocused();
  };
  const openChat = (id: ThreadId) => {
    setWork(null);
    setDrawer(null);
    edit(null);
    setQuickSearchOpen(false);
    setSelectedTask(null);
    setSelectedGoalId(null);
    setActivitySheet(null);
    setChatSearchOpen(false);
    clearThreadMessageHighlight(scopedThreadKey(environmentId, threadId));
    show("chat");
    if (id === threadId) return;
    const target = { environmentId, threadId: id };
    const stack = navigation.getState();
    const step = stack ? linkedThreadStep(stack, target) : "push";
    if (step === "pop") navigation.dispatch(StackActions.pop());
    else if (step === "push") navigation.dispatch(StackActions.push("Thread", target));
  };
  const baseActions = workspace
    ? workspaceActions(
        threadId,
        workspace,
        () => {
          Keyboard.dismiss();
          setSelectedGoalId(null);
          setActivitySheet(null);
          setDrawer({ spaceId: null });
        },
        () => show("library"),
        save,
        edit,
      )
    : null;
  const actions =
    baseActions && hasActivity
      ? {
          ...baseActions,
          compactHeader: tab !== "chat",
          openQuickSearch,
          openActivity: () => {
            Keyboard.dismiss();
            setDrawer(null);
            edit(null);
            setQuickSearchOpen(false);
            setSelectedTask(null);
            setSelectedGoalId(null);
            setActivitySheet({ mode: "status", tab: "activity", proposalId: null });
          },
        }
      : baseActions
        ? { ...baseActions, openQuickSearch }
        : null;
  const executeIdea = async (
    itemId: string,
    target: "side_chat" | "goal" | "space" | undefined,
    journalRevision: string,
  ): Promise<boolean> => {
    const canExecuteNow = () => {
      const presentation = registry
        .get(environmentPresentations.presentationsAtom)
        .get(environmentId);
      const liveServerConfig = presentation ? presentation.serverConfig : screen.serverConfig;
      return (
        isPavraExecutableIdeasSupported(liveServerConfig) &&
        liveServerConfig?.pavraJournal === true &&
        registry.get(projectEnvironment.pavraUpdateJournal.permissionAtom(environmentId))
      );
    };
    if (!canExecuteNow()) {
      return false;
    }
    const change =
      target !== undefined
        ? ({ action: "executeIdea", itemId, target } as const)
        : ({ action: "executeIdea", itemId } as const);
    let outcome: Awaited<ReturnType<typeof updateJournal>>;
    try {
      outcome = await updateJournal({
        environmentId,
        input: {
          threadId,
          revision: journalRevision,
          change,
        },
      });
    } catch {
      if (canExecuteNow() && navigation.isFocused()) {
        Dialog.alert(copy.saveError);
      }
      return false;
    }
    if (!canExecuteNow()) {
      return false;
    }
    if (outcome._tag !== "Success") {
      if (navigation.isFocused()) Dialog.alert(copy.saveError);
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
      const presentation = registry
        .get(environmentPresentations.presentationsAtom)
        .get(environmentId);
      const liveServerConfig = presentation ? presentation.serverConfig : screen.serverConfig;
      return (
        liveServerConfig?.pavraMuse === true &&
        liveServerConfig?.pavraJournal === true &&
        registry.get(projectEnvironment.pavraUpdateJournal.permissionAtom(environmentId))
      );
    };
    if (!canActivateNow()) {
      return false;
    }
    let outcome: Awaited<ReturnType<typeof updateJournal>>;
    try {
      outcome = await updateJournal({
        environmentId,
        input: {
          threadId,
          revision: journalRevision,
          change: { action: "activateIdea", itemId, target },
        },
      });
    } catch {
      if (canActivateNow() && navigation.isFocused()) {
        Dialog.alert(copy.saveError);
      }
      return false;
    }
    if (!canActivateNow()) {
      return false;
    }
    if (outcome._tag !== "Success") {
      if (navigation.isFocused()) Dialog.alert(copy.saveError);
      return false;
    }
    return true;
  };
  const openLibrary = (path?: string, kind?: "file" | "directory", readOnly?: boolean) => {
    if (path) {
      libraryRevealTokenRef.current += 1;
      setLibraryReveal({
        path,
        ...(kind ? { kind } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
        token: libraryRevealTokenRef.current,
      });
      setOpenMemoryNonce(0);
      show("library");
      return;
    }
    setLibraryReveal(null);
    show("library");
  };
  const consumeLibraryReveal = (token: number) => {
    setLibraryReveal((current) => (current && current.token === token ? null : current));
  };
  const session: AssistantSession | null = workspace
    ? {
        threadRef,
        workspace,
        deliveriesSupported:
          screen.serverConfig?.pavraHost?.deliveries === true &&
          tasksSupported &&
          canReadTasks &&
          canRetrieve,
        ...(canWork ? { routinesSupported: true, openWork } : {}),
        journalSupported: screen.serverConfig?.pavraJournal === true && canUseJournal,
        proactiveSupported: hostCaps.proactive,
        proactiveOutreachSupported: hostCaps.proactiveOutreach,
        executableIdeasSupported: hostCaps.executableIdeas,
        goalBookkeepingSupported: hostCaps.goalBookkeeping,
        interactiveSpacesSupported: hostCaps.interactiveSpaces,
        memorySupported: hostCaps.memory,
        museSupported,
        tasksSupported,
        openQuickSearch,
        openLibrary,
        ...(museSupported && screen.serverConfig?.pavraJournal === true && canUseJournal
          ? { activateIdea }
          : {}),
        ...(hostCaps.executableIdeas && screen.serverConfig?.pavraJournal === true && canUseJournal
          ? { executeIdea }
          : {}),
        ...(hasTracking
          ? {
              openGoal: (id: string) => {
                if (!workspace.goals.some((row) => row.id === id)) return;
                Keyboard.dismiss();
                setSelectedGoalId(id);
              },
            }
          : {}),
        save,
        openChat,
        edit,
        openSpace: (spaceId, options) => {
          setQuickSearchOpen(false);
          setSelectedGoalId(null);
          setActivitySheet(null);
          setDrawer({ spaceId, pageOpen: options?.openPage === true });
        },
        draft(text) {
          if (!insert(text)) {
            Dialog.alert(copy.discuss, copy.draftBusy);
            return false;
          }
          setDrawer(null);
          edit(null);
          setQuickSearchOpen(false);
          setSelectedTask(null);
          setSelectedGoalId(null);
          setActivitySheet(null);
          show("chat");
          return true;
        },
        openSource(source, query) {
          if (source.kind === "task") {
            setWork(null);
            if (tasksSupported) {
              Keyboard.dismiss();
              setSelectedTask({ id: source.taskId, ...(query ? { title: query } : {}) });
            } else Dialog.alert(copy.unavailable);
            return;
          }
          if (!workspaceHasChat(workspace, source.threadId)) {
            Dialog.alert(copy.unavailable);
            return;
          }
          requestThreadMessageJump(
            scopedThreadKey(environmentId, source.threadId),
            MessageId.make(source.messageId),
          );
          openChat(source.threadId);
        },
        discuss(entry) {
          setDrawer(null);
          edit(null);
          setSelectedTask(null);
          setSelectedGoalId(null);
          setActivitySheet(null);
          show("chat");
          if (!insert(discussionPrompt(copy, entry, workspace)))
            Dialog.alert(copy.discuss, copy.draftBusy);
        },
      }
    : null;
  const reading = session !== null && tab !== "chat";
  const showTabs = session !== null && (!keyboard || reading);
  const journalBadgeAtom =
    session?.journalSupported === true
      ? projectEnvironment.pavraJournalAtom(threadRef)
      : idleJournalAtom;
  const journalBadgeState = useAtomValue(journalBadgeAtom);
  const badgeJournal =
    session?.journalSupported === true &&
    journalBadgeState._tag === "Success" &&
    journalBadgeState.value.threadId === threadId
      ? journalBadgeState.value
      : null;
  const tabBadges = computeAssistantTabBadges({
    workspace,
    journal: badgeJournal,
    threadId,
    activeTab: tab,
  });
  const [tabBarInnerWidth, setTabBarInnerWidth] = useState(0);
  const activeTabIndex = assistantTabs.indexOf(tab);
  const pillTranslateX = useSharedValue(0);
  const pillInitializedRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drives the Reanimated sliding pill beneath the 5 assistant tabs.
  useEffect(() => {
    if (tabBarInnerWidth <= 0) return;
    const slotWidth = tabBarInnerWidth / assistantTabs.length;
    const targetX = slotWidth * activeTabIndex + (slotWidth - TAB_PILL_WIDTH) / 2;
    if (!pillInitializedRef.current) {
      pillInitializedRef.current = true;
      pillTranslateX.set(targetX);
    } else {
      pillTranslateX.set(withSpring(targetX, TAB_PILL_SPRING));
    }
  }, [activeTabIndex, pillTranslateX, tabBarInnerWidth]);

  const pillAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: pillTranslateX.value }],
  }));

  const routine = routineForReview(session, useChatRoutines(session));
  const workCopy = pavraWorkCopy(useMessages());
  const canReview = session && focused && !keyboard && tab === "chat" && hasActivity;
  const review =
    canReview && pendingProposals.length > 0 ? (
      <PlanProposalNotice
        session={session}
        onOpenProposal={(proposalId) => {
          setDrawer(null);
          edit(null);
          setSelectedTask(null);
          setSelectedGoalId(null);
          setActivitySheet({ mode: "proposal", proposalId });
        }}
      />
    ) : canReview && routine ? (
      <Pressable
        accessibilityRole="button"
        onPress={() => session.openWork?.({ text: "", proposalId: routine.id })}
        className="min-h-11 flex-row items-center gap-2 px-3 py-1.5 active:opacity-70"
      >
        <SymbolView
          name="calendar.badge.clock"
          size={16}
          tintColorClassName="accent-primary-text"
        />
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <Text className="font-t3-medium text-sm text-foreground">{workCopy.reviewSchedule}</Text>
          <Text
            numberOfLines={1}
            className="min-w-0 flex-1 basis-28 text-xs text-foreground-secondary"
          >
            {workCopy[routine.schedule.repeat]} · {routine.machineName}
          </Text>
        </View>
        <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
      </Pressable>
    ) : null;
  const openShareToFamily = (options?: {
    readonly sourceThreadId?: ThreadId;
    readonly initialMessageId?: string;
  }) => {
    if (!familyChatSupported) return;
    Keyboard.dismiss();
    setDrawer(null);
    edit(null);
    setWork(null);
    setSelectedTask(null);
    setSelectedGoalId(null);
    setActivitySheet(null);
    navigation.navigate("FamilyShareExcerpt", {
      environmentId,
      sourceThreadId: options?.sourceThreadId ?? threadId,
      ...(options?.initialMessageId !== undefined
        ? { initialMessageId: options.initialMessageId }
        : {}),
    });
  };
  const sessionBinding = session
    ? {
        session,
        tasksSupported,
        familyChatSupported,
        openShareToFamily: familyChatSupported ? openShareToFamily : undefined,
        chatSearchOpen: tab === "chat" && chatSearchOpen,
        showChatSearchButton: tab === "chat",
        onToggleChatSearch: () => {
          if (tab !== "chat") setTab("chat");
          setChatSearchOpen((open) => !open);
        },
        review,
      }
    : null;
  return (
    <AssistantActionsContext value={actions}>
      <AssistantSessionContext value={sessionBinding}>
        {header}
        {tab === "chat" && chatSearchOpen ? (
          <PersonalChatSearchBar threadRef={threadRef} onClose={() => setChatSearchOpen(false)} />
        ) : null}
        <View className="flex-1" style={{ backgroundColor: surface }}>
          {session?.journalSupported && focused && !keyboard && tab === "chat" ? (
            <JournalNotice
              session={session}
              onView={(id) => {
                if (!tasksSupported) return;
                Keyboard.dismiss();
                setSelectedTask({ id });
              }}
            />
          ) : null}
          {session?.interactiveSpacesSupported && focused && !keyboard && tab === "chat" ? (
            <SpaceProposalBanner session={session} />
          ) : null}
          {!session && state._tag !== "Initial" ? (
            <View className="flex-row items-center gap-2 px-4 py-1">
              <Text accessibilityRole="alert" className="flex-1 text-sm text-foreground-secondary">
                {copy.loadError}
              </Text>
              <Button size="compact" label={copy.reload} onPress={retry} />
            </View>
          ) : null}
          <View className="flex-1">
            <View
              className="flex-1"
              pointerEvents={reading ? "none" : "auto"}
              importantForAccessibility={reading ? "no-hide-descendants" : "auto"}
            >
              <AssistantDraftContext value={session ? draft : null}>
                <AssistantNameContext value={actions?.displayName}>{children}</AssistantNameContext>
              </AssistantDraftContext>
            </View>
            {session && tab !== "chat" ? (
              <Animated.View
                key={`page-container:${tab}`}
                entering={PAGE_ENTERING}
                className="absolute inset-0"
                style={{
                  backgroundColor: surface,
                  paddingLeft: insets.left,
                  paddingRight: insets.right,
                }}
              >
                <AssistantPages
                  key={tab}
                  tab={tab}
                  session={session}
                  tasksSupported={tasksSupported && focused}
                  openPreferencesNonce={openPreferencesNonce}
                  openMemoryNonce={openMemoryNonce}
                  libraryReveal={libraryReveal}
                  onConsumeLibraryReveal={consumeLibraryReveal}
                />
              </Animated.View>
            ) : null}
          </View>
          {showTabs ? (
            <View
              accessibilityRole="tablist"
              className="w-full max-w-[520px] self-center"
              style={{
                paddingBottom: Math.max(6, insets.bottom),
                paddingLeft: Math.max(12, insets.left),
                paddingRight: Math.max(12, insets.right),
              }}
            >
              <View
                className="relative flex-row items-center"
                onLayout={(event) => setTabBarInnerWidth(event.nativeEvent.layout.width)}
              >
                {tabBarInnerWidth > 0 ? (
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      {
                        position: "absolute",
                        left: 0,
                        top: 10,
                        height: 32,
                        width: TAB_PILL_WIDTH,
                        borderRadius: 16,
                        backgroundColor: controlFill,
                      },
                      pillAnimatedStyle,
                    ]}
                  />
                ) : null}
                {assistantTabs.map((name) => {
                  const Icon = icons[name];
                  const selected = tab === name;
                  const color = selected ? foreground : timestampColor;
                  const hasUnreadDot =
                    !selected &&
                    ((name === "chat" && tabBadges.chat) ||
                      (name === "feed" && tabBadges.feed) ||
                      (name === "ideas" && tabBadges.ideas) ||
                      (name === "goals" && tabBadges.goals));
                  return (
                    <Pressable
                      key={name}
                      accessibilityRole="tab"
                      accessibilityState={{ selected }}
                      accessibilityLabel={
                        name === "chat" && hasUnreadDot ? pcopy.chatNewMessagesBadge : copy[name]
                      }
                      className="min-h-[52px] flex-1 items-center justify-center active:opacity-60"
                      onPress={() => show(name)}
                    >
                      <View className="relative h-8 w-14 max-w-full items-center justify-center rounded-full">
                        <Icon
                          size={25}
                          color={color}
                          strokeWidth={selected ? 2.45 : 1.9}
                          fill={selected && (name === "chat" || name === "ideas") ? color : "none"}
                        />
                        {hasUnreadDot ? (
                          <View
                            pointerEvents="none"
                            className="absolute right-2.5 top-0.5 h-2 w-2 rounded-full bg-primary"
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
        </View>
        {session && focused && drawer ? (
          <AssistantDrawer
            session={session}
            initialSpaceId={drawer.spaceId}
            initialPageOpen={drawer.pageOpen === true}
            visible={
              !editor &&
              !quickSearchOpen &&
              !selectedTask &&
              !activeGoalId &&
              !resolvedActivitySheet
            }
            onClose={() => setDrawer(null)}
            onSettings={() => {
              setDrawer(null);
              navigation.navigate("SettingsPersonalAssistant");
            }}
            onShareChat={
              familyChatSupported
                ? (chatThreadId) => openShareToFamily({ sourceThreadId: chatThreadId })
                : undefined
            }
          />
        ) : null}
        {session && focused && quickSearchOpen ? (
          <AssistantQuickSearchSheet session={session} onClose={() => setQuickSearchOpen(false)} />
        ) : session && focused && work && canWork ? (
          <AssistantWorkSheet session={session} draft={work.draft} onClose={() => setWork(null)} />
        ) : session && focused && editor ? (
          <AssistantEditor editor={editor} session={session} onClose={() => edit(null)} />
        ) : session && focused && selectedTask && tasksSupported ? (
          <WorkspaceTaskSheet
            key={`${environmentId}:${threadId}:${selectedTask.id}`}
            threadRef={threadRef}
            taskId={selectedTask.id}
            fallbackTitle={selectedTask.title}
            onClose={(reason) => {
              setSelectedTask(null);
              // The T3 inspector can open beside this chat without taking focus.
              if (reason === "open-worker") {
                setDrawer(null);
                setSelectedGoalId(null);
                setActivitySheet(null);
              }
            }}
          />
        ) : session && focused && activeGoalId ? (
          <AssistantGoalDetailSheet
            key={`${environmentId}:${threadId}`}
            session={session}
            goalId={activeGoalId}
            tasksSupported={tasksSupported}
            onSelectGoal={(id) => {
              if (session.workspace.goals.some((row) => row.id === id)) setSelectedGoalId(id);
            }}
            onClose={() => setSelectedGoalId(null)}
          />
        ) : session && focused && resolvedActivitySheet && actions ? (
          <AssistantActivitySheet
            key={`${environmentId}:${threadId}`}
            session={session}
            state={resolvedActivitySheet}
            thread={selectedThread}
            tasksSupported={tasksSupported}
            onChangeState={setActivitySheet}
            onEditIdentity={actions.editIdentity}
            onOpenPreferences={
              session.journalSupported
                ? () => {
                    Keyboard.dismiss();
                    setDrawer(null);
                    edit(null);
                    setSelectedTask(null);
                    setSelectedGoalId(null);
                    setActivitySheet(null);
                    setOpenMemoryNonce(0);
                    setTab("feed");
                    setOpenPreferencesNonce((count) => count + 1);
                  }
                : undefined
            }
            onOpenMemory={
              session.journalSupported
                ? () => {
                    Keyboard.dismiss();
                    setDrawer(null);
                    edit(null);
                    setSelectedTask(null);
                    setSelectedGoalId(null);
                    setActivitySheet(null);
                    setOpenPreferencesNonce(0);
                    setTab("library");
                    setOpenMemoryNonce((count) => count + 1);
                  }
                : undefined
            }
            onClose={() => setActivitySheet(null)}
          />
        ) : null}
      </AssistantSessionContext>
    </AssistantActionsContext>
  );
}

function WorkspaceTaskSheet({
  threadRef,
  taskId,
  fallbackTitle,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly fallbackTitle?: string;
  readonly onClose: (reason?: "open-worker") => void;
}) {
  const progress = useAtomValue(projectEnvironment.pavraTasksAtom(threadRef));
  const task =
    progress._tag === "Success" ? progress.value.find((item) => item.id === taskId) : undefined;
  return (
    <PavraTaskSheet
      key={`${threadRef.environmentId}:${threadRef.threadId}:${taskId}`}
      threadRef={threadRef}
      task={task ?? taskId}
      fallbackTitle={fallbackTitle}
      onClose={onClose}
    />
  );
}

function JournalNotice({
  session,
  onView,
}: {
  readonly session: AssistantSession;
  readonly onView: (id: string) => void;
}) {
  const m = useMessages();
  const labels = pavraJournalCopy(m);
  const navigation = useNavigation();
  const { threadRef, workspace } = session;
  const routines = useChatRoutines(session);
  const failed = routineFailures(routines, threadRef.threadId)[0];
  const pendingSchedule = routines?.proposals[0];
  const archived = workspace.chats.some(
    (row) => row.threadId === threadRef.threadId && row.archived,
  );
  const progress = useAtomValue(projectEnvironment.pavraJournalAtom(threadRef));
  const update = useAtomCommand(projectEnvironment.pavraUpdateJournal, { reportFailure: false });
  const journal =
    progress._tag === "Success" && progress.value.threadId === threadRef.threadId
      ? progress.value
      : null;
  const hasWatchAlert =
    workspace.tracking?.threadId === threadRef.threadId &&
    workspace.tracking.watches.some((watch) => !watch.paused && watch.alertAt !== undefined);
  const now = new Date(
    useNowMinuteMs(
      !!failed ||
        !!journal?.reminders.length ||
        workspace.goals.some((row) => row.followUp?.state === "due") ||
        hasWatchAlert,
    ),
  );
  const [pending, setPending] = useState(false);
  const spaceId = workspace.chats.find(
    (item) => item.threadId === threadRef.threadId && item.pageEditor,
  )?.spaceId;
  const localMinutes = now.getHours() * 60 + now.getMinutes();
  const goal = journal && visibleGoalReminder(workspace, journal, localMinutes);
  const item =
    !goal && journal && visibleReminder(journal, localMinutes, now.getTime(), threadRef.threadId);
  const watchAlert = !goal && !item && journal && visibleWatchAlert(session, journal, localMinutes);
  const quiet = !journal || isQuiet(journal, localMinutes);
  const available =
    !archived && !goal && !item && !watchAlert && !pendingReviewsForChat(session).length;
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
    if (result._tag !== "Success" && navigation.isFocused())
      Dialog.alert(pavraWorkspaceCopy(m).saveError);
  };
  if (!issue && !spaceId && !item && !goal && !watchAlert) return null;
  return (
    <View className="flex-row items-center justify-center gap-2 px-4 pb-1">
      {spaceId ? (
        <Button size="compact" label={labels.page} onPress={() => session.openSpace(spaceId)} />
      ) : null}
      {routines && issue && (
        <AssistantWorkNotice
          session={session}
          revision={routines.revision}
          issue={issue}
          key={issue.routine.id + issue.at}
        />
      )}
      {goal ? <GoalNotice key={goal.id} session={session} goal={goal} /> : null}
      {watchAlert ? (
        <WatchAlertNotice key={watchAlert.id} session={session} goal={watchAlert} />
      ) : null}
      {item ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLiveRegion="polite"
            className="min-h-[44px] flex-1 justify-center active:opacity-60"
            onPress={() => {
              if (item.source.kind === "task") onView(item.source.taskId);
            }}
          >
            <Text className="text-sm font-medium text-foreground" numberOfLines={2}>
              {labels.important} · {item.title}
            </Text>
          </Pressable>
          <Button
            size="compact"
            disabled={pending}
            label={labels.acknowledge}
            onPress={() => void acknowledge()}
          />
        </>
      ) : null}
    </View>
  );
}

function WatchAlertNotice({
  session,
  goal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
}) {
  const m = useMessages();
  const tCopy = pavraTrackingCopy(m);
  const registry = useContext(RegistryContext);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after unmounting the watch notice.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const acknowledge = async () => {
    if (
      inFlight.current ||
      pending ||
      !registry.get(
        projectEnvironment.pavraUpdateWorkspace.permissionAtom(session.threadRef.environmentId),
      )
    )
      return;
    inFlight.current = true;
    setPending(true);
    try {
      await session.save({
        action: "controlGoalWatch",
        goalId: goal.id,
        response: "acknowledge",
      });
    } catch {
      // session.save already reports failures when focused.
    }
    inFlight.current = false;
    if (mounted.current) setPending(false);
  };

  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLiveRegion="polite"
        accessibilityLabel={`${tCopy.watchDue} · ${goal.title}`}
        accessibilityHint={tCopy.review}
        className="min-h-11 min-w-0 flex-1 flex-row items-center gap-1.5 active:opacity-60"
        onPress={() => {
          if (session.openGoal) session.openGoal(goal.id);
          else session.edit({ type: "goal", goal });
        }}
      >
        <SymbolView
          name="exclamationmark.triangle"
          size={15}
          tintColorClassName="accent-warning-foreground"
        />
        <Text numberOfLines={2} className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
          {`${tCopy.watchDue} · ${goal.title}`}
        </Text>
      </Pressable>
      <Button
        size="compact"
        label={tCopy.read}
        disabled={pending}
        onPress={() => void acknowledge()}
      />
    </View>
  );
}
