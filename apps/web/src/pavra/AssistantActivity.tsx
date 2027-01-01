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
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraRoutine,
  PavraRoutineProposal,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type {
  PavraGoalEvent,
  PavraGoalWatch,
  PavraPlanReview,
} from "@t3tools/contracts/pavraWorkspace";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { heartbeatStatusLabel, pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy, staleDaysLabel } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { PAVRA } from "@t3tools/shared/pavraIdentity";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BellIcon,
  CalendarClockIcon,
  CheckSquare2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  HistoryIcon,
  Link2Icon,
  MonitorIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RepeatIcon,
  ServerIcon,
  SquareCheckBigIcon,
  UserRoundCogIcon,
} from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowAfter } from "~/hooks/useDeadline";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useThreadShell } from "~/state/entities";
import { textDirection } from "~/textDirection";
import { AssistantAvatar } from "./AssistantAvatar";
import { GoalProgressBadge } from "./AssistantGoals";
import { GoalTaskLinkMenu, hasSessionActivity } from "./AssistantGoalTasks";
import { AssistantIdentityView } from "./AssistantIdentityFiles";
import { AssistantMachinesView } from "./AssistantMachines";
import {
  formatRoutineSchedule,
  keyedRoutineRuns,
  sortRoutineProposals,
  sortRoutines,
} from "./AssistantRoutineModel";
import { RoutineRunOutcomeBadge } from "./AssistantRoutineViews";
import { PavraTaskIcon, PavraTaskMetadata } from "./PavraTaskProgress";

const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));
const noRoutinesAtom: Atom.Atom<AsyncResult.AsyncResult<PavraRoutinesSnapshot, never>> = Atom.make(
  AsyncResult.initial(),
);
const noJournalAtom: Atom.Atom<AsyncResult.AsyncResult<PavraJournal, never>> = Atom.make(
  AsyncResult.initial(),
);
const noRoutines: readonly PavraRoutine[] = [];
const noRoutineProposals: readonly PavraRoutineProposal[] = [];

type ActivityTab = "activity" | "approvals" | "upcoming" | "identity";
type ActivityPage = "machines" | "profile";

interface ActivityDialogProps {
  readonly session: AssistantSession;
  readonly tasksSupported: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly editIdentity: () => void;
  readonly onOpenPreferences?: () => void;
  readonly onOpenMemory?: () => void;
  readonly onClose: () => void;
}

export function AssistantActivityDialog(props: ActivityDialogProps) {
  if (!hasSessionActivity(props.session)) return null;
  return <ActivityDialogView {...props} />;
}

function ActivityDialogView({
  session,
  tasksSupported,
  timestampFormat,
  editIdentity,
  onOpenPreferences,
  onOpenMemory,
  onClose,
}: ActivityDialogProps) {
  // Keep the active review mounted if task access changes mid-decision.
  const tasksAtom = tasksSupported
    ? projectEnvironment.pavraTasksAtom(session.threadRef)
    : noTasksAtom;
  const progress = useAtomValue(tasksAtom);
  const onRetryTasks = useAtomRefresh(tasksAtom);
  const canReadWorkOverview = useAtomValue(
    projectEnvironment.pavraWorkOverview.permissionAtom(session.threadRef.environmentId),
  );
  const canUpdateJournal = useAtomValue(
    projectEnvironment.pavraUpdateJournal.permissionAtom(session.threadRef.environmentId),
  );
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(session.threadRef.environmentId),
  );
  const isMainChat = session.threadRef.threadId === session.workspace.mainThreadId;
  const proactiveOutreachAllowed =
    serverConfig !== null
      ? isPavraProactiveOutreachSupported(serverConfig)
      : session.proactiveOutreachSupported === true;
  const proactiveOutreachEnabled =
    isMainChat && proactiveOutreachAllowed && session.journalSupported === true;
  const canCheckHeartbeatNow = proactiveOutreachEnabled && canUpdateJournal;
  const journalAtom = proactiveOutreachEnabled
    ? projectEnvironment.pavraJournalAtom(session.threadRef)
    : noJournalAtom;
  const journalProgress = useAtomValue(journalAtom);
  const journalSnapshot =
    proactiveOutreachEnabled &&
    journalProgress._tag === "Success" &&
    journalProgress.value.threadId === session.threadRef.threadId
      ? journalProgress.value
      : null;
  const updateJournal = useAtomCommand(projectEnvironment.pavraUpdateJournal, {
    reportFailure: false,
  });
  const [heartbeatBusy, setHeartbeatBusy] = useState(false);
  const [heartbeatFeedback, setHeartbeatFeedback] = useState<"checked" | "failed" | null>(null);
  const checkHeartbeatNow = async () => {
    if (!canCheckHeartbeatNow || heartbeatBusy || !journalSnapshot) return;
    setHeartbeatBusy(true);
    setHeartbeatFeedback(null);
    const outcome = await updateJournal({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: journalSnapshot.revision,
        change: { action: "checkHeartbeatNow" },
      },
    });
    setHeartbeatBusy(false);
    setHeartbeatFeedback(outcome._tag === "Success" ? "checked" : "failed");
  };
  const routinesEnabled =
    session.routinesSupported === true && typeof session.openWork === "function";
  const routinesAtom = routinesEnabled
    ? projectEnvironment.pavraRoutinesAtom(session.threadRef)
    : noRoutinesAtom;
  const routinesProgress = useAtomValue(routinesAtom);
  const onRetryRoutines = useAtomRefresh(routinesAtom);
  const routinesSnapshot =
    routinesEnabled &&
    routinesProgress._tag === "Success" &&
    routinesProgress.value.threadId === session.threadRef.threadId
      ? routinesProgress.value
      : null;
  const routinesError = routinesEnabled && routinesProgress._tag === "Failure";
  const routines = routinesSnapshot ? sortRoutines(routinesSnapshot.items) : noRoutines;
  const failures = routineFailures(routinesSnapshot, session.threadRef.threadId);
  const routineProposals = routinesSnapshot
    ? sortRoutineProposals(routinesSnapshot.proposals)
    : noRoutineProposals;
  const tasks = tasksSupported && progress._tag === "Success" ? progress.value : noTasks;
  const tasksError = progress._tag === "Failure";
  const m = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
  const localStatus = chatActivityLabel(useThreadShell(session.threadRef), m);
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const wcopy = pavraWorkCopy(m);
  const idPrefix = useId();
  const [tab, setTab] = useState<ActivityTab>("activity");
  const [prevMuseSupported, setPrevMuseSupported] = useState(session.museSupported === true);
  if (prevMuseSupported !== (session.museSupported === true)) {
    setPrevMuseSupported(session.museSupported === true);
    if (!session.museSupported && (tab === "approvals" || tab === "identity")) {
      setTab("activity");
    }
  }
  const [page, setPage] = useState<ActivityPage | null>(null);
  // Keep the reviewed suggestion stable across appends and remote decisions.
  const proposals = pendingReviewsForChat(session);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(
    () => proposals[0]?.id ?? null,
  );
  const [submittingProposal, setSubmittingProposal] = useState(false);
  const [failedProposalId, setFailedProposalId] = useState<string | null>(null);
  const proposalInFlightRef = useRef(false);
  const activityTabRef = useRef<HTMLButtonElement>(null);
  const approvalsTabRef = useRef<HTMLButtonElement>(null);
  const upcomingTabRef = useRef<HTMLButtonElement>(null);
  const identityTabRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const machinesRef = useRef<HTMLButtonElement>(null);
  const profileRef = useRef<HTMLButtonElement>(null);
  const previousPage = useRef<ActivityPage | null>(null);

  const hasTracking = session.workspace.tracking?.threadId === session.threadRef.threadId;
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  const hasEnhancedStatus = hasTracking || hasResults;
  const canViewMachines =
    hasEnhancedStatus && tasksSupported && session.tasksSupported === true && canReadWorkOverview;
  const visibleTabs: readonly ActivityTab[] = session.museSupported
    ? ["activity", "approvals", "upcoming", "identity"]
    : ["activity", "upcoming"];
  const effectiveTab: ActivityTab = visibleTabs.includes(tab) ? tab : "activity";
  const detail = hasEnhancedStatus && (page !== "machines" || canViewMachines) ? page : null;
  const activeTab = detail ?? effectiveTab;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move DOM focus when the status view replaces the focused button, including on permission loss.
  useLayoutEffect(() => {
    const previous = previousPage.current;
    if (detail) backRef.current?.focus();
    else if (previous) {
      const button = previous === "machines" ? machinesRef.current : profileRef.current;
      (button ?? (effectiveTab === "activity" ? activityTabRef : upcomingTabRef).current)?.focus();
    }
    previousPage.current = detail;
  }, [detail, effectiveTab]);

  const { archived, attention, running, timeline, upcoming } = activityForChat(session, tasks);
  const watches = hasTracking ? upcomingWatches(session) : [];
  const watchAlerts = watches.filter(({ watch }) => !watch.paused && Boolean(watch.alertAt));
  const sideChat =
    session.workspace.chats.find((chat) => chat.threadId === session.threadRef.threadId) ?? null;
  const displayName = session.workspace.displayName.trim() || PAVRA.name;
  const activeProposalIndex = proposals.findIndex((proposal) => proposal.id === selectedProposalId);
  const activeProposal = proposals[activeProposalIndex];
  const activityCount =
    proposals.length +
    routineProposals.length +
    failures.length +
    attention.length +
    running.length +
    watchAlerts.length +
    Number(!!localStatus);
  const waitingTasks = attention.filter((task) => task.status === "waiting");
  const approvalsCount = proposals.length + routineProposals.length + waitingTasks.length;
  const upcomingCount =
    upcoming.length + watches.length + routines.length + routineProposals.length;
  const emptyActivity =
    !localStatus &&
    proposals.length === 0 &&
    routineProposals.length === 0 &&
    failures.length === 0 &&
    watchAlerts.length === 0 &&
    attention.length === 0 &&
    running.length === 0 &&
    timeline.length === 0 &&
    !tasksError;

  const activityTabId = `${idPrefix}-tab-activity`;
  const approvalsTabId = `${idPrefix}-tab-approvals`;
  const upcomingTabId = `${idPrefix}-tab-upcoming`;
  const identityTabId = `${idPrefix}-tab-identity`;
  const activityPanelId = `${idPrefix}-panel-activity`;
  const approvalsPanelId = `${idPrefix}-panel-approvals`;
  const upcomingPanelId = `${idPrefix}-panel-upcoming`;
  const identityPanelId = `${idPrefix}-panel-identity`;

  const tabRefFor = (value: ActivityTab) =>
    value === "activity"
      ? activityTabRef
      : value === "approvals"
        ? approvalsTabRef
        : value === "upcoming"
          ? upcomingTabRef
          : identityTabRef;

  const switchTabByKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = visibleTabs.indexOf(effectiveTab);
    let next: ActivityTab | null = null;
    if (event.key === "ArrowRight") {
      next = visibleTabs[(index + 1) % visibleTabs.length] ?? null;
    } else if (event.key === "ArrowLeft") {
      next = visibleTabs[(index - 1 + visibleTabs.length) % visibleTabs.length] ?? null;
    } else if (event.key === "Home") {
      next = visibleTabs[0] ?? null;
    } else if (event.key === "End") {
      next = visibleTabs[visibleTabs.length - 1] ?? null;
    }
    if (!next) return;
    event.preventDefault();
    setTab(next);
    tabRefFor(next).current?.focus();
  };

  const openIdentityEditor = () => {
    onClose();
    editIdentity();
  };

  const openTask = (taskId: string, title: string) => {
    onClose();
    session.openSource({ kind: "task", taskId }, title);
  };

  const openGoal = (goal: AssistantGoal) => {
    onClose();
    if (session.openGoal) session.openGoal(goal.id);
    else session.edit({ type: "goal", goal });
  };

  const openWork = (draft?: WorkDraft) => {
    if (!session.openWork) return;
    onClose();
    session.openWork(draft);
  };

  const stepProposal = (delta: -1 | 1) => {
    if (proposals.length < 2 || submittingProposal) return;
    const nextIndex = (activeProposalIndex + delta + proposals.length) % proposals.length;
    const next = proposals[nextIndex];
    if (next) setSelectedProposalId(next.id);
  };

  const identityLabel = sideChat ? acopy.manageChat : acopy.identity;
  const decideProposal = async (proposalId: string, decision: "accept" | "dismiss") => {
    if (proposalInFlightRef.current || submittingProposal) return;
    proposalInFlightRef.current = true;
    setSubmittingProposal(true);
    setFailedProposalId(null);
    const ok = await session.save({ action: "decidePlan", proposalId, decision });
    proposalInFlightRef.current = false;
    setSubmittingProposal(false);
    if (!ok) setFailedProposalId(proposalId);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="h-[min(42rem,88dvh)]">
        <DialogHeader className="@container">
          {detail ? (
            <div className="flex min-w-0 items-center gap-2 pe-6">
              <Button
                ref={backRef}
                size="icon"
                variant="ghost-muted"
                aria-label={tcopy.back}
                onClick={() => setPage(null)}
              >
                <ChevronLeftIcon aria-hidden />
              </Button>
              <div className="min-w-0">
                <DialogTitle>{detail === "machines" ? tcopy.machines : tcopy.profile}</DialogTitle>
                <DialogDescription>
                  <span className="block truncate">
                    {displayName}
                    {sideChat ? " · " + sideChat.title : ""}
                  </span>
                </DialogDescription>
              </div>
            </div>
          ) : (
            <>
              <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 pe-6">
                <AssistantAvatar className="row-span-2 size-10" />
                <DialogTitle className="min-w-0">
                  <span className="flex min-w-0 items-baseline gap-x-1.5">
                    <span className={cn("truncate", sideChat && "max-w-[55%] shrink-0")}>
                      {displayName}
                    </span>
                    {sideChat && (
                      <span
                        dir={textDirection(sideChat.title)}
                        className="min-w-0 truncate text-sm font-normal text-muted-foreground"
                      >
                        <span aria-hidden>· </span>
                        {sideChat.title}
                      </span>
                    )}
                  </span>
                </DialogTitle>
                {!hasEnhancedStatus && (
                  <SharedTooltipTrigger
                    label={identityLabel}
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        className="row-span-2"
                        aria-label={identityLabel}
                        onClick={openIdentityEditor}
                      />
                    }
                  >
                    <PencilIcon aria-hidden />
                  </SharedTooltipTrigger>
                )}
                <DialogDescription className="col-start-2">
                  <span className="@min-[19rem]:hidden">{tcopy.chatOnly}</span>
                  <span className="hidden text-pretty @min-[19rem]:inline">{acopy.scope}</span>
                </DialogDescription>
              </div>

              <div
                role="tablist"
                aria-label={acopy.status}
                className="flex rounded-full bg-muted p-1"
              >
                <button
                  ref={activityTabRef}
                  id={activityTabId}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "activity"}
                  aria-controls={activityPanelId}
                  tabIndex={activeTab === "activity" ? 0 : -1}
                  onClick={() => setTab("activity")}
                  onKeyDown={switchTabByKey}
                  className={cn(
                    "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    activeTab === "activity"
                      ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                      : "text-muted-foreground",
                  )}
                >
                  <span className="truncate">{acopy.activity}</span>
                  {activityCount > 0 && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {activityCount}
                    </span>
                  )}
                </button>
                {session.museSupported && (
                  <button
                    ref={approvalsTabRef}
                    id={approvalsTabId}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "approvals"}
                    aria-controls={approvalsPanelId}
                    tabIndex={activeTab === "approvals" ? 0 : -1}
                    onClick={() => setTab("approvals")}
                    onKeyDown={switchTabByKey}
                    className={cn(
                      "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeTab === "approvals"
                        ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                        : "text-muted-foreground",
                    )}
                  >
                    <span className="truncate">{pcopy.statusApprovalsTab}</span>
                    {approvalsCount > 0 && (
                      <span className="text-xs tabular-nums text-warning-foreground">
                        {approvalsCount}
                      </span>
                    )}
                  </button>
                )}
                <button
                  ref={upcomingTabRef}
                  id={upcomingTabId}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "upcoming"}
                  aria-controls={upcomingPanelId}
                  tabIndex={activeTab === "upcoming" ? 0 : -1}
                  onClick={() => setTab("upcoming")}
                  onKeyDown={switchTabByKey}
                  className={cn(
                    "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    activeTab === "upcoming"
                      ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                      : "text-muted-foreground",
                  )}
                >
                  <span className="truncate">{acopy.upcoming}</span>
                  {upcomingCount > 0 && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {upcomingCount}
                    </span>
                  )}
                </button>
                {session.museSupported && (
                  <button
                    ref={identityTabRef}
                    id={identityTabId}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "identity"}
                    aria-controls={identityPanelId}
                    tabIndex={activeTab === "identity" ? 0 : -1}
                    onClick={() => setTab("identity")}
                    onKeyDown={switchTabByKey}
                    className={cn(
                      "flex min-h-11 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-sm font-medium @min-[19rem]:flex-1 @min-[19rem]:px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeTab === "identity"
                        ? "bg-background text-foreground shadow-xs dark:bg-white/12"
                        : "text-muted-foreground",
                    )}
                  >
                    <span className="truncate">{pcopy.statusIdentityTab}</span>
                  </button>
                )}
              </div>
              {hasEnhancedStatus && (
                <div className="flex flex-wrap items-center gap-1">
                  {canViewMachines && (
                    <button
                      ref={machinesRef}
                      type="button"
                      aria-label={tcopy.machines}
                      className="flex min-h-10 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-lg text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => setPage("machines")}
                    >
                      <ServerIcon aria-hidden className="size-3.5 shrink-0" />
                      <span className="@min-[19rem]:hidden">{tcopy.machinesShort}</span>
                      <span className="hidden @min-[19rem]:inline">{tcopy.machines}</span>
                      <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                    </button>
                  )}
                  <button
                    ref={profileRef}
                    type="button"
                    aria-label={tcopy.profile}
                    className="flex min-h-10 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1 rounded-lg text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => setPage("profile")}
                  >
                    <UserRoundCogIcon aria-hidden className="size-3.5 shrink-0" />
                    <span className="@min-[19rem]:hidden">{tcopy.profileShort}</span>
                    <span className="hidden @min-[19rem]:inline">{tcopy.profile}</span>
                    <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                  </button>
                </div>
              )}
            </>
          )}
        </DialogHeader>

        <DialogPanel key={activeTab}>
          {activeTab === "activity" ? (
            <div
              id={activityPanelId}
              role="tabpanel"
              aria-labelledby={activityTabId}
              className="flex min-w-0 flex-col gap-5"
            >
              {proactiveOutreachEnabled && journalSnapshot?.proactiveBudget && (
                <section
                  aria-label={pcopy.proactiveOutreachTitle}
                  className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-border/80 bg-muted/20 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <ActivityIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      <h3 className="text-xs font-medium text-foreground">
                        {pcopy.proactiveOutreachTitle}
                      </h3>
                    </div>
                    <Badge
                      size="sm"
                      variant={
                        journalSnapshot.proactiveBudget.heartbeatStatus === "actionable"
                          ? "warning"
                          : journalSnapshot.proactiveBudget.heartbeatStatus === "error"
                            ? "error"
                            : "secondary"
                      }
                    >
                      {heartbeatStatusLabel(journalSnapshot.proactiveBudget.heartbeatStatus, pcopy)}
                    </Badge>
                  </div>

                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {pcopy.proactiveOutreachHint}
                  </p>

                  <dl className="m-0 grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
                    <div className="flex items-baseline justify-between gap-2 rounded-lg bg-background/60 px-2.5 py-1.5">
                      <dt className="text-muted-foreground">{pcopy.proactiveDailyBudget}</dt>
                      <dd className="m-0 font-medium tabular-nums text-foreground">
                        {journalSnapshot.proactiveBudget.dailyEditionsMax === 0
                          ? pcopy.proactiveDisabledLabel
                          : `${journalSnapshot.proactiveBudget.dailyEditionsUsed} / ${journalSnapshot.proactiveBudget.dailyEditionsMax}`}
                      </dd>
                    </div>
                    {journalSnapshot.proactiveBudget.quietHoursLabel && (
                      <div className="flex items-baseline justify-between gap-2 rounded-lg bg-background/60 px-2.5 py-1.5">
                        <dt className="text-muted-foreground">{pcopy.proactiveQuietHours}</dt>
                        <dd className="m-0 font-medium tabular-nums text-foreground">
                          {journalSnapshot.proactiveBudget.quietHoursLabel}
                        </dd>
                      </div>
                    )}
                    {journalSnapshot.proactiveBudget.heartbeatLastRunAt && (
                      <div className="flex items-baseline justify-between gap-2 rounded-lg bg-background/60 px-2.5 py-1.5">
                        <dt className="text-muted-foreground">{pcopy.heartbeatLastCheck}</dt>
                        <dd className="m-0 text-foreground">
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={journalSnapshot.proactiveBudget.heartbeatLastRunAt}
                            timestampFormat={timestampFormat}
                          />
                        </dd>
                      </div>
                    )}
                    {journalSnapshot.proactiveBudget.heartbeatNextRunAt && (
                      <div className="flex items-baseline justify-between gap-2 rounded-lg bg-background/60 px-2.5 py-1.5">
                        <dt className="text-muted-foreground">{pcopy.heartbeatNextCheck}</dt>
                        <dd className="m-0 text-foreground">
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={journalSnapshot.proactiveBudget.heartbeatNextRunAt}
                            timestampFormat={timestampFormat}
                          />
                        </dd>
                      </div>
                    )}
                  </dl>

                  {journalSnapshot.proactiveBudget.heartbeatLastSummary && (
                    <p dir="auto" className="text-xs leading-relaxed text-foreground wrap-anywhere">
                      {journalSnapshot.proactiveBudget.heartbeatLastSummary}
                    </p>
                  )}

                  {journalSnapshot.proactiveBudget.recentOutreachChanges &&
                    journalSnapshot.proactiveBudget.recentOutreachChanges.length > 0 && (
                      <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                        <span className="text-2xs font-medium text-muted-foreground">
                          {pcopy.proactiveRecentActivity}
                        </span>
                        <ul className="m-0 flex list-none flex-col gap-1 p-0">
                          {journalSnapshot.proactiveBudget.recentOutreachChanges
                            .slice(0, 3)
                            .map((entry, idx, arr) => {
                              const baseKey = `${entry.at}:${entry.summary}`;
                              let occurrence = 0;
                              for (let i = 0; i < idx; i += 1) {
                                if (`${arr[i]?.at}:${arr[i]?.summary}` === baseKey) occurrence += 1;
                              }
                              return (
                                <li
                                  key={occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`}
                                  className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground"
                                >
                                  <span
                                    dir="auto"
                                    className="min-w-0 flex-1 truncate text-foreground"
                                  >
                                    {entry.summary}
                                  </span>
                                  <TimelineRowTimestamp
                                    alwaysVisible
                                    className="me-0 shrink-0 text-2xs"
                                    createdAt={entry.at}
                                    timestampFormat={timestampFormat}
                                  />
                                </li>
                              );
                            })}
                        </ul>
                      </div>
                    )}

                  {canCheckHeartbeatNow && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={heartbeatBusy}
                        onClick={() => void checkHeartbeatNow()}
                      >
                        <RefreshCwIcon
                          aria-hidden
                          className={cn(heartbeatBusy && "animate-spin")}
                        />
                        {heartbeatBusy ? pcopy.heartbeatChecking : pcopy.heartbeatCheckNow}
                      </Button>
                      {heartbeatFeedback === "checked" && (
                        <span role="status" className="text-xs text-muted-foreground">
                          {pcopy.heartbeatChecked}
                        </span>
                      )}
                      {heartbeatFeedback === "failed" && (
                        <span role="alert" className="text-xs text-destructive-foreground">
                          {pcopy.heartbeatCheckFailed}
                        </span>
                      )}
                    </div>
                  )}
                </section>
              )}

              {localStatus && (
                <Button
                  variant="outline"
                  size="sm-touch"
                  className="justify-between"
                  onClick={() => session.openChat(session.threadRef.threadId)}
                >
                  <span className="min-w-0 truncate">
                    {copy.chat} · {localStatus}
                  </span>
                  <ChevronRightIcon aria-hidden />
                </Button>
              )}
              {tasksError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
                >
                  <span className="min-w-0 flex-1">{taskCopy.progressError}</span>
                  <Button size="xs" variant="outline" onClick={onRetryTasks}>
                    {taskCopy.retry}
                  </Button>
                </div>
              )}

              {!activeProposal && proposals.length > 0 && (
                <section aria-label={tcopy.pending} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground" aria-live="polite">
                    {tcopy.pending} · {proposals.length}
                  </h3>
                  {proposals.map((proposal) => (
                    <button
                      key={proposal.id}
                      type="button"
                      aria-label={
                        acopy.review +
                        " · " +
                        acopy.actions[proposal.action] +
                        " · " +
                        proposal.title
                      }
                      disabled={submittingProposal}
                      onClick={() => setSelectedProposalId(proposal.id)}
                      className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-2xl border border-border p-3 text-start hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs text-muted-foreground">
                          {acopy.actions[proposal.action]}
                        </span>
                        <span className="block truncate text-sm font-medium" dir="auto">
                          {proposal.title}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ))}
                </section>
              )}
              {activeProposal && (
                <section aria-label={tcopy.pending} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-muted-foreground">{tcopy.pending}</h3>
                    {proposals.length > 1 && (
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({
                            context: "button, previous suggestion",
                          })`Previous suggestion`}
                          onClick={() => stepProposal(-1)}
                        >
                          <ChevronLeftIcon aria-hidden />
                        </Button>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {activeProposalIndex + 1} / {proposals.length}
                        </span>
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({ context: "button, next suggestion" })`Next suggestion`}
                          onClick={() => stepProposal(1)}
                        >
                          <ChevronRightIcon aria-hidden />
                        </Button>
                      </div>
                    )}
                  </div>
                  <ProposalReviewCard
                    key={activeProposal.id}
                    session={session}
                    proposal={activeProposal}
                    tasksSupported={tasksSupported}
                    archived={archived}
                    submitting={submittingProposal}
                    failed={failedProposalId === activeProposal.id}
                    timestampFormat={timestampFormat}
                    onDecide={(decision) => void decideProposal(activeProposal.id, decision)}
                    onManageChat={sideChat ? openIdentityEditor : null}
                  />
                </section>
              )}

              {routinesSnapshot &&
                failures.map((issue) => (
                  <AssistantWorkNotice
                    key={issue.routine.id + issue.at}
                    session={session}
                    revision={routinesSnapshot.revision}
                    issue={issue}
                  />
                ))}
              {routinesEnabled && routineProposals.length > 0 && routineProposals[0] && (
                <section aria-label={wcopy.proposals} className="flex min-w-0 flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <h3 className="text-xs font-medium text-warning-foreground">
                        {wcopy.proposals}
                      </h3>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {routineProposals.length}
                      </span>
                    </div>
                    {routineProposals.length > 1 && (
                      <Button size="xs" variant="ghost-muted" onClick={() => openWork()}>
                        {wcopy.viewWork}
                      </Button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => openWork({ text: "", proposalId: routineProposals[0]!.id })}
                    className="flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-2 rounded-2xl border border-warning/30 bg-warning/6 p-3 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <CalendarClockIcon
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="font-medium text-warning-foreground">{wcopy.waiting}</span>
                        <span dir="auto" className="truncate">
                          {routineProposals[0].machineName}
                        </span>
                        <span>{wcopy[routineProposals[0].schedule.repeat]}</span>
                      </span>
                      <span
                        dir="auto"
                        className="mt-0.5 line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                      >
                        {routineProposals[0].text}
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="mt-1 size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </section>
              )}

              {watchAlerts.length > 0 && (
                <section aria-label={tcopy.alerts} className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-warning-foreground">{tcopy.alerts}</h3>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {watchAlerts.length}
                    </span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {watchAlerts.map(({ goal, watch }) => {
                      const latest = goalTrackingFor(session, goal.id).latest;
                      return (
                        <li
                          key={goal.id}
                          className="rounded-xl border border-warning/30 bg-warning/6 p-1.5"
                        >
                          <button
                            type="button"
                            onClick={() => openGoal(goal)}
                            className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <ActivityIcon
                              aria-hidden
                              className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                            />
                            <span className="min-w-0 flex-1">
                              <span
                                dir="auto"
                                className="block text-sm/5 font-medium text-foreground wrap-anywhere"
                              >
                                {goal.title}
                              </span>
                              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                <span className="text-warning-foreground">{tcopy.watchDue}</span>
                                {latest && <GoalProgressBadge progress={latest.progress} />}
                                {watch.alertAt && (
                                  <TimelineRowTimestamp
                                    alwaysVisible
                                    className="me-0"
                                    createdAt={watch.alertAt}
                                    timestampFormat={timestampFormat}
                                  />
                                )}
                              </span>
                            </span>
                            <ChevronRightIcon
                              aria-hidden
                              className="mt-1 size-4 shrink-0 text-muted-foreground"
                            />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {attention.length > 0 && (
                <section aria-label={tcopy.machineIssues} className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {tcopy.machineIssues}
                    </h3>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {attention.length}
                    </span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {attention.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        session={session}
                        task={task}
                        timestampFormat={timestampFormat}
                        onOpen={() => openTask(task.id, task.title)}
                      />
                    ))}
                  </ul>
                </section>
              )}

              {running.length > 0 && (
                <section aria-label={acopy.running} className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-muted-foreground">{acopy.running}</h3>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {running.length}
                    </span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {running.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        session={session}
                        task={task}
                        timestampFormat={timestampFormat}
                        onOpen={() => openTask(task.id, task.title)}
                      />
                    ))}
                  </ul>
                </section>
              )}

              {timeline.length > 0 && (
                <section aria-label={acopy.recent} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground">{acopy.recent}</h3>
                  <div className="flex min-w-0 flex-col gap-3">
                    {groupEntriesByDate(timeline, (entry) => entry.at, {
                      locale,
                      labels: {
                        today: gt`Today`,
                        yesterday: gt`Yesterday`,
                        undated: gt`Earlier`,
                      },
                    }).map((group) => (
                      <div key={group.key} className="flex min-w-0 flex-col gap-1.5">
                        <p className="m-0 text-xs font-medium text-muted-foreground/80">
                          {group.label}
                        </p>
                        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                          {group.items.map((entry) =>
                            entry.kind === "task" ? (
                              <ActivityTaskRow
                                key={`task:${entry.task.id}`}
                                session={session}
                                task={entry.task}
                                timestampFormat={timestampFormat}
                                onOpen={() => openTask(entry.task.id, entry.task.title)}
                              />
                            ) : (
                              <TimelineGoalRow
                                key={`goal:${entry.event.revision}:${entry.event.goalId}:${entry.event.action}:${entry.at}`}
                                goal={entry.goal}
                                event={entry.event}
                                timestampFormat={timestampFormat}
                                onOpen={() => openGoal(entry.goal)}
                              />
                            ),
                          )}
                        </ul>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {emptyActivity && (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {acopy.emptyActivity}
                </p>
              )}
            </div>
          ) : activeTab === "approvals" ? (
            <div
              id={approvalsPanelId}
              role="tabpanel"
              aria-labelledby={approvalsTabId}
              className="flex min-w-0 flex-col gap-5"
            >
              {!activeProposal && proposals.length > 0 && (
                <section aria-label={tcopy.pending} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground" aria-live="polite">
                    {tcopy.pending} · {proposals.length}
                  </h3>
                  {proposals.map((proposal) => (
                    <button
                      key={proposal.id}
                      type="button"
                      aria-label={
                        acopy.review +
                        " · " +
                        acopy.actions[proposal.action] +
                        " · " +
                        proposal.title
                      }
                      disabled={submittingProposal}
                      onClick={() => setSelectedProposalId(proposal.id)}
                      className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-2xl border border-border p-3 text-start hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs text-muted-foreground">
                          {acopy.actions[proposal.action]}
                        </span>
                        <span className="block truncate text-sm font-medium" dir="auto">
                          {proposal.title}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ))}
                </section>
              )}
              {activeProposal && (
                <section aria-label={tcopy.pending} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-muted-foreground">{tcopy.pending}</h3>
                    {proposals.length > 1 && (
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({
                            context: "button, previous suggestion",
                          })`Previous suggestion`}
                          onClick={() => stepProposal(-1)}
                        >
                          <ChevronLeftIcon aria-hidden />
                        </Button>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {activeProposalIndex + 1} / {proposals.length}
                        </span>
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={submittingProposal}
                          aria-label={gt({ context: "button, next suggestion" })`Next suggestion`}
                          onClick={() => stepProposal(1)}
                        >
                          <ChevronRightIcon aria-hidden />
                        </Button>
                      </div>
                    )}
                  </div>
                  <ProposalReviewCard
                    key={activeProposal.id}
                    session={session}
                    proposal={activeProposal}
                    tasksSupported={tasksSupported}
                    archived={archived}
                    submitting={submittingProposal}
                    failed={failedProposalId === activeProposal.id}
                    timestampFormat={timestampFormat}
                    onDecide={(decision) => void decideProposal(activeProposal.id, decision)}
                    onManageChat={sideChat ? openIdentityEditor : null}
                  />
                </section>
              )}
              {routinesEnabled && routineProposals.length > 0 && (
                <section aria-label={wcopy.proposals} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-warning-foreground">{wcopy.proposals}</h3>
                  {routineProposals.map((proposal) => (
                    <button
                      key={proposal.id}
                      type="button"
                      onClick={() => openWork({ text: "", proposalId: proposal.id })}
                      className="flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-2 rounded-2xl border border-warning/30 bg-warning/6 p-3 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <CalendarClockIcon
                        aria-hidden
                        className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                          <span className="font-medium text-warning-foreground">
                            {wcopy.waiting}
                          </span>
                          <span dir="auto" className="truncate">
                            {proposal.machineName}
                          </span>
                        </span>
                        <span
                          dir="auto"
                          className="mt-0.5 line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                        >
                          {proposal.text}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="mt-1 size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  ))}
                </section>
              )}
              {waitingTasks.length > 0 && (
                <section aria-label={tcopy.machineIssues} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground">
                    {tcopy.machineIssues}
                  </h3>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {waitingTasks.map((task) => (
                      <ActivityTaskRow
                        key={task.id}
                        session={session}
                        task={task}
                        timestampFormat={timestampFormat}
                        onOpen={() => openTask(task.id, task.title)}
                      />
                    ))}
                  </ul>
                </section>
              )}
              {approvalsCount === 0 && (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {acopy.emptyActivity}
                </p>
              )}
            </div>
          ) : activeTab === "upcoming" ? (
            <div
              id={upcomingPanelId}
              role="tabpanel"
              aria-labelledby={upcomingTabId}
              className="flex min-w-0 flex-col gap-4"
            >
              {!routinesEnabled && upcoming.length === 0 && watches.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {acopy.emptyUpcoming}
                </p>
              ) : (
                <>
                  {upcoming.length > 0 && (
                    <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                      {upcoming.map((goal) => (
                        <UpcomingGoalRow
                          key={goal.id}
                          session={session}
                          goal={goal}
                          onOpenGoal={() => openGoal(goal)}
                          onCloseDialog={onClose}
                        />
                      ))}
                    </ul>
                  )}
                  {watches.length > 0 && (
                    <section
                      aria-label={tcopy.checks}
                      className={cn(
                        "flex min-w-0 flex-col gap-1",
                        upcoming.length > 0 && "border-t border-border pt-4",
                      )}
                    >
                      <h3 className="text-xs font-medium text-muted-foreground">{tcopy.checks}</h3>
                      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                        {watches.map(({ goal, watch }) => (
                          <UpcomingWatchRow
                            key={goal.id}
                            session={session}
                            goal={goal}
                            watch={watch}
                            onOpenGoal={() => openGoal(goal)}
                          />
                        ))}
                      </ul>
                    </section>
                  )}
                  {routinesEnabled && (
                    <section
                      aria-label={wcopy.routines}
                      className={cn(
                        "flex min-w-0 flex-col gap-2.5",
                        (upcoming.length > 0 || watches.length > 0) &&
                          "border-t border-border pt-4",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <h3 className="text-xs font-medium text-muted-foreground">
                            {wcopy.routines}
                          </h3>
                          {routines.length > 0 && (
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {routines.length}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={archived}
                            onClick={() => openWork({ text: "" })}
                          >
                            <PlusIcon aria-hidden />
                            {wcopy.newWork}
                          </Button>
                          <Button size="xs" variant="ghost-muted" onClick={() => openWork()}>
                            <HistoryIcon aria-hidden />
                            {routines.length > 0 ? wcopy.history : wcopy.viewWork}
                          </Button>
                        </div>
                      </div>

                      {routinesError && (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
                        >
                          <span className="min-w-0 flex-1">{wcopy.error}</span>
                          <Button size="xs" variant="outline" onClick={onRetryRoutines}>
                            {wcopy.retry}
                          </Button>
                        </div>
                      )}

                      {routineProposals.length > 0 && (
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <div className="flex items-center gap-1.5">
                            <h4 className="text-xs font-medium text-warning-foreground">
                              {wcopy.proposals}
                            </h4>
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {routineProposals.length}
                            </span>
                          </div>
                          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                            {routineProposals.map((proposal) => {
                              const formatted = formatRoutineSchedule(
                                proposal.schedule,
                                proposal.schedule.startAt,
                                wcopy,
                                locale,
                              );
                              return (
                                <li
                                  key={proposal.id}
                                  className="rounded-xl border border-warning/30 bg-warning/6 p-1"
                                >
                                  <button
                                    type="button"
                                    onClick={() => openWork({ text: "", proposalId: proposal.id })}
                                    className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  >
                                    <CalendarClockIcon
                                      aria-hidden
                                      className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                                    />
                                    <span className="min-w-0 flex-1">
                                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                        <span className="min-w-0 text-xs font-medium text-warning-foreground wrap-anywhere">
                                          {wcopy.waiting}
                                        </span>
                                        <span
                                          dir="auto"
                                          className="truncate text-xs text-muted-foreground"
                                        >
                                          {proposal.machineName}
                                        </span>
                                      </span>
                                      <span
                                        dir="auto"
                                        className="mt-0.5 line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                                      >
                                        {proposal.text}
                                      </span>
                                      <span className="mt-0.5 block text-xs text-muted-foreground wrap-anywhere">
                                        {formatted.repeatLabel} · {formatted.formattedTime} ·{" "}
                                        {formatted.timeZone}
                                      </span>
                                    </span>
                                    <ChevronRightIcon
                                      aria-hidden
                                      className="mt-1 size-4 shrink-0 text-muted-foreground"
                                    />
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {routines.length > 0 ? (
                        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                          {routines.map((routine) => {
                            const formatted = formatRoutineSchedule(
                              routine.schedule,
                              routine.nextAt,
                              wcopy,
                              locale,
                            );
                            const latestRun = keyedRoutineRuns(routine.runs)[0]?.run ?? null;
                            return (
                              <li key={routine.id} className="py-2 first:pt-0 last:pb-0">
                                <button
                                  type="button"
                                  onClick={() => openWork({ text: "", routineId: routine.id })}
                                  className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                >
                                  <RepeatIcon
                                    aria-hidden
                                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span
                                      dir="auto"
                                      className="line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                                    >
                                      {routine.text}
                                    </span>
                                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                      <span dir="auto" className="truncate">
                                        {routine.machineName}
                                      </span>
                                      {routine.paused ? (
                                        <Badge size="sm" variant="secondary">
                                          {wcopy.paused}
                                        </Badge>
                                      ) : (
                                        <span className="wrap-anywhere">
                                          {formatted.repeatLabel} · {formatted.formattedTime} ·{" "}
                                          {formatted.timeZone}
                                        </span>
                                      )}
                                    </span>
                                    {latestRun && (
                                      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                        <RoutineRunOutcomeBadge outcome={latestRun.outcome} />
                                        <TimelineRowTimestamp
                                          alwaysVisible
                                          className="me-0"
                                          createdAt={latestRun.at}
                                          timestampFormat={timestampFormat}
                                        />
                                      </span>
                                    )}
                                  </span>
                                  <ChevronRightIcon
                                    aria-hidden
                                    className="mt-1 size-4 shrink-0 text-muted-foreground"
                                  />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        routineProposals.length === 0 &&
                        !routinesError && (
                          <p className="py-3 text-center text-xs text-muted-foreground">
                            {wcopy.empty}
                          </p>
                        )
                      )}
                    </section>
                  )}
                </>
              )}
            </div>
          ) : activeTab === "machines" && canViewMachines ? (
            <div>
              <AssistantMachinesView
                session={session}
                tasks={tasks}
                tasksError={tasksError}
                onRetryTasks={onRetryTasks}
                timestampFormat={timestampFormat}
                onOpenTask={openTask}
              />
            </div>
          ) : (
            <div
              id={activeTab === "identity" ? identityPanelId : undefined}
              role={activeTab === "identity" ? "tabpanel" : undefined}
              aria-labelledby={activeTab === "identity" ? identityTabId : undefined}
            >
              <AssistantIdentityView
                session={session}
                timestampFormat={timestampFormat}
                displayName={displayName}
                sideChatTitle={sideChat?.title ?? null}
                identityLabel={sideChat ? acopy.manageChat : tcopy.editIdentity}
                onEditIdentity={openIdentityEditor}
                {...(onOpenPreferences ? { onOpenPreferences } : {})}
                {...(onOpenMemory ? { onOpenMemory } : {})}
                onCloseDialog={onClose}
              />
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function ProposalReviewCard({
  session,
  proposal,
  tasksSupported,
  archived,
  submitting,
  failed,
  timestampFormat,
  onDecide,
  onManageChat,
}: {
  readonly session: AssistantSession;
  readonly proposal: PavraPlanReview;
  readonly tasksSupported: boolean;
  readonly archived: boolean;
  readonly submitting: boolean;
  readonly failed: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onDecide: (decision: "accept" | "dismiss") => void;
  readonly onManageChat: (() => void) | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const locale = useFormattingLocale();
  const tcopy = pavraTrackingCopy(m);
  const watch = "staleDays" in proposal ? proposal : null;
  const startAt = proposal.schedule ? Date.parse(proposal.schedule.startAt) : Number.NaN;
  const nowMs = useNowAfter(Number.isFinite(startAt) ? startAt : null);

  const result = evaluatePlanProposal(
    proposal,
    session.workspace,
    session.threadRef.threadId,
    archived,
    nowMs,
    tasksSupported,
  );
  const { currentGoal, parentGoal, space, titleChanged, blockReason } = result;
  const parentId = proposal.parentId ?? currentGoal?.parentId;
  const spaceId = proposal.spaceId ?? currentGoal?.spaceId;
  const taskTitle =
    tasksSupported && proposal.taskId ? (proposal.taskTitle ?? copy.unavailable) : undefined;
  const currentDetail = currentGoal?.detail ?? "";
  const clearsDetail = result.detailChange === "cleared";
  const detailChanged =
    proposal.action === "update" &&
    (result.detailChange === "updated" || result.detailChange === "added");
  const schedule = proposal.schedule
    ? formatProposalSchedule(proposal.schedule, copy[proposal.schedule.repeat], locale)
    : null;
  const previousWatch = result.currentWatch;
  const previousSchedule = previousWatch
    ? formatProposalSchedule(
        { ...previousWatch.schedule, startAt: previousWatch.nextAt },
        copy[previousWatch.schedule.repeat],
        locale,
      )
    : null;
  const currentReminder = currentGoal ? reminderLabel(currentGoal, copy, locale) : null;
  const showCurrentReminder =
    currentReminder !== null &&
    (proposal.action === "setReminder" ||
      proposal.action === "pause" ||
      proposal.action === "resume" ||
      proposal.action === "cancel" ||
      proposal.action === "snooze" ||
      proposal.action === "acknowledge" ||
      proposal.action === "complete");

  const proposedLabel = gt({ context: "label for proposed goal title or description" })`Proposed`;
  const parentLabel = gt({ context: "label for parent goal" })`Parent goal`;
  const spaceLabel = gt({ context: "label for assistant space" })`Space`;
  const taskLabel = gt({ context: "label for linked machine task" })`Task`;
  const reminderHeading = gt({ context: "label for reminder schedule" })`Reminder`;

  const decide = (decision: "accept" | "dismiss") => {
    if (submitting) return;
    if (
      decision === "accept" &&
      (!result.canAccept || (proposal.schedule && Date.now() >= startAt))
    )
      return;
    onDecide(decision);
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-muted/25 p-3.5">
      {blockReason && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            {blockReason === "archived" ? acopy.locked : acopy.stale}
          </span>
          {blockReason === "archived" && onManageChat && (
            <Button size="xs" variant="outline" onClick={onManageChat}>
              {acopy.manageChat}
            </Button>
          )}
        </div>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-muted-foreground">
          {acopy.actions[proposal.action]}
        </span>
        <TimelineRowTimestamp
          alwaysVisible
          className="me-0 text-xs text-muted-foreground"
          createdAt={proposal.createdAt}
          timestampFormat={timestampFormat}
        />
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        {titleChanged && currentGoal ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-sm">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{acopy.previous}</div>
              <div dir="auto" className="text-muted-foreground line-through wrap-anywhere">
                {currentGoal.title}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{proposedLabel}</div>
              <div dir="auto" className="font-medium text-foreground wrap-anywhere">
                {proposal.title}
              </div>
            </div>
          </div>
        ) : (
          <p dir="auto" className="text-sm font-medium text-foreground wrap-anywhere">
            {proposal.title}
          </p>
        )}

        {clearsDetail ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-xs">
            <div className="min-w-0">
              <div className="text-muted-foreground">{acopy.previous}</div>
              <p
                dir="auto"
                className="mt-0.5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
              >
                {currentDetail}
              </p>
            </div>
            <div className="font-medium text-warning-foreground">{acopy.clearDetail}</div>
          </div>
        ) : detailChanged ? (
          <div className="grid gap-1.5 rounded-xl border border-border/70 bg-background/60 p-2.5 text-xs">
            {currentDetail && (
              <div className="min-w-0">
                <div className="text-muted-foreground">{acopy.previous}</div>
                <p
                  dir="auto"
                  className="mt-0.5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
                >
                  {currentDetail}
                </p>
              </div>
            )}
            <div className="min-w-0">
              <div className="text-muted-foreground">{proposedLabel}</div>
              <p dir="auto" className="mt-0.5 text-foreground whitespace-pre-wrap wrap-anywhere">
                {proposal.detail}
              </p>
            </div>
          </div>
        ) : proposal.detail ? (
          <p
            dir="auto"
            className="text-xs/5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
          >
            {proposal.detail}
          </p>
        ) : currentDetail ? (
          <p
            dir="auto"
            className="line-clamp-4 text-xs/5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
          >
            {currentDetail}
          </p>
        ) : null}
      </div>

      {(parentId || spaceId || taskTitle || proposal.schedule || showCurrentReminder) && (
        <dl className="m-0 grid gap-1.5 text-xs">
          {parentId && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{parentLabel}</dt>
              <dd dir="auto" className="m-0 min-w-0 flex-1 text-foreground wrap-anywhere">
                {parentGoal?.title ?? copy.unavailable}
              </dd>
            </div>
          )}
          {spaceId && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{spaceLabel}</dt>
              <dd className="m-0 flex min-w-0 flex-1 flex-wrap items-center gap-1 text-foreground">
                <FolderIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="wrap-anywhere">{space?.title ?? copy.unavailable}</span>
              </dd>
            </div>
          )}
          {taskTitle && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{taskLabel}</dt>
              <dd className="m-0 flex min-w-0 flex-1 items-center gap-1 text-foreground">
                <MonitorIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {taskTitle}
                </span>
              </dd>
            </div>
          )}
          {previousWatch && previousSchedule && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-muted-foreground">
              <dt>{tcopy.currentSchedule}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-36 wrap-anywhere">
                {previousWatch.paused && `${tcopy.inactive} · `}
                {previousSchedule.repeatLabel} · {previousSchedule.formattedTime} ·{" "}
                {previousSchedule.timeZone}
                <span className="block">
                  {tcopy.staleDays} · {staleDaysLabel(previousWatch.staleDays, tcopy)}
                </span>
              </dd>
            </div>
          )}
          {showCurrentReminder && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{acopy.previous}</dt>
              <dd className="m-0 flex min-w-0 flex-1 basis-36 items-baseline gap-1 text-muted-foreground wrap-anywhere">
                <BellIcon aria-hidden className="size-3 shrink-0" />
                <span>{currentReminder}</span>
              </dd>
            </div>
          )}
          {schedule && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">
                {previousWatch ? tcopy.proposedSchedule : watch ? tcopy.checks : reminderHeading}
              </dt>
              <dd className="m-0 flex min-w-0 flex-1 basis-36 items-baseline gap-1 text-foreground wrap-anywhere">
                <BellIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span>
                  {schedule.repeatLabel} · {schedule.formattedTime} · {schedule.timeZone}
                </span>
              </dd>
            </div>
          )}
        </dl>
      )}

      <div className="flex flex-col gap-1 text-xs leading-relaxed text-muted-foreground">
        {watch ? (
          <>
            <p className="text-foreground">
              {tcopy.staleDays} · {staleDaysLabel(watch.staleDays, tcopy)}
            </p>
            {previousWatch && <p className="text-warning-foreground">{tcopy.replaceWatch}</p>}
            <p>{tcopy.checkHint}</p>
            {proposal.action === "createTracked" && <p>{tcopy.shareGoal}</p>}
          </>
        ) : (
          <p>
            {proposal.action === "linkTask" || proposal.action === "unlinkTask"
              ? acopy.linkHint
              : acopy.sharedHint}
          </p>
        )}
        {(proposal.action === "create" || proposal.action === "createTracked") &&
          proposal.taskId && <p>{acopy.linkHint}</p>}
        {proposal.action === "complete" && (
          <p className="text-warning-foreground">{acopy.completionHint}</p>
        )}
      </div>

      {failed && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {copy.saveError}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="outline" disabled={submitting} onClick={() => decide("dismiss")}>
          {acopy.dismiss}
        </Button>
        {result.canAccept && (
          <Button
            size="sm"
            variant="default"
            disabled={submitting}
            onClick={() => decide("accept")}
          >
            {acopy.accept}
          </Button>
        )}
      </div>
    </div>
  );
}

function ActivityTaskRow({
  session,
  task,
  timestampFormat,
  onOpen,
}: {
  readonly session: AssistantSession;
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  const taskCopy = pavraTaskCopy(m);
  const acopy = pavraActivityCopy(m);
  return (
    <li className="rounded-xl border border-border/70 bg-muted/20 p-2">
      <div className="flex min-w-0 items-start gap-1">
        <button
          type="button"
          onClick={onOpen}
          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="mt-0.5 shrink-0">
            <PavraTaskIcon unreachable={task.unreachable} />
          </span>
          <span className="min-w-0 flex-1">
            <span dir="auto" className="block text-sm/5 font-medium text-foreground wrap-anywhere">
              {task.title}
            </span>
            <PavraTaskMetadata task={task} timestampFormat={timestampFormat} className="mt-1" />
            {task.unreachable && (
              <span className="mt-1 block text-xs text-warning-foreground">
                {taskCopy.unreachable}
              </span>
            )}
            {task.status === "waiting" && (
              <span className="mt-1 block text-xs text-muted-foreground">{acopy.taskHint}</span>
            )}
          </span>
        </button>
        {!task.originChatId && (
          <GoalTaskLinkMenu session={session} taskId={task.id} taskTitle={task.title} />
        )}
      </div>
    </li>
  );
}

function TimelineGoalRow({
  goal,
  event,
  timestampFormat,
  onOpen,
}: {
  readonly goal: AssistantGoal;
  readonly event: PavraGoalEvent;
  readonly timestampFormat: TimestampFormat;
  readonly onOpen: () => void;
}) {
  const acopy = pavraActivityCopy(useMessages());
  const Icon =
    event.action === "complete"
      ? CheckSquare2Icon
      : event.action === "linkTask" || event.action === "unlinkTask"
        ? Link2Icon
        : event.action === "setReminder" ||
            event.action === "pause" ||
            event.action === "resume" ||
            event.action === "cancel" ||
            event.action === "snooze" ||
            event.action === "acknowledge" ||
            event.action === "due"
          ? BellIcon
          : SquareCheckBigIcon;
  return (
    <li className="rounded-xl border border-border/70 bg-muted/20 p-1.5">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span
            dir="auto"
            className={cn(
              "block text-sm/5 font-medium wrap-anywhere",
              goal.completed && "text-muted-foreground line-through",
            )}
          >
            {goal.title}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>{acopy.events[event.action]}</span>
            <span aria-hidden>·</span>
            <TimelineRowTimestamp
              alwaysVisible
              className="me-0"
              createdAt={event.at}
              timestampFormat={timestampFormat}
            />
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function UpcomingGoalRow({
  session,
  goal,
  onOpenGoal,
  onCloseDialog,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly onOpenGoal: () => void;
  readonly onCloseDialog: () => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const actions = goalActions(session, goal);
  const reminder = reminderLabel(goal, copy, locale);
  const space = !goal.parentId
    ? session.workspace.spaces.find((item) => item.id === goal.spaceId)
    : undefined;

  const runAction = async (action: (typeof actions)[number]) => {
    if (inFlightRef.current || pending) return;
    if (action === "editGoal" || action === "newSubgoal" || action === "discuss") {
      onCloseDialog();
      applyGoalAction(session, goal, action, copy);
      return;
    }
    inFlightRef.current = true;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, copy));
    inFlightRef.current = false;
    setPending(false);
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 py-3 first:pt-1 last:pb-1">
      <div className="flex min-w-0 items-start gap-1">
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onOpenGoal}
        >
          <span dir="auto" className="block text-sm/5 font-medium text-foreground wrap-anywhere">
            {goal.title}
          </span>
          {goal.detail && (
            <span dir="auto" className="mt-0.5 line-clamp-2 block text-xs/5 text-muted-foreground">
              {goal.detail}
            </span>
          )}
          {space && (
            <span className="mt-1 inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground">
              <FolderIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{space.title}</span>
            </span>
          )}
          {reminder && (
            <span
              className={cn(
                "mt-1 flex items-baseline gap-1 text-xs/5",
                goal.followUp?.state === "due"
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              <BellIcon aria-hidden className="size-3 shrink-0" />
              <span className="wrap-anywhere">{reminder}</span>
            </span>
          )}
        </button>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                disabled={pending}
                aria-label={copy.goalActions + " · " + goal.title}
              />
            }
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {actions.map((action) => (
              <MenuItem key={action} onClick={() => void runAction(action)}>
                {copy[action]}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      {(actions.includes("acknowledge") ||
        actions.includes("snooze") ||
        actions.includes("resume")) && (
        <div className="flex flex-wrap items-center gap-1.5 ps-1">
          {actions.includes("acknowledge") && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void runAction("acknowledge")}
            >
              {copy.acknowledge}
            </Button>
          )}
          {actions.includes("snooze") && (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={pending}
              onClick={() => void runAction("snooze")}
            >
              {copy.snooze}
            </Button>
          )}
          {actions.includes("resume") && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => void runAction("resume")}
            >
              {copy.resume}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function UpcomingWatchRow({
  session,
  goal,
  watch,
  onOpenGoal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly watch: PavraGoalWatch;
  readonly onOpenGoal: () => void;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const tracking = goalTrackingFor(session, goal.id);
  const space = !goal.parentId
    ? session.workspace.spaces.find((item) => item.id === goal.spaceId)
    : undefined;
  const formatted = formatProposalSchedule(
    { ...watch.schedule, startAt: watch.nextAt },
    copy[watch.schedule.repeat],
    locale,
  );

  const resume = async () => {
    if (inFlightRef.current || pending || !tracking.canChange) return;
    inFlightRef.current = true;
    setPending(true);
    await session.save({ action: "controlGoalWatch", goalId: goal.id, response: "resume" });
    inFlightRef.current = false;
    setPending(false);
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 py-3 first:pt-1 last:pb-1">
      <button
        type="button"
        className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onOpenGoal}
      >
        <ActivityIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span dir="auto" className="text-sm/5 font-medium text-foreground wrap-anywhere">
              {goal.title}
            </span>
            {tracking.latest && <GoalProgressBadge progress={tracking.latest.progress} />}
          </span>
          {space && (
            <span className="mt-1 inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground">
              <FolderIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{space.title}</span>
            </span>
          )}
          <span className="mt-1 block text-xs/5 text-muted-foreground wrap-anywhere">
            {watch.paused
              ? tcopy.inactive
              : `${formatted.repeatLabel} · ${formatted.formattedTime} · ${formatted.timeZone}`}
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />
      </button>

      {tracking.canChange && watch.paused && (
        <div className="ps-7">
          <Button size="xs" variant="outline" disabled={pending} onClick={() => void resume()}>
            {tcopy.resume}
          </Button>
        </div>
      )}
    </li>
  );
}
