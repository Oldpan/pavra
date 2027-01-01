import { isPavraProactiveOutreachSupported } from "@t3tools/client-runtime/pavra/capabilities";
import { groupEntriesByDate } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import { routineFailures } from "@t3tools/client-runtime/pavra/workspace";
import { AssistantWorkNotice } from "./AssistantWorkNotice";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  evaluatePlanProposal,
  formatProposalSchedule,
} from "@t3tools/client-runtime/pavra/planReview";
import { goalTrackingFor, upcomingWatches } from "@t3tools/client-runtime/pavra/tracking";
import {
  activityForChat,
  pendingReviewsForChat,
  applyGoalAction,
  chatActivityLabel,
  goalActions,
  reminderLabel,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import {
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type PavraMachineNotesSnapshot,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraRoutine, PavraRoutineProposal } from "@t3tools/contracts/pavraRoutines";
import type {
  PavraGoalEvent,
  PavraGoalWatch,
  PavraPlanReview,
} from "@t3tools/contracts/pavraWorkspace";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadListStatusInput } from "@t3tools/client-runtime/state/thread-status";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraJournalCopy } from "@t3tools/shared/pavra/journalCopy";
import { heartbeatStatusLabel, pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy, staleDaysLabel } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  activeTasksByMachine,
  resolveActivitySheetTab,
  type ActivitySheetState,
  type ActivitySheetTab,
  type WorkMachine,
} from "./AssistantActivity.logic";
import { AssistantAvatar } from "./AssistantAvatar";
import { GoalProgressBadge } from "./AssistantGoals";
import { AssistantIdentityFilesPanel } from "./AssistantIdentityFiles";
import { matchingWorkOverview } from "./AssistantResults.logic";
import { RoutineOutcomeBadge } from "./AssistantRoutineViews";
import {
  formatRoutineSchedule,
  isValidFutureRoutineSchedule,
  matchingRoutinesSnapshot,
  sortRoutines,
} from "./AssistantWork.logic";
import { PavraTaskStatusBadge } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));
const idleRoutinesAtom = Atom.make(AsyncResult.initial<never, never>());
const idleJournalAtom: Atom.Atom<AsyncResult.AsyncResult<PavraJournal, never>> = Atom.make(
  AsyncResult.initial(),
);
const noRoutineItems: readonly PavraRoutine[] = [];
const noRoutineProposals: readonly PavraRoutineProposal[] = [];

function goalEventIcon(action: PavraGoalEvent["action"]): {
  readonly name: AppSymbolName;
  readonly tint: string;
} {
  switch (action) {
    case "complete":
      return { name: "checkmark.circle", tint: "accent-adaptive-emerald-600-400" };
    case "due":
      return { name: "bell.badge", tint: "accent-warning-foreground" };
    case "linkTask":
    case "unlinkTask":
      return { name: "link", tint: "accent-foreground-secondary" };
    case "pause":
      return { name: "pause", tint: "accent-foreground-muted" };
    case "resume":
      return { name: "play", tint: "accent-foreground-secondary" };
    case "cancel":
      return { name: "xmark.circle", tint: "accent-foreground-muted" };
    case "setReminder":
    case "snooze":
    case "acknowledge":
      return { name: "calendar.badge.clock", tint: "accent-foreground-secondary" };
    default:
      return { name: "target", tint: "accent-foreground-secondary" };
  }
}

export function PlanProposalNotice({
  session,
  onOpenProposal,
}: {
  readonly session: AssistantSession;
  readonly onOpenProposal: (proposalId: string) => void;
}) {
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const { archived } = activityForChat(session, noTasks);
  const proposals = pendingReviewsForChat(session);
  const first = proposals[0];
  const firstScheduleMs = first?.schedule ? Date.parse(first.schedule.startAt) : Number.NaN;
  const nowMs = useNowAfter(Number.isFinite(firstScheduleMs) ? firstScheduleMs : null);
  if (!first) return null;

  const evalFirst = evaluatePlanProposal(
    first,
    session.workspace,
    session.threadRef.threadId,
    archived,
    nowMs,
    session.tasksSupported === true,
  );
  const blocked = evalFirst.blockReason !== null;
  const isWatchProposal = first.action === "track" || first.action === "createTracked";
  const heading = `${isWatchProposal ? tCopy.reviewCheck : aCopy.review} · ${proposals.length}`;
  const summary = `${aCopy.actions[first.action]} · ${first.title}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLiveRegion="polite"
      accessibilityLabel={`${heading}, ${summary}`}
      onPress={() => {
        Keyboard.dismiss();
        onOpenProposal(first.id);
      }}
      className="min-h-11 flex-row items-center gap-2 px-3 py-1.5 active:opacity-70"
    >
      <SymbolView
        name={blocked ? "exclamationmark.triangle" : "target"}
        size={16}
        tintColorClassName={blocked ? "accent-warning-foreground" : "accent-primary-text"}
      />
      <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Text className="font-t3-medium text-sm text-foreground">{heading}</Text>
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 basis-40 text-xs text-foreground-secondary"
        >
          {summary}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}

interface ActivitySheetProps {
  readonly session: AssistantSession;
  readonly thread: ThreadListStatusInput;
  readonly state: ActivitySheetState;
  readonly tasksSupported: boolean;
  readonly onChangeState: (next: ActivitySheetState | null) => void;
  readonly onEditIdentity: () => void;
  readonly onOpenPreferences?: () => void;
  readonly onOpenMemory?: () => void;
  readonly onClose: () => void;
}

export function AssistantActivitySheet({
  session,
  thread,
  state,
  tasksSupported,
  onChangeState,
  onEditIdentity,
  onOpenPreferences,
  onOpenMemory,
  onClose,
}: ActivitySheetProps) {
  // Keep the active review mounted if task access changes mid-decision.
  const tasksAtom = tasksSupported
    ? projectEnvironment.pavraTasksAtom(session.threadRef)
    : noTasksAtom;
  const progress = useAtomValue(tasksAtom);
  const onRetryTasks = useAtomRefresh(tasksAtom);
  const openWork = session.routinesSupported === true ? session.openWork : undefined;
  const routinesEnabled = openWork !== undefined;
  const routinesAtom = routinesEnabled
    ? projectEnvironment.pavraRoutinesAtom(session.threadRef)
    : idleRoutinesAtom;
  const routinesProgress = useAtomValue(routinesAtom);
  const onRetryRoutines = useAtomRefresh(routinesAtom);
  const canReadWorkOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(session.threadRef.environmentId),
  );
  const canUpdateJournal = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  const serverConfig = useEnvironmentServerConfig(session.threadRef.environmentId);
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  const proactiveOutreachAllowed =
    serverConfig !== null
      ? isPavraProactiveOutreachSupported(serverConfig)
      : session.proactiveOutreachSupported === true;
  const proactiveOutreachEnabled =
    isMainChat && proactiveOutreachAllowed && session.journalSupported === true;
  const canCheckHeartbeatNow = proactiveOutreachEnabled && canUpdateJournal;
  const journalProgress = useAtomValue(
    proactiveOutreachEnabled
      ? projectEnvironment.pavraJournalAtom(session.threadRef)
      : idleJournalAtom,
  );
  const journalSnapshot =
    proactiveOutreachEnabled &&
    journalProgress._tag === "Success" &&
    journalProgress.value.threadId === session.threadRef.threadId
      ? journalProgress.value
      : null;
  const updateJournalCommand = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const [heartbeatBusy, setHeartbeatBusy] = useState(false);
  const [heartbeatFeedback, setHeartbeatFeedback] = useState<"checked" | "failed" | null>(null);
  const checkHeartbeatNow = async () => {
    if (!canCheckHeartbeatNow || heartbeatBusy || !journalSnapshot) return;
    setHeartbeatBusy(true);
    setHeartbeatFeedback(null);
    const outcome = await updateJournalCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: journalSnapshot.revision,
        change: { action: "checkHeartbeatNow" },
      },
    }).catch(() => null);
    if (!mounted.current) return;
    setHeartbeatBusy(false);
    setHeartbeatFeedback(outcome?._tag === "Success" ? "checked" : "failed");
  };
  const tasks = tasksSupported && progress._tag === "Success" ? progress.value : noTasks;
  const tasksLoading = progress._tag === "Initial";
  const tasksFailed = progress._tag === "Failure";
  const routinesSnapshot =
    routinesEnabled && routinesProgress._tag === "Success"
      ? matchingRoutinesSnapshot(routinesProgress.value, session.threadRef.threadId)
      : null;
  const routinesLoading = routinesEnabled && routinesProgress._tag === "Initial";
  const routinesFailed =
    routinesEnabled &&
    (routinesProgress._tag === "Failure" ||
      (routinesProgress._tag === "Success" && routinesSnapshot === null));
  const routineItems = routinesSnapshot ? sortRoutines(routinesSnapshot.items) : noRoutineItems;
  const failures = routineFailures(routinesSnapshot, session.threadRef.threadId);
  const routineProposals = routinesSnapshot ? routinesSnapshot.proposals : noRoutineProposals;
  const gt = useGT();
  const locale = useFormattingLocale();
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const tCopy = pavraTaskCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const workCopy = pavraWorkCopy(m);
  const theme = usePersonalChatTheme();
  const format = useMessageTimeFormatter();
  const [recentLimit, setRecentLimit] = useState(12);
  const [busyDecision, setBusyDecision] = useState<"accept" | "dismiss" | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async RPC completions after unmounting or switching chats.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const data = activityForChat(session, tasks);
  const hasTracking = session.workspace.tracking?.threadId === session.threadRef.threadId;
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  const hasEnhancedStatus = hasTracking || hasResults;
  const canViewMachines =
    hasEnhancedStatus && tasksSupported && session.tasksSupported === true && canReadWorkOverview;
  const allProposals = pendingReviewsForChat(session);
  const watches = hasTracking ? upcomingWatches(session) : [];
  const watchAlerts = watches.filter(({ watch }) => !watch.paused && Boolean(watch.alertAt));
  const activeTaskCount = data.attention.length + data.running.length;
  const localStatus = chatActivityLabel(thread, m);
  const hasScheduledProposal =
    allProposals.some((item) => item.schedule !== undefined) || routineProposals.length > 0;
  const side = session.workspace.chats.find((chat) => chat.threadId === session.threadRef.threadId);
  const activeProposal =
    state.proposalId !== null
      ? (allProposals.find((item) => item.id === state.proposalId) ?? null)
      : null;
  const activeScheduleMs = activeProposal?.schedule
    ? Date.parse(activeProposal.schedule.startAt)
    : Number.NaN;
  const minuteNowMs = useNowMinuteMs(hasScheduledProposal);
  const deadlineNowMs = useNowAfter(Number.isFinite(activeScheduleMs) ? activeScheduleMs : null);
  const nowMs = Math.max(minuteNowMs, deadlineNowMs);
  const showingProposal = activeProposal !== null;
  const rawTab: ActivitySheetTab = state.mode === "status" ? state.tab : "activity";
  const tab: ActivitySheetTab = hasEnhancedStatus
    ? resolveActivitySheetTab(rawTab, canViewMachines)
    : rawTab === "upcoming" || rawTab === "approvals"
      ? rawTab
      : "activity";
  const sheetTitle = showingProposal
    ? activeProposal.action === "track" || activeProposal.action === "createTracked"
      ? trackCopy.reviewCheck
      : aCopy.review
    : tab === "machines"
      ? trackCopy.machines
      : tab === "profile"
        ? session.museSupported === true
          ? pCopy.statusIdentityTab
          : trackCopy.profile
        : aCopy.status;

  const openGoal = (goal: AssistantGoal) => {
    if (session.openGoal) session.openGoal(goal.id);
    else session.edit({ type: "goal", goal });
  };

  const decideProposal = async (proposal: PavraPlanReview, decision: "accept" | "dismiss") => {
    if (inFlight.current) return;
    const evaluation = evaluatePlanProposal(
      proposal,
      session.workspace,
      session.threadRef.threadId,
      data.archived,
      nowMs,
      tasksSupported,
    );
    if (decision === "accept" && !evaluation.canAccept) return;
    inFlight.current = true;
    setBusyDecision(decision);
    let ok = false;
    try {
      ok = await session.save({
        action: "decidePlan",
        proposalId: proposal.id,
        decision,
      });
    } catch {
      ok = false;
    }
    inFlight.current = false;
    if (mounted.current) setBusyDecision(null);
    if (!mounted.current || !ok) return;
    if (state.mode === "proposal") {
      const next = allProposals.find((item) => item.id !== proposal.id);
      if (next) onChangeState({ mode: "status", tab: "activity", proposalId: null });
      else onClose();
    } else {
      onChangeState({ ...state, proposalId: null });
    }
  };

  const busy = busyDecision !== null;

  return (
    <Sheet title={sheetTitle} dismissDisabled={busy} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 18,
          paddingTop: 14,
          paddingBottom: 24,
          gap: 16,
        }}
      >
        {showingProposal ? (
          <ProposalDetailView
            session={session}
            proposal={activeProposal}
            allProposals={allProposals}
            archived={data.archived}
            tasksSupported={tasksSupported}
            tasks={tasks}
            links={data.links}
            nowMs={nowMs}
            busyDecision={busyDecision}
            showBack={state.mode === "status"}
            onBack={() => onChangeState({ mode: "status", tab: "activity", proposalId: null })}
            onSelectProposal={(proposalId) =>
              onChangeState(
                state.mode === "proposal"
                  ? { mode: "proposal", proposalId }
                  : { mode: "status", tab: "activity", proposalId },
              )
            }
            onDecide={(decision) => void decideProposal(activeProposal, decision)}
          />
        ) : tab === "machines" && canViewMachines ? (
          <View className="gap-4">
            <Button
              size="compact"
              tone="text"
              icon="arrow.left"
              label={aCopy.status}
              onPress={() => onChangeState({ mode: "status", tab: "activity", proposalId: null })}
            />
            <MachinesOverviewPanel
              session={session}
              tasks={tasks}
              tasksFailed={tasksFailed}
              onRetryTasks={onRetryTasks}
            />
          </View>
        ) : tab === "profile" && hasEnhancedStatus ? (
          <View className="gap-4">
            <Button
              size="compact"
              tone="text"
              icon="arrow.left"
              label={aCopy.status}
              onPress={() => onChangeState({ mode: "status", tab: "activity", proposalId: null })}
            />
            <IdentityPreferencesPanel
              session={session}
              sideTitle={side?.title ?? null}
              archived={data.archived}
              onEditIdentity={onEditIdentity}
              onOpenPreferences={onOpenPreferences}
              onOpenMemory={onOpenMemory}
            />
          </View>
        ) : (
          <>
            <View className="gap-2.5">
              <View className="flex-row items-center gap-2.5">
                <AssistantAvatar size={40} />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="font-t3-semibold text-base text-foreground" numberOfLines={1}>
                    {session.workspace.displayName}
                  </Text>
                  <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
                    <Text
                      className="min-w-0 shrink text-sm text-foreground-secondary"
                      numberOfLines={1}
                    >
                      {side ? side.title : wCopy.main}
                    </Text>
                    {data.archived ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text className="font-t3-medium text-2xs text-foreground-muted">
                          {wCopy.archived}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={side ? aCopy.manageChat : aCopy.identity}
                  className="size-11 items-center justify-center rounded-full active:opacity-60"
                  onPress={onEditIdentity}
                >
                  <SymbolView
                    name="pencil"
                    size={18}
                    tintColorClassName="accent-foreground-secondary"
                  />
                </Pressable>
              </View>
              <Text className="text-xs text-foreground-muted">{aCopy.scope}</Text>

              {hasEnhancedStatus ? (
                <View className="flex-row flex-wrap items-center gap-2">
                  {canViewMachines ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        activeTaskCount > 0
                          ? `${trackCopy.machines} · ${activeTaskCount}`
                          : trackCopy.machines
                      }
                      onPress={() =>
                        onChangeState({ mode: "status", tab: "machines", proposalId: null })
                      }
                      className="min-h-11 flex-row items-center gap-2 rounded-full border px-3.5 py-2 active:opacity-70"
                      style={{
                        backgroundColor: theme.controlFill,
                        borderColor: theme.controlBorder,
                      }}
                    >
                      <SymbolView
                        name="server.rack"
                        size={16}
                        tintColorClassName="accent-foreground-secondary"
                      />
                      <Text className="font-t3-medium text-sm text-foreground">
                        {activeTaskCount > 0
                          ? `${trackCopy.machines} · ${activeTaskCount}`
                          : trackCopy.machines}
                      </Text>
                      <SymbolView
                        name="chevron.right"
                        size={12}
                        tintColorClassName="accent-foreground-muted"
                      />
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      session.museSupported === true ? pCopy.statusIdentityTab : trackCopy.profile
                    }
                    onPress={() =>
                      onChangeState({ mode: "status", tab: "profile", proposalId: null })
                    }
                    className="min-h-11 flex-row items-center gap-2 rounded-full border px-3.5 py-2 active:opacity-70"
                    style={{
                      backgroundColor: theme.controlFill,
                      borderColor: theme.controlBorder,
                    }}
                  >
                    <SymbolView
                      name="person.crop.circle"
                      size={16}
                      tintColorClassName="accent-foreground-secondary"
                    />
                    <Text className="font-t3-medium text-sm text-foreground">
                      {session.museSupported === true ? pCopy.statusIdentityTab : trackCopy.profile}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                </View>
              ) : null}
            </View>

            <View
              accessibilityRole="tablist"
              className="flex-row rounded-full p-1"
              style={{ backgroundColor: theme.controlFill }}
            >
              {(["activity", "approvals", "upcoming"] as const).map((item) => {
                const selected = tab === item;
                const waitingTasksCount = data.attention.filter(
                  (task) => task.status === "waiting",
                ).length;
                const approvalsCount =
                  allProposals.length + routineProposals.length + waitingTasksCount;
                const count =
                  item === "approvals"
                    ? approvalsCount
                    : item === "upcoming"
                      ? data.upcoming.length +
                        watches.length +
                        routineItems.length +
                        routineProposals.length
                      : allProposals.length +
                        routineProposals.length +
                        failures.length +
                        watchAlerts.length +
                        data.attention.length +
                        data.running.length +
                        Number(!!localStatus);
                const baseLabel =
                  item === "approvals"
                    ? pCopy.statusApprovalsTab
                    : item === "activity"
                      ? pCopy.statusActivityTab
                      : aCopy.upcoming;
                const label = count > 0 ? `${baseLabel} · ${count}` : baseLabel;
                return (
                  <Pressable
                    key={item}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    accessibilityLabel={label}
                    onPress={() => onChangeState({ mode: "status", tab: item, proposalId: null })}
                    className="min-h-11 flex-1 items-center justify-center rounded-full px-1.5 active:opacity-60"
                    style={{ backgroundColor: selected ? theme.userBubble : "transparent" }}
                  >
                    <Text
                      numberOfLines={1}
                      className={cn(
                        "text-xs",
                        selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                      )}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {tab === "approvals" ? (
              <View className="gap-4">
                {routinesEnabled && routineProposals.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={workCopy.proposals} count={routineProposals.length} />
                    {routineProposals.map((proposal) => (
                      <RoutineProposalCompactRow
                        key={proposal.id}
                        proposal={proposal}
                        archived={data.archived}
                        nowMs={nowMs}
                        onPress={() => {
                          Keyboard.dismiss();
                          openWork({ text: "", proposalId: proposal.id });
                        }}
                      />
                    ))}
                  </View>
                ) : null}

                {allProposals.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={trackCopy.pending} count={allProposals.length} />
                    {allProposals.map((proposal) => {
                      const evaluated = evaluatePlanProposal(
                        proposal,
                        session.workspace,
                        session.threadRef.threadId,
                        data.archived,
                        nowMs,
                        tasksSupported,
                      );
                      const blocked = evaluated.blockReason !== null;
                      const createdAt = format(proposal.createdAt);
                      const actionText = aCopy.actions[proposal.action];
                      return (
                        <Pressable
                          key={proposal.id}
                          accessibilityRole="button"
                          accessibilityLabel={[actionText, proposal.title, createdAt, aCopy.review]
                            .filter(Boolean)
                            .join(", ")}
                          onPress={() =>
                            onChangeState({
                              mode: "status",
                              tab: "approvals",
                              proposalId: proposal.id,
                            })
                          }
                          className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
                          style={{
                            backgroundColor: theme.controlFill,
                            borderColor: theme.controlBorder,
                          }}
                        >
                          <SymbolView
                            name={blocked ? "exclamationmark.triangle" : "target"}
                            size={19}
                            tintColorClassName={
                              blocked ? "accent-warning-foreground" : "accent-foreground-secondary"
                            }
                          />
                          <View className="min-w-0 flex-1 gap-1">
                            <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                              <Text
                                className={cn(
                                  "min-w-0 shrink font-t3-medium text-xs",
                                  blocked ? "text-warning-foreground" : "text-foreground-secondary",
                                )}
                              >
                                {actionText}
                              </Text>
                              <Text className="text-2xs text-foreground-muted tabular-nums">
                                {createdAt}
                              </Text>
                            </View>
                            <Text
                              numberOfLines={2}
                              className="font-t3-medium text-base text-foreground"
                            >
                              {proposal.title}
                            </Text>
                            {blocked ? (
                              <Text numberOfLines={2} className="text-xs text-warning-foreground">
                                {evaluated.blockReason === "archived" ? aCopy.locked : aCopy.stale}
                              </Text>
                            ) : null}
                          </View>
                          <SymbolView
                            name="chevron.right"
                            size={13}
                            tintColorClassName="accent-foreground-muted"
                          />
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {tasksSupported && data.attention.length > 0 ? (
                  <View className="gap-1">
                    <SectionHeader title={trackCopy.machineIssues} count={data.attention.length} />
                    {data.attention.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        task={task}
                        time={task.updatedAt ? format(task.updatedAt) : null}
                        onPress={() =>
                          session.openSource({ kind: "task", taskId: task.id }, task.title)
                        }
                      />
                    ))}
                  </View>
                ) : null}

                {allProposals.length === 0 &&
                routineProposals.length === 0 &&
                data.attention.length === 0 ? (
                  <Text className="py-6 text-center text-base leading-relaxed text-foreground-muted">
                    {aCopy.emptyActivity}
                  </Text>
                ) : null}
              </View>
            ) : tab === "activity" ? (
              <View className="gap-5">
                {proactiveOutreachEnabled && journalSnapshot?.proactiveBudget ? (
                  <View
                    className="gap-2.5 rounded-2xl border p-3.5"
                    style={{
                      backgroundColor: theme.controlFill,
                      borderColor: theme.controlBorder,
                    }}
                  >
                    <View className="flex-row flex-wrap items-center justify-between gap-2">
                      <Text className="font-t3-semibold text-sm text-foreground">
                        {pCopy.proactiveOutreachTitle}
                      </Text>
                      <View className="rounded-full bg-subtle px-2.5 py-0.5">
                        <Text className="font-t3-medium text-2xs text-foreground-secondary">
                          {heartbeatStatusLabel(
                            journalSnapshot.proactiveBudget.heartbeatStatus,
                            pCopy,
                          )}
                        </Text>
                      </View>
                    </View>
                    <Text className="text-xs leading-relaxed text-foreground-secondary">
                      {pCopy.proactiveOutreachHint}
                    </Text>
                    <View className="flex-row flex-wrap gap-2">
                      <View className="min-w-28 flex-1 rounded-xl bg-subtle px-2.5 py-1.5">
                        <Text className="text-2xs text-foreground-muted">
                          {pCopy.proactiveDailyBudget}
                        </Text>
                        <Text className="mt-0.5 font-t3-semibold text-xs tabular-nums text-foreground">
                          {journalSnapshot.proactiveBudget.dailyEditionsMax === 0
                            ? pCopy.proactiveDisabledLabel
                            : `${journalSnapshot.proactiveBudget.dailyEditionsUsed} / ${journalSnapshot.proactiveBudget.dailyEditionsMax}`}
                        </Text>
                      </View>
                      {journalSnapshot.proactiveBudget.quietHoursLabel ? (
                        <View className="min-w-28 flex-1 rounded-xl bg-subtle px-2.5 py-1.5">
                          <Text className="text-2xs text-foreground-muted">
                            {pCopy.proactiveQuietHours}
                          </Text>
                          <Text className="mt-0.5 font-t3-medium text-xs text-foreground">
                            {journalSnapshot.proactiveBudget.quietHoursLabel}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {journalSnapshot.proactiveBudget.heartbeatLastRunAt ||
                    journalSnapshot.proactiveBudget.heartbeatNextRunAt ? (
                      <Text className="text-xs text-foreground-muted">
                        {[
                          journalSnapshot.proactiveBudget.heartbeatLastRunAt
                            ? `${pCopy.heartbeatLastCheck}: ${format(journalSnapshot.proactiveBudget.heartbeatLastRunAt)}`
                            : null,
                          journalSnapshot.proactiveBudget.heartbeatNextRunAt
                            ? `${pCopy.heartbeatNextCheck}: ${format(journalSnapshot.proactiveBudget.heartbeatNextRunAt)}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    ) : null}
                    {journalSnapshot.proactiveBudget.heartbeatLastSummary ? (
                      <Text className="text-xs leading-relaxed text-foreground">
                        {journalSnapshot.proactiveBudget.heartbeatLastSummary}
                      </Text>
                    ) : null}
                    {journalSnapshot.proactiveBudget.recentOutreachChanges &&
                    journalSnapshot.proactiveBudget.recentOutreachChanges.length > 0 ? (
                      <View className="gap-1 border-t border-border-subtle pt-2">
                        <Text className="text-2xs font-t3-medium text-foreground-muted">
                          {pCopy.proactiveRecentActivity}
                        </Text>
                        {journalSnapshot.proactiveBudget.recentOutreachChanges
                          .slice(0, 3)
                          .map((entry, idx, arr) => {
                            const baseKey = `${entry.at}:${entry.summary}`;
                            let occurrence = 0;
                            for (let i = 0; i < idx; i += 1) {
                              if (`${arr[i]?.at}:${arr[i]?.summary}` === baseKey) occurrence += 1;
                            }
                            return (
                              <View
                                key={occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`}
                                className="flex-row items-baseline justify-between gap-2"
                              >
                                <Text
                                  numberOfLines={1}
                                  className="min-w-0 flex-1 text-xs text-foreground"
                                >
                                  {entry.summary}
                                </Text>
                                <Text className="shrink-0 text-2xs text-foreground-muted tabular-nums">
                                  {format(entry.at)}
                                </Text>
                              </View>
                            );
                          })}
                      </View>
                    ) : null}
                    {canCheckHeartbeatNow ? (
                      <View className="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                        <Button
                          size="compact"
                          tone="secondary"
                          icon="arrow.clockwise"
                          label={heartbeatBusy ? pCopy.heartbeatChecking : pCopy.heartbeatCheckNow}
                          loading={heartbeatBusy}
                          disabled={heartbeatBusy}
                          onPress={() => void checkHeartbeatNow()}
                        />
                        {heartbeatFeedback === "checked" ? (
                          <Text className="text-xs text-foreground-secondary">
                            {pCopy.heartbeatChecked}
                          </Text>
                        ) : heartbeatFeedback === "failed" ? (
                          <Text
                            accessibilityRole="alert"
                            className="text-xs text-danger-foreground"
                          >
                            {pCopy.heartbeatCheckFailed}
                          </Text>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {localStatus ? (
                  <Button
                    tone="text"
                    label={wCopy.chat + " · " + localStatus}
                    onPress={() => session.openChat(session.threadRef.threadId)}
                  />
                ) : null}
                {tasksFailed ? (
                  <View
                    className="flex-row flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-2.5"
                    style={{
                      backgroundColor: theme.controlFill,
                      borderColor: theme.controlBorder,
                    }}
                  >
                    <Text
                      accessibilityRole="alert"
                      className="min-w-0 flex-1 text-sm text-danger-foreground"
                    >
                      {tCopy.progressError}
                    </Text>
                    <Button size="compact" label={tCopy.retry} onPress={onRetryTasks} />
                  </View>
                ) : null}

                {tasksLoading ? (
                  <View className="items-center py-2">
                    <AppActivityIndicator />
                  </View>
                ) : null}

                {routinesSnapshot &&
                  failures.map((issue) => (
                    <AssistantWorkNotice
                      key={issue.routine.id + issue.at}
                      session={session}
                      revision={routinesSnapshot.revision}
                      issue={issue}
                    />
                  ))}
                {routinesEnabled && routineProposals.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={workCopy.proposals} count={routineProposals.length} />
                    {routineProposals.map((proposal) => (
                      <RoutineProposalCompactRow
                        key={proposal.id}
                        proposal={proposal}
                        archived={data.archived}
                        nowMs={nowMs}
                        onPress={() => {
                          Keyboard.dismiss();
                          openWork({ text: "", proposalId: proposal.id });
                        }}
                      />
                    ))}
                  </View>
                ) : null}

                {allProposals.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={trackCopy.pending} count={allProposals.length} />
                    {allProposals.map((proposal) => {
                      const evaluated = evaluatePlanProposal(
                        proposal,
                        session.workspace,
                        session.threadRef.threadId,
                        data.archived,
                        nowMs,
                        tasksSupported,
                      );
                      const blocked = evaluated.blockReason !== null;
                      const createdAt = format(proposal.createdAt);
                      const actionText = aCopy.actions[proposal.action];
                      return (
                        <Pressable
                          key={proposal.id}
                          accessibilityRole="button"
                          accessibilityLabel={[actionText, proposal.title, createdAt, aCopy.review]
                            .filter(Boolean)
                            .join(", ")}
                          onPress={() =>
                            onChangeState({
                              mode: "status",
                              tab: "activity",
                              proposalId: proposal.id,
                            })
                          }
                          className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
                          style={{
                            backgroundColor: theme.controlFill,
                            borderColor: theme.controlBorder,
                          }}
                        >
                          <SymbolView
                            name={blocked ? "exclamationmark.triangle" : "target"}
                            size={19}
                            tintColorClassName={
                              blocked ? "accent-warning-foreground" : "accent-foreground-secondary"
                            }
                          />
                          <View className="min-w-0 flex-1 gap-1">
                            <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                              <Text
                                className={cn(
                                  "min-w-0 shrink font-t3-medium text-xs",
                                  blocked ? "text-warning-foreground" : "text-foreground-secondary",
                                )}
                              >
                                {actionText}
                              </Text>
                              <Text className="text-2xs text-foreground-muted tabular-nums">
                                {createdAt}
                              </Text>
                            </View>
                            <Text
                              numberOfLines={2}
                              className="font-t3-medium text-base text-foreground"
                            >
                              {proposal.title}
                            </Text>
                            {blocked ? (
                              <Text numberOfLines={2} className="text-xs text-warning-foreground">
                                {evaluated.blockReason === "archived" ? aCopy.locked : aCopy.stale}
                              </Text>
                            ) : null}
                          </View>
                          <SymbolView
                            name="chevron.right"
                            size={13}
                            tintColorClassName="accent-foreground-muted"
                          />
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {watchAlerts.length > 0 ? (
                  <View className="gap-1">
                    <SectionHeader title={trackCopy.alerts} count={watchAlerts.length} />
                    {watchAlerts.map(({ goal, watch }) => (
                      <UpcomingWatchRow
                        key={goal.id}
                        session={session}
                        goal={goal}
                        watch={watch}
                        onPress={() => openGoal(goal)}
                      />
                    ))}
                  </View>
                ) : null}

                {tasksSupported && data.attention.length > 0 ? (
                  <View className="gap-1">
                    <SectionHeader title={trackCopy.machineIssues} count={data.attention.length} />
                    {data.attention.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        task={task}
                        time={task.updatedAt ? format(task.updatedAt) : null}
                        onPress={() =>
                          session.openSource({ kind: "task", taskId: task.id }, task.title)
                        }
                      />
                    ))}
                  </View>
                ) : null}

                {tasksSupported && data.running.length > 0 ? (
                  <View className="gap-1">
                    <SectionHeader title={aCopy.running} count={data.running.length} />
                    {data.running.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        task={task}
                        time={task.updatedAt ? format(task.updatedAt) : null}
                        onPress={() =>
                          session.openSource({ kind: "task", taskId: task.id }, task.title)
                        }
                      />
                    ))}
                  </View>
                ) : null}

                {data.timeline.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={aCopy.recent} />
                    {groupEntriesByDate(data.timeline.slice(0, recentLimit), (entry) => entry.at, {
                      locale,
                      labels: {
                        today: gt`Today`,
                        yesterday: gt`Yesterday`,
                        undated: gt`Earlier`,
                      },
                    }).map((group) => (
                      <View key={group.key} className="gap-1">
                        <Text className="mt-1 font-t3-medium text-xs text-foreground-muted">
                          {group.label}
                        </Text>
                        {group.items.map((entry) =>
                          entry.kind === "task" ? (
                            <ActivityTaskRow
                              key={`task:${entry.task.id}`}
                              task={entry.task}
                              time={entry.at ? format(entry.at) : null}
                              showReportPreview
                              onPress={() =>
                                session.openSource(
                                  { kind: "task", taskId: entry.task.id },
                                  entry.task.title,
                                )
                              }
                            />
                          ) : (
                            <GoalTimelineRow
                              key={`goal:${entry.event.revision}:${entry.event.goalId}:${entry.event.action}:${entry.event.taskId ?? ""}`}
                              goal={entry.goal}
                              event={entry.event}
                              time={format(entry.at)}
                              linkedTaskTitle={
                                tasksSupported && entry.event.taskId
                                  ? (data.links.find((item) => item.taskId === entry.event.taskId)
                                      ?.title ??
                                    tasks.find((item) => item.id === entry.event.taskId)?.title ??
                                    null)
                                  : null
                              }
                              onPress={() => openGoal(entry.goal)}
                            />
                          ),
                        )}
                      </View>
                    ))}
                    {data.timeline.length > recentLimit ? (
                      <Button
                        tone="text"
                        label={wCopy.more}
                        onPress={() => setRecentLimit(recentLimit + 12)}
                      />
                    ) : null}
                  </View>
                ) : null}

                {!localStatus &&
                allProposals.length === 0 &&
                routineProposals.length === 0 &&
                failures.length === 0 &&
                watchAlerts.length === 0 &&
                data.attention.length === 0 &&
                data.running.length === 0 &&
                data.timeline.length === 0 &&
                !tasksLoading &&
                !tasksFailed ? (
                  <Text className="py-6 text-center text-base leading-relaxed text-foreground-muted">
                    {aCopy.emptyActivity}
                  </Text>
                ) : null}
              </View>
            ) : (
              <View className="gap-4">
                {data.upcoming.length === 0 && watches.length === 0 && !routinesEnabled ? (
                  <Text className="py-6 text-center text-base leading-relaxed text-foreground-muted">
                    {aCopy.emptyUpcoming}
                  </Text>
                ) : (
                  <>
                    {data.upcoming.length > 0 ? (
                      <View className="gap-1">
                        {watches.length > 0 || routinesEnabled ? (
                          <SectionHeader title={wCopy.due} count={data.upcoming.length} />
                        ) : null}
                        {data.upcoming.map((goal) => (
                          <UpcomingGoalRow
                            key={goal.id}
                            session={session}
                            goal={goal}
                            onOpenGoal={() => openGoal(goal)}
                          />
                        ))}
                      </View>
                    ) : null}
                    {watches.length > 0 ? (
                      <View className="gap-1">
                        <SectionHeader title={trackCopy.checks} count={watches.length} />
                        {watches.map(({ goal, watch }) => (
                          <UpcomingWatchRow
                            key={goal.id}
                            session={session}
                            goal={goal}
                            watch={watch}
                            onPress={() => openGoal(goal)}
                          />
                        ))}
                      </View>
                    ) : null}
                    {routinesEnabled ? (
                      <View className="gap-2.5">
                        <SectionHeader
                          title={workCopy.routines}
                          count={routineItems.length + routineProposals.length}
                        />
                        <View className="flex-row flex-wrap items-center gap-2">
                          <Button
                            size="compact"
                            tone="contrast"
                            icon="plus"
                            label={workCopy.newWork}
                            disabled={data.archived}
                            onPress={() => {
                              Keyboard.dismiss();
                              openWork({ text: "" });
                            }}
                          />
                          <Button
                            size="compact"
                            tone="secondary"
                            icon="clock"
                            label={
                              routineItems.some((item) => item.runs.length > 0)
                                ? workCopy.history
                                : workCopy.viewWork
                            }
                            onPress={() => {
                              Keyboard.dismiss();
                              openWork();
                            }}
                          />
                        </View>
                        {routinesFailed ? (
                          <View
                            className="flex-row flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-2.5"
                            style={{
                              backgroundColor: theme.controlFill,
                              borderColor: theme.controlBorder,
                            }}
                          >
                            <Text
                              accessibilityRole="alert"
                              className="min-w-0 flex-1 text-sm text-danger-foreground"
                            >
                              {workCopy.error}
                            </Text>
                            <Button
                              size="compact"
                              label={workCopy.retry}
                              onPress={onRetryRoutines}
                            />
                          </View>
                        ) : routinesLoading &&
                          routineItems.length === 0 &&
                          routineProposals.length === 0 ? (
                          <View className="items-center py-2">
                            <AppActivityIndicator />
                          </View>
                        ) : routineProposals.length === 0 && routineItems.length === 0 ? (
                          <Text className="text-sm leading-relaxed text-foreground-muted">
                            {workCopy.empty}
                          </Text>
                        ) : (
                          <View className="gap-2">
                            {routineProposals.map((proposal) => (
                              <RoutineProposalCompactRow
                                key={proposal.id}
                                proposal={proposal}
                                archived={data.archived}
                                nowMs={nowMs}
                                onPress={() => {
                                  Keyboard.dismiss();
                                  openWork({ text: "", proposalId: proposal.id });
                                }}
                              />
                            ))}
                            {routineItems.map((routine) => (
                              <UpcomingRoutineRow
                                key={routine.id}
                                routine={routine}
                                onPress={() => {
                                  Keyboard.dismiss();
                                  openWork({ text: "", routineId: routine.id });
                                }}
                              />
                            ))}
                          </View>
                        )}
                      </View>
                    ) : null}
                  </>
                )}
              </View>
            )}
          </>
        )}
      </SheetScrollView>
    </Sheet>
  );
}

function SectionHeader({ title, count }: { readonly title: string; readonly count?: number }) {
  return (
    <View className="flex-row items-center gap-2 pb-1">
      <Text
        accessibilityRole="header"
        className="font-t3-semibold text-sm text-foreground-secondary"
      >
        {title}
      </Text>
      {count !== undefined ? (
        <Text className="text-xs text-foreground-muted tabular-nums">{count}</Text>
      ) : null}
    </View>
  );
}

function ActivityTaskRow({
  task,
  time,
  showReportPreview = false,
  onPress,
}: {
  readonly task: PavraTaskSummary;
  readonly time: string | null;
  readonly showReportPreview?: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const tCopy = pavraTaskCopy(m);
  const machineName = task.machineName ?? tCopy.unknownMachine;
  const statusLabel =
    task.status === "waiting" && task.pendingAttention === "approval"
      ? tCopy.waitingApproval
      : task.status === "waiting" && task.pendingAttention === "input"
        ? tCopy.waitingInput
        : pavraTaskStatusLabel(task.status, m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        task.workerName ? `@${task.workerName}` : null,
        machineName,
        statusLabel,
        time,
        task.title,
        task.unreachable ? tCopy.unreachable : null,
        task.status === "waiting" ? aCopy.taskHint : null,
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3 active:opacity-60"
    >
      <SymbolView name="server.rack" size={20} tintColorClassName="accent-foreground-muted" />
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row flex-wrap items-center gap-1.5">
          {task.workerName ? (
            <View className="rounded bg-subtle px-1.5 py-0.5">
              <Text numberOfLines={1} className="font-t3-medium text-2xs text-foreground">
                @{task.workerName}
              </Text>
            </View>
          ) : null}
          <Text
            numberOfLines={1}
            className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary"
          >
            {machineName}
          </Text>
          {task.workerKind === "sandbox" ? (
            <Text className="text-2xs text-foreground-muted">{tCopy.sandbox}</Text>
          ) : null}
          <PavraTaskStatusBadge status={task.status} label={statusLabel} />
          {time ? (
            <Text className="text-2xs text-foreground-muted tabular-nums">{time}</Text>
          ) : null}
        </View>
        <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
          {task.title}
        </Text>
        {showReportPreview && task.reportPreview ? (
          <Text numberOfLines={2} className="text-sm leading-snug text-foreground-secondary">
            {task.reportPreview}
          </Text>
        ) : null}
        {task.unreachable ? (
          <Text className="text-xs text-warning-foreground">{tCopy.unreachable}</Text>
        ) : null}
        {task.status === "waiting" ? (
          <Text className="text-xs leading-relaxed text-foreground-secondary">
            {aCopy.taskHint}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function GoalTimelineRow({
  goal,
  event,
  time,
  linkedTaskTitle,
  onPress,
}: {
  readonly goal: AssistantGoal;
  readonly event: PavraGoalEvent;
  readonly time: string;
  readonly linkedTaskTitle: string | null;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const icon = goalEventIcon(event.action);
  const eventLabel = aCopy.events[event.action];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[eventLabel, time, goal.title, linkedTaskTitle]
        .filter(Boolean)
        .join(", ")}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3 active:opacity-60"
    >
      <SymbolView name={icon.name} size={19} tintColorClassName={icon.tint} />
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row flex-wrap items-baseline justify-between gap-x-2">
          <Text className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary">
            {eventLabel}
          </Text>
          <Text className="text-2xs text-foreground-muted tabular-nums">{time}</Text>
        </View>
        <Text
          numberOfLines={2}
          className={cn(
            "text-base text-foreground",
            goal.completed && "text-foreground-muted line-through",
          )}
        >
          {goal.title}
        </Text>
        {linkedTaskTitle ? (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {linkedTaskTitle}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function UpcomingGoalRow({
  session,
  goal,
  onOpenGoal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly onOpenGoal: () => void;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after switching tabs or closing the sheet.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const actions = goalActions(session, goal);
  const reminder = reminderLabel(goal, wCopy, locale);
  const parent = goal.parentId
    ? session.workspace.goals.find((item) => item.id === goal.parentId)
    : null;
  const space = !goal.parentId
    ? session.workspace.spaces.find((item) => item.id === goal.spaceId)
    : null;
  const due = goal.followUp?.state === "due";
  const paused = goal.followUp?.state === "paused";
  const canAcknowledge = actions.includes("acknowledge");
  const canSnooze = actions.includes("snooze");
  const canResume = actions.includes("resume");

  const run = async (action: (typeof actions)[number]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, wCopy))
      .catch(() => false)
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setPending(false);
      });
  };

  return (
    <View className="gap-2 border-b border-border-subtle py-3">
      <View className="flex-row items-start gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[goal.title, reminder].filter(Boolean).join(", ")}
          accessibilityHint={session.openGoal ? trackCopy.detail : wCopy.editGoal}
          onPress={onOpenGoal}
          className="min-h-11 min-w-0 flex-1 gap-1 active:opacity-60"
        >
          <View className="flex-row items-center gap-2">
            <SymbolView
              name={due ? "bell.badge" : paused ? "pause" : "calendar.badge.clock"}
              size={16}
              tintColorClassName={
                due
                  ? "accent-warning-foreground"
                  : paused
                    ? "accent-foreground-muted"
                    : "accent-foreground-secondary"
              }
            />
            <Text
              className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
              numberOfLines={2}
            >
              {goal.title}
            </Text>
          </View>
          {goal.detail ? (
            <Text numberOfLines={2} className="text-sm leading-snug text-foreground-secondary">
              {goal.detail}
            </Text>
          ) : null}
          {parent || space ? (
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {[parent?.title, space?.title].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
          {reminder ? (
            <Text
              className={cn(
                "text-sm",
                due
                  ? "font-t3-medium text-warning-foreground"
                  : paused
                    ? "text-foreground-muted"
                    : "text-foreground-secondary",
              )}
            >
              {reminder}
            </Text>
          ) : null}
        </Pressable>
        <Menu
          accessibilityLabel={`${wCopy.goalActions} · ${goal.title}`}
          actions={actions.map((action) => ({ id: action, title: wCopy[action] }))}
          onPressAction={({ nativeEvent: { event } }) => {
            const action = actions.find((id) => id === event);
            if (action) void run(action);
          }}
        >
          <View className="h-11 w-11 items-center justify-center">
            <SymbolView name="ellipsis" size={20} tintColorClassName="accent-foreground-muted" />
          </View>
        </Menu>
      </View>

      {canAcknowledge || canSnooze || canResume ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {canAcknowledge ? (
            <Button
              size="compact"
              tone="contrast"
              label={wCopy.acknowledge}
              disabled={pending}
              onPress={() => void run("acknowledge")}
            />
          ) : null}
          {canSnooze ? (
            <Button
              size="compact"
              tone="secondary"
              icon="clock"
              accessibilityLabel={wCopy.snooze}
              label={formatDuration(3_600_000, m)}
              disabled={pending}
              onPress={() => void run("snooze")}
            />
          ) : null}
          {canResume ? (
            <Button
              size="compact"
              tone="secondary"
              icon="play"
              label={wCopy.resume}
              disabled={pending}
              onPress={() => void run("resume")}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function UpcomingWatchRow({
  session,
  goal,
  watch,
  onPress,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly watch: PavraGoalWatch;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const tracking = goalTrackingFor(session, goal.id);
  const parent = goal.parentId
    ? session.workspace.goals.find((item) => item.id === goal.parentId)
    : null;
  const space = !goal.parentId
    ? session.workspace.spaces.find((item) => item.id === goal.spaceId)
    : null;
  const schedule = formatProposalSchedule(
    { ...watch.schedule, startAt: watch.nextAt },
    wCopy[watch.schedule.repeat],
    locale,
  );
  const hasAlert = !watch.paused && Boolean(watch.alertAt);
  const scheduleSummary = watch.paused
    ? `${trackCopy.inactive} · ${schedule.repeatLabel} · ${watch.schedule.timeZone}`
    : `${schedule.repeatLabel} · ${schedule.formattedTime} · ${watch.schedule.timeZone}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        goal.title,
        hasAlert ? trackCopy.alerts : null,
        tracking.latest ? trackCopy[tracking.latest.progress] : null,
        scheduleSummary,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={trackCopy.detail}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3 active:opacity-60"
    >
      <SymbolView
        name={
          hasAlert ? "exclamationmark.triangle" : watch.paused ? "pause" : "calendar.badge.clock"
        }
        size={17}
        tintColorClassName={
          hasAlert
            ? "accent-warning-foreground"
            : watch.paused
              ? "accent-foreground-muted"
              : "accent-foreground-secondary"
        }
      />
      <View className="min-w-0 flex-1 gap-1">
        <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
          {goal.title}
        </Text>
        {parent || space ? (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {[parent?.title, space?.title].filter(Boolean).join(" · ")}
          </Text>
        ) : null}
        {tracking.latest || hasAlert ? (
          <View className="flex-row flex-wrap items-center gap-1.5">
            {tracking.latest ? <GoalProgressBadge progress={tracking.latest.progress} /> : null}
            {hasAlert ? (
              <Text className="font-t3-medium text-xs text-warning-foreground">
                {trackCopy.alerts}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Text
          className={cn(
            "text-xs",
            hasAlert
              ? "font-t3-medium text-warning-foreground"
              : watch.paused
                ? "text-foreground-muted"
                : "text-foreground-secondary",
          )}
        >
          {scheduleSummary}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

const MACHINE_BADGE_BG = {
  local: "bg-subtle",
  contacted: "bg-subtle",
  unreachable: "bg-warning",
  unknown: "bg-subtle",
} as const satisfies Record<WorkMachine["state"], string>;

const MACHINE_BADGE_DOT = {
  local: "bg-foreground-secondary",
  contacted: "bg-foreground-muted",
  unreachable: "bg-warning-foreground",
  unknown: "bg-foreground-muted",
} as const satisfies Record<WorkMachine["state"], string>;

const MACHINE_BADGE_TEXT = {
  local: "text-foreground-secondary",
  contacted: "text-foreground-muted",
  unreachable: "text-warning-foreground",
  unknown: "text-foreground-muted",
} as const satisfies Record<WorkMachine["state"], string>;

interface MachineNotesEditorState {
  readonly machineId: string;
  readonly machineName: string;
  readonly snapshot: PavraMachineNotesSnapshot;
}

function MachineNotesSheet({
  session,
  editor,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly editor: MachineNotesEditorState;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const trackCopy = pavraTrackingCopy(m);
  const runNotes = useAtomCommand(projectEnvironment.pavraMachineNotes, { reportFailure: false });
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(editor.snapshot.content);
  const [changed, setChanged] = useState<PavraMachineNotesSnapshot | null>(null);
  const [saving, setSaving] = useState(false);
  const lockRef = useRef(false);
  const tooLong = content.trimEnd().split(/\r\n?|\n/).length > PAVRA_MEMORY_LINES;

  const save = async () => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSaving(true);
    const result = await runNotes({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "save",
        machineId: editor.machineId,
        content,
        revision: snapshot.revision,
      },
    });
    lockRef.current = false;
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          trackCopy.notesSaveError,
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        );
      }
      return;
    }
    if (result.value.conflict) {
      setChanged(result.value);
      return;
    }
    onClose();
  };

  return (
    <Sheet
      title={`${trackCopy.machineNotes} · ${editor.machineName}`}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <SheetScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 12,
        }}
      >
        <Text textRole="footnote" className="text-foreground-muted">
          {trackCopy.machineNotesHint}
        </Text>
        <AppTextInput
          multiline
          className="min-h-36 max-h-72"
          scrollEnabled
          textAlignVertical="top"
          maxLength={PAVRA_MEMORY_CHARS}
          value={content}
          editable={!saving}
          accessibilityLabel={`${trackCopy.machineNotes} (${editor.machineName})`}
          placeholder={trackCopy.machineNotesPlaceholder}
          onChangeText={setContent}
        />
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Leave out passwords and keys.`}
        </Text>
        {tooLong ? (
          <Text textRole="footnote" className="text-danger-foreground">
            {trackCopy.notesTooLong}
          </Text>
        ) : null}
        {changed ? (
          <View className="gap-3">
            <Text textRole="body">{trackCopy.notesConflict}</Text>
            <Text selectable textRole="footnote">
              {changed.content || trackCopy.notesEmpty}
            </Text>
            <Button
              tone="secondary"
              label={trackCopy.loadLatest}
              onPress={() => {
                setSnapshot(changed);
                setContent(changed.content);
                setChanged(null);
              }}
            />
            <Button
              tone="secondary"
              label={trackCopy.keepDraft}
              onPress={() => {
                setSnapshot(changed);
                setChanged(null);
              }}
            />
          </View>
        ) : null}
        <Button
          fullWidth
          tone="primary"
          label={trackCopy.saveNotes}
          loading={saving}
          disabled={!!changed || tooLong || content === snapshot.content}
          onPress={() => void save()}
        />
      </SheetScrollView>
    </Sheet>
  );
}

function MachinesOverviewPanel({
  session,
  tasks,
  tasksFailed,
  onRetryTasks,
}: {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly tasksFailed: boolean;
  readonly onRetryTasks: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const tCopy = pavraTaskCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();
  const overviewAtom = projectEnvironment.pavraWorkOverviewAtom(session.threadRef);
  const progress = useAtomValue(overviewAtom);
  const refresh = useAtomRefresh(overviewAtom);
  const { environments } = useEnvironments();
  const canEditNotes = useAtomValue(
    projectEnvironment.pavraMachineNotes.permissionAtom(session.threadRef.environmentId),
  );
  const hostConfig = environments.find(
    (entry) => entry.environmentId === session.threadRef.environmentId,
  )?.serverConfig;
  const hostSupportsDirectWorkers = hostConfig?.pavraHost?.directWorkers === true;
  const hostSupportsNotes =
    hostConfig?.pavraHost?.machineNotes === true || hostConfig?.pavraNode?.machineNotes === true;
  const machineSupportsNotes = (machineId: string): boolean => {
    if (!canEditNotes || !hostSupportsNotes) return false;
    const matched = environments.find(
      (entry) =>
        entry.serverConfig?.pavraHost?.id === machineId ||
        entry.serverConfig?.pavraNode?.id === machineId ||
        entry.serverConfig?.pavraMachine?.id === machineId ||
        entry.serverConfig?.pavraMemberId === machineId,
    );
    if (!matched?.serverConfig) return true;
    return (
      matched.serverConfig.pavraHost?.machineNotes === true ||
      matched.serverConfig.pavraNode?.machineNotes === true
    );
  };
  const runNotes = useAtomCommand(projectEnvironment.pavraMachineNotes, { reportFailure: false });
  const [loadingNotesFor, setLoadingNotesFor] = useState<string | null>(null);
  const [notesEditor, setNotesEditor] = useState<MachineNotesEditorState | null>(null);

  const overview =
    progress._tag === "Success"
      ? matchingWorkOverview(progress.value, session.threadRef.threadId)
      : null;
  const failed = progress._tag === "Failure" || (progress._tag === "Success" && overview === null);
  const loading = progress._tag === "Initial" || progress.waiting === true;

  const stateLabels: Record<WorkMachine["state"], string> = {
    local: trackCopy.coordinator,
    contacted: trackCopy.contacted,
    unreachable: trackCopy.unreachable,
    unknown: trackCopy.unknown,
  };

  const visibleMachines = overview
    ? overview.machines.filter((machine) => hostSupportsDirectWorkers || machine.state !== "local")
    : [];
  const grouped = overview ? activeTasksByMachine(visibleMachines, tasks) : null;

  const openNotes = async (machineId: string, machineName: string) => {
    if (loadingNotesFor !== null) return;
    setLoadingNotesFor(machineId);
    const result = await runNotes({
      environmentId: session.threadRef.environmentId,
      input: {
        action: "read",
        machineId,
      },
    });
    setLoadingNotesFor(null);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          trackCopy.notesLoadError,
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        );
      }
      return;
    }
    setNotesEditor({
      machineId,
      machineName,
      snapshot: result.value,
    });
  };

  return (
    <View className="gap-4">
      <View className="flex-row flex-wrap items-start justify-between gap-2">
        <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
          {trackCopy.machineHint}
        </Text>
        <Button
          size="compact"
          tone="secondary"
          icon="arrow.clockwise"
          label={trackCopy.refresh}
          disabled={loading}
          onPress={() => {
            refresh();
            if (tasksFailed) onRetryTasks();
          }}
        />
      </View>

      {tasksFailed ? (
        <View
          className="flex-row flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-2.5"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
            {tCopy.progressError}
          </Text>
          <Button size="compact" label={tCopy.retry} onPress={onRetryTasks} />
        </View>
      ) : null}

      {failed ? (
        <View
          className="flex-row flex-wrap items-center gap-2 rounded-2xl border px-3.5 py-3"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm text-danger-foreground">
            {trackCopy.loadError}
          </Text>
          <Button size="compact" label={trackCopy.retry} onPress={refresh} />
        </View>
      ) : !overview && loading ? (
        <View className="items-center py-6">
          <AppActivityIndicator />
        </View>
      ) : !grouped || grouped.groups.length === 0 ? (
        <Text className="py-6 text-center text-sm leading-relaxed text-foreground-muted">
          {trackCopy.idle}
        </Text>
      ) : (
        <View className="gap-3">
          {grouped.groups.map(({ machine, active, attentionCount }) => {
            const runningCount = active.length - attentionCount;
            const orderedActive = [
              ...active.filter((task) => task.status === "waiting" || task.unreachable),
              ...active.filter((task) => task.status !== "waiting" && !task.unreachable),
            ];
            return (
              <View
                key={machine.id}
                className="gap-2.5 rounded-2xl border p-3.5"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
              >
                <View className="flex-row items-start gap-2.5">
                  <View className="pt-0.5">
                    <SymbolView
                      name={
                        machine.state === "unreachable"
                          ? "wifi.slash"
                          : machine.state === "local"
                            ? "desktopcomputer"
                            : "server.rack"
                      }
                      size={18}
                      tintColorClassName={
                        machine.state === "unreachable"
                          ? "accent-warning-foreground"
                          : "accent-foreground-secondary"
                      }
                    />
                  </View>
                  <View className="min-w-0 flex-1 gap-1">
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Text
                        numberOfLines={1}
                        className="min-w-0 shrink font-t3-semibold text-base text-foreground"
                      >
                        {machine.name}
                      </Text>
                      <View
                        className={cn(
                          "shrink-0 flex-row items-center gap-1.5 rounded-full px-2 py-0.5",
                          MACHINE_BADGE_BG[machine.state],
                        )}
                      >
                        <View
                          className={cn(
                            "h-1.5 w-1.5 shrink-0 rounded-full",
                            MACHINE_BADGE_DOT[machine.state],
                          )}
                        />
                        <Text
                          className={cn("font-t3-bold text-2xs", MACHINE_BADGE_TEXT[machine.state])}
                        >
                          {stateLabels[machine.state]}
                        </Text>
                      </View>
                    </View>
                    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                      <Text className="text-xs text-foreground-muted">
                        {machine.state === "local" ? trackCopy.localHost : trackCopy.directGateway}
                      </Text>
                      {machine.lastContactAt ? (
                        <Text className="text-xs text-foreground-muted tabular-nums">
                          {`${trackCopy.lastContact} · ${format(machine.lastContactAt)}`}
                        </Text>
                      ) : null}
                      {attentionCount > 0 ? (
                        <Text className="font-t3-medium text-xs text-warning-foreground tabular-nums">
                          {`${aCopy.attention} · ${attentionCount}`}
                        </Text>
                      ) : null}
                      {runningCount > 0 ? (
                        <Text className="text-xs text-foreground-secondary tabular-nums">
                          {`${aCopy.running} · ${runningCount}`}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                  {machineSupportsNotes(machine.id) ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      icon="doc.text"
                      label={trackCopy.machineNotes}
                      loading={loadingNotesFor === machine.id}
                      disabled={loadingNotesFor !== null}
                      onPress={() => void openNotes(machine.id, machine.name)}
                    />
                  ) : null}
                </View>

                {orderedActive.length === 0 ? (
                  <Text className="text-xs text-foreground-muted">{trackCopy.idle}</Text>
                ) : (
                  <View className="border-t border-border-subtle pt-1">
                    {orderedActive.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        task={task}
                        time={task.updatedAt ? format(task.updatedAt) : null}
                        onPress={() =>
                          session.openSource({ kind: "task", taskId: task.id }, task.title)
                        }
                      />
                    ))}
                  </View>
                )}
              </View>
            );
          })}

          {grouped.unassignedActive.length > 0 ? (
            <View className="gap-1">
              <SectionHeader title={tCopy.tasks} count={grouped.unassignedActive.length} />
              {grouped.unassignedActive.map((task) => (
                <ActivityTaskRow
                  key={task.id}
                  task={task}
                  time={task.updatedAt ? format(task.updatedAt) : null}
                  onPress={() => session.openSource({ kind: "task", taskId: task.id }, task.title)}
                />
              ))}
            </View>
          ) : null}
        </View>
      )}
      {notesEditor ? (
        <MachineNotesSheet
          key={`${notesEditor.machineId}:${notesEditor.snapshot.revision}`}
          session={session}
          editor={notesEditor}
          onClose={() => setNotesEditor(null)}
        />
      ) : null}
    </View>
  );
}

function IdentityPreferencesPanel({
  session,
  sideTitle,
  archived,
  onEditIdentity,
  onOpenPreferences,
  onOpenMemory,
}: {
  readonly session: AssistantSession;
  readonly sideTitle: string | null;
  readonly archived: boolean;
  readonly onEditIdentity: () => void;
  readonly onOpenPreferences?: () => void;
  readonly onOpenMemory?: () => void;
}) {
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const jCopy = pavraJournalCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const theme = usePersonalChatTheme();
  const preferencesPreview = !sideTitle ? session.workspace.preferences.trim() : "";

  return (
    <View className="gap-4">
      <View
        className="gap-3 rounded-2xl border p-4"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      >
        <View className="flex-row items-center gap-3">
          <AssistantAvatar size={44} />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text numberOfLines={1} className="font-t3-semibold text-base text-foreground">
              {session.workspace.displayName}
            </Text>
            <View className="flex-row flex-wrap items-center gap-2">
              <Text numberOfLines={1} className="min-w-0 shrink text-sm text-foreground-secondary">
                {sideTitle ?? wCopy.main}
              </Text>
              {archived ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text className="font-t3-medium text-2xs text-foreground-muted">
                    {wCopy.archived}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>
        {preferencesPreview ? (
          <View className="gap-1 border-t border-border-subtle pt-2.5">
            <Text className="font-t3-medium text-xs text-foreground-muted">
              {wCopy.preferences}
            </Text>
            <Text numberOfLines={3} className="text-sm leading-relaxed text-foreground-secondary">
              {preferencesPreview}
            </Text>
          </View>
        ) : null}
      </View>

      {session.museSupported === true ? (
        <AssistantIdentityFilesPanel
          session={session}
          sideTitle={sideTitle}
          onEditIdentity={onEditIdentity}
          onOpenPreferences={onOpenPreferences}
          onOpenMemory={onOpenMemory}
        />
      ) : (
        <View className="gap-2">
          <ProfileActionRow
            icon="pencil"
            title={sideTitle ? aCopy.manageChat : trackCopy.editIdentity}
            subtitle={sideTitle ? wCopy.newChatHint : wCopy.preferencesHint}
            onPress={onEditIdentity}
          />
          {session.journalSupported && onOpenPreferences ? (
            <ProfileActionRow
              icon="slider.horizontal.3"
              title={trackCopy.preferences}
              subtitle={jCopy.quietHint}
              onPress={onOpenPreferences}
            />
          ) : null}
          {session.journalSupported && onOpenMemory ? (
            <ProfileActionRow
              icon="brain"
              title={trackCopy.memory}
              subtitle={`${jCopy.notes} · ${jCopy.shared}`}
              onPress={onOpenMemory}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

function ProfileActionRow({
  icon,
  title,
  subtitle,
  onPress,
}: {
  readonly icon: AppSymbolName;
  readonly title: string;
  readonly subtitle: string;
  readonly onPress: () => void;
}) {
  const theme = usePersonalChatTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={subtitle}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <SymbolView name={icon} size={19} tintColorClassName="accent-foreground-secondary" />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
          {title}
        </Text>
        <Text numberOfLines={2} className="text-xs leading-relaxed text-foreground-muted">
          {subtitle}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function ProposalDetailView({
  session,
  proposal,
  allProposals,
  archived,
  tasksSupported,
  tasks,
  links,
  nowMs,
  busyDecision,
  showBack,
  onBack,
  onSelectProposal,
  onDecide,
}: {
  readonly session: AssistantSession;
  readonly proposal: PavraPlanReview;
  readonly allProposals: readonly PavraPlanReview[];
  readonly archived: boolean;
  readonly tasksSupported: boolean;
  readonly tasks: readonly PavraTaskSummary[];
  readonly links: readonly {
    readonly goalId: string;
    readonly taskId: string;
    readonly title: string;
  }[];
  readonly nowMs: number;
  readonly busyDecision: "accept" | "dismiss" | null;
  readonly showBack: boolean;
  readonly onBack: () => void;
  readonly onSelectProposal: (proposalId: string) => void;
  readonly onDecide: (decision: "accept" | "dismiss") => void;
}) {
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const tCopy = pavraTaskCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const theme = usePersonalChatTheme();
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const busy = busyDecision !== null;
  const isWatchProposal = proposal.action === "track" || proposal.action === "createTracked";

  const evalResult = evaluatePlanProposal(
    proposal,
    session.workspace,
    session.threadRef.threadId,
    archived,
    nowMs,
    tasksSupported,
  );
  const scheduleInfo = proposal.schedule
    ? formatProposalSchedule(proposal.schedule, wCopy[proposal.schedule.repeat], locale)
    : null;
  const previousWatch = evalResult.currentWatch;
  const previousSchedule = previousWatch
    ? formatProposalSchedule(
        { ...previousWatch.schedule, startAt: previousWatch.nextAt },
        wCopy[previousWatch.schedule.repeat],
        locale,
      )
    : null;
  const currentReminder =
    evalResult.currentGoal &&
    (proposal.action === "setReminder" ||
      proposal.action === "pause" ||
      proposal.action === "resume" ||
      proposal.action === "cancel" ||
      proposal.action === "snooze" ||
      proposal.action === "acknowledge" ||
      proposal.action === "complete")
      ? reminderLabel(evalResult.currentGoal, wCopy, locale)
      : null;

  // Never expose private task titles to devices lacking task read permission.
  const taskTitle =
    tasksSupported && (proposal.taskTitle || proposal.taskId)
      ? (proposal.taskTitle ??
        links.find((item) => item.taskId === proposal.taskId)?.title ??
        tasks.find((item) => item.id === proposal.taskId)?.title ??
        null)
      : null;

  const hasMeta = Boolean(
    evalResult.parentGoal ||
    evalResult.space ||
    proposal.action === "create" ||
    proposal.action === "createTracked" ||
    taskTitle ||
    currentReminder ||
    scheduleInfo ||
    isWatchProposal,
  );

  return (
    <View className="gap-4">
      {showBack ? (
        <Button
          size="compact"
          tone="text"
          icon="arrow.left"
          label={aCopy.status}
          disabled={busy}
          onPress={onBack}
        />
      ) : null}

      {allProposals.length > 1 ? (
        <View accessibilityRole="tablist" className="flex-row flex-wrap gap-2">
          {allProposals.map((item, index) => {
            const selected = item.id === proposal.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                disabled={busy}
                onPress={() => onSelectProposal(item.id)}
                className="min-h-10 max-w-full flex-row items-center gap-1.5 rounded-full border px-3 py-1.5 active:opacity-70"
                style={{
                  backgroundColor: selected ? theme.userBubble : theme.controlFill,
                  borderColor: theme.controlBorder,
                }}
              >
                <Text
                  numberOfLines={1}
                  className={cn(
                    "shrink text-xs",
                    selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {`${index + 1}. ${aCopy.actions[item.action]}`}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {evalResult.blockReason !== null ? (
        <View
          accessibilityRole="alert"
          className="flex-row items-start gap-2.5 rounded-2xl bg-warning px-3.5 py-3"
        >
          <View className="pt-0.5">
            <SymbolView
              name={
                evalResult.blockReason === "archived"
                  ? "archivebox"
                  : evalResult.blockReason === "expired"
                    ? "clock"
                    : "exclamationmark.triangle"
              }
              size={16}
              tintColorClassName="accent-warning-foreground"
            />
          </View>
          <Text className="min-w-0 flex-1 font-t3-medium text-sm leading-relaxed text-warning-foreground">
            {evalResult.blockReason === "archived"
              ? aCopy.locked
              : evalResult.blockReason === "expired"
                ? `${wCopy.futureTime} ${aCopy.stale}`
                : aCopy.stale}
          </Text>
        </View>
      ) : null}

      <View
        className="gap-3 rounded-2xl border p-3.5"
        style={{
          backgroundColor: theme.controlFill,
          borderColor: theme.controlBorder,
        }}
      >
        <View className="flex-row flex-wrap items-baseline justify-between gap-2">
          <Text
            accessibilityRole="header"
            className="font-t3-medium text-xs text-foreground-secondary"
          >
            {aCopy.actions[proposal.action]}
          </Text>
          <Text className="text-xs text-foreground-muted tabular-nums">
            {format(proposal.createdAt)}
          </Text>
        </View>

        {proposal.action === "update" && evalResult.currentGoal ? (
          <View className="gap-3">
            <View className="gap-1 rounded-xl border border-border-subtle p-3">
              <Text className="text-xs font-t3-medium text-foreground-muted">{aCopy.previous}</Text>
              <Text className="text-base text-foreground-secondary">
                {evalResult.currentGoal.title}
              </Text>
              {evalResult.currentGoal.detail ? (
                <Text className="text-sm leading-relaxed text-foreground-muted">
                  {evalResult.currentGoal.detail}
                </Text>
              ) : null}
            </View>
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-secondary">{wCopy.name}</Text>
              <Text className="font-t3-semibold text-base text-foreground">{proposal.title}</Text>
              {evalResult.detailChange === "cleared" ? (
                <Text className="text-sm text-warning-foreground">{aCopy.clearDetail}</Text>
              ) : evalResult.detailChange === "updated" || evalResult.detailChange === "added" ? (
                <View className="gap-0.5 pt-1">
                  <Text className="text-xs font-t3-medium text-foreground-secondary">
                    {wCopy.detail}
                  </Text>
                  <Text className="text-sm leading-relaxed text-foreground">{proposal.detail}</Text>
                </View>
              ) : null}
            </View>
          </View>
        ) : (
          <View className="gap-1.5">
            <Text className="font-t3-semibold text-lg text-foreground">
              {evalResult.currentGoal?.title ?? proposal.title}
            </Text>
            {proposal.detail || evalResult.currentGoal?.detail ? (
              <Text className="text-sm leading-relaxed text-foreground-secondary">
                {proposal.detail ?? evalResult.currentGoal?.detail}
              </Text>
            ) : null}
          </View>
        )}

        {hasMeta ? (
          <View className="gap-2 border-t border-border-subtle pt-3">
            {evalResult.parentGoal ? (
              <MetaRow icon="list.bullet.indent" value={evalResult.parentGoal.title} />
            ) : null}
            {evalResult.space ||
            proposal.action === "create" ||
            proposal.action === "createTracked" ? (
              <MetaRow
                icon="folder"
                label={wCopy.spaces}
                value={evalResult.space ? evalResult.space.title : wCopy.noSpace}
              />
            ) : null}
            {taskTitle ? (
              <MetaRow icon="server.rack" label={tCopy.tasks} value={taskTitle} />
            ) : null}
            {currentReminder ? (
              <MetaRow
                icon="clock"
                label={proposal.action === "setReminder" ? aCopy.previous : wCopy.startAt}
                value={currentReminder}
              />
            ) : null}
            {previousWatch && previousSchedule ? (
              <MetaRow
                icon="clock"
                label={trackCopy.currentSchedule}
                value={[
                  previousWatch.paused && trackCopy.inactive,
                  previousSchedule.repeatLabel,
                  previousSchedule.formattedTime,
                  previousSchedule.timeZone,
                  trackCopy.staleDays,
                  staleDaysLabel(previousWatch.staleDays, trackCopy),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
            ) : null}
            {scheduleInfo ? (
              <MetaRow
                icon="calendar.badge.clock"
                label={
                  previousWatch
                    ? trackCopy.proposedSchedule
                    : isWatchProposal
                      ? trackCopy.next
                      : wCopy.startAt
                }
                value={`${scheduleInfo.repeatLabel} · ${scheduleInfo.formattedTime} · ${scheduleInfo.timeZone}`}
              />
            ) : null}
            {isWatchProposal ? (
              <MetaRow
                icon="clock"
                label={trackCopy.staleDays}
                value={staleDaysLabel(proposal.staleDays, trackCopy)}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <View className="gap-2">
        {previousWatch ? (
          <Text className="text-xs leading-relaxed text-warning-foreground">
            {trackCopy.replaceWatch}
          </Text>
        ) : null}
        {isWatchProposal ? (
          <Text className="text-xs leading-relaxed text-foreground-secondary">
            {trackCopy.checkHint}
          </Text>
        ) : null}

        {evalResult.hasReminderRisk ? (
          <View className="flex-row items-start gap-2.5 rounded-2xl bg-warning px-3.5 py-3">
            <View className="pt-0.5">
              <SymbolView
                name="exclamationmark.triangle"
                size={16}
                tintColorClassName="accent-warning-foreground"
              />
            </View>
            <Text className="min-w-0 flex-1 text-sm leading-relaxed text-warning-foreground">
              {aCopy.completionHint}
            </Text>
          </View>
        ) : null}

        {evalResult.isLinkAction ? (
          <Text className="text-xs leading-relaxed text-foreground-secondary">
            {aCopy.linkHint}
          </Text>
        ) : null}

        {evalResult.showSharedScope ? (
          <Text className="text-xs leading-relaxed text-foreground-secondary">
            {isWatchProposal ? trackCopy.shareGoal : aCopy.sharedHint}
          </Text>
        ) : null}
      </View>

      <View className="flex-row flex-wrap justify-end gap-2">
        <Button
          tone="secondary"
          label={aCopy.dismiss}
          disabled={busy}
          loading={busyDecision === "dismiss"}
          onPress={() => onDecide("dismiss")}
        />
        {evalResult.canAccept ? (
          <Button
            tone="contrast"
            label={aCopy.accept}
            disabled={busy}
            loading={busyDecision === "accept"}
            onPress={() => onDecide("accept")}
          />
        ) : null}
      </View>
    </View>
  );
}

function MetaRow({
  icon,
  label,
  value,
}: {
  readonly icon: AppSymbolName;
  readonly label?: string;
  readonly value: string;
}) {
  return (
    <View className="flex-row items-start gap-2.5">
      <View className="pt-0.5">
        <SymbolView name={icon} size={15} tintColorClassName="accent-foreground-muted" />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        {label ? <Text className="text-xs text-foreground-muted">{label}</Text> : null}
        <Text className="text-sm leading-snug text-foreground">{value}</Text>
      </View>
    </View>
  );
}

function RoutineProposalCompactRow({
  proposal,
  archived,
  nowMs,
  onPress,
}: {
  readonly proposal: PavraRoutineProposal;
  readonly archived: boolean;
  readonly nowMs: number;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();

  const expired = !isValidFutureRoutineSchedule(proposal.schedule, nowMs);
  const blocked = archived || expired;
  const schedule = formatRoutineSchedule(
    proposal.schedule,
    workCopy[proposal.schedule.repeat],
    locale,
  );
  const createdAt = format(proposal.createdAt);
  const meta = `${proposal.machineName} · ${schedule.repeatLabel} · ${schedule.formattedTime} · ${schedule.timeZone}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        workCopy.waiting,
        proposal.machineName,
        proposal.text,
        schedule.repeatLabel,
        schedule.formattedTime,
        createdAt,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={workCopy.reviewSchedule}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <SymbolView
        name={blocked ? "exclamationmark.triangle" : "calendar.badge.clock"}
        size={19}
        tintColorClassName={blocked ? "accent-warning-foreground" : "accent-primary-text"}
      />
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <Text
            className={cn(
              "min-w-0 shrink font-t3-medium text-xs",
              blocked ? "text-warning-foreground" : "text-primary-text",
            )}
          >
            {workCopy.waiting}
          </Text>
          <Text className="text-2xs text-foreground-muted tabular-nums">{createdAt}</Text>
        </View>
        <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
          {proposal.text}
        </Text>
        <Text numberOfLines={2} className="text-xs text-foreground-secondary">
          {meta}
        </Text>
        {blocked ? (
          <Text numberOfLines={2} className="text-xs text-warning-foreground">
            {archived ? workCopy.archived : wCopy.futureTime}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function UpcomingRoutineRow({
  routine,
  onPress,
}: {
  readonly routine: PavraRoutine;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();

  const schedule = formatRoutineSchedule(
    routine.schedule,
    workCopy[routine.schedule.repeat],
    locale,
    routine.nextAt,
  );
  const latestRun = routine.runs[0] ?? null;
  const failedLatest = latestRun?.outcome === "failed";
  const scheduleSummary = routine.paused
    ? `${workCopy.paused} · ${schedule.repeatLabel} · ${routine.schedule.timeZone}`
    : `${schedule.repeatLabel} · ${schedule.formattedTime} · ${routine.schedule.timeZone}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        routine.machineName,
        routine.paused ? workCopy.paused : schedule.repeatLabel,
        routine.text,
        scheduleSummary,
        latestRun ? workCopy[latestRun.outcome] : null,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={workCopy.viewWork}
      onPress={onPress}
      className="min-h-14 flex-row items-center gap-3 border-b border-border-subtle py-3 active:opacity-60"
    >
      <SymbolView
        name={
          routine.paused
            ? "pause"
            : failedLatest
              ? "exclamationmark.triangle"
              : "calendar.badge.clock"
        }
        size={17}
        tintColorClassName={
          routine.paused
            ? "accent-foreground-muted"
            : failedLatest
              ? "accent-warning-foreground"
              : "accent-foreground-secondary"
        }
      />
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row flex-wrap items-center gap-1.5">
          <Text
            numberOfLines={1}
            className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary"
          >
            {routine.machineName}
          </Text>
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text
              className={cn(
                "font-t3-bold text-2xs",
                routine.paused ? "text-foreground-muted" : "text-foreground-secondary",
              )}
            >
              {routine.paused ? workCopy.paused : schedule.repeatLabel}
            </Text>
          </View>
        </View>
        <Text
          numberOfLines={2}
          className={cn(
            "font-t3-medium text-base",
            routine.paused ? "text-foreground-secondary" : "text-foreground",
          )}
        >
          {routine.text}
        </Text>
        <Text
          numberOfLines={2}
          className={cn(
            "text-xs",
            routine.paused ? "text-foreground-muted" : "text-foreground-secondary",
          )}
        >
          {scheduleSummary}
        </Text>
        {latestRun ? (
          <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
            <RoutineOutcomeBadge outcome={latestRun.outcome} />
            <Text className="text-2xs text-foreground-muted tabular-nums">
              {format(latestRun.at)}
            </Text>
            <Text className="text-2xs text-foreground-muted tabular-nums">
              {`${workCopy.history} · ${routine.runs.length}`}
            </Text>
          </View>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
