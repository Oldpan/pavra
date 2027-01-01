import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { groupEntriesByDate } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import {
  buildGoalProgressSummary,
  goalTrackingFor,
  watchSignature,
  hasWatchConflict,
  createWatchDraft,
  goalCheckEvidence,
  hasGoalCheckIssues,
  keyedGoalChecks,
  WATCH_REPEATS,
  WATCH_STALE_DAYS,
  type WatchScheduleDraft,
} from "@t3tools/client-runtime/pavra/tracking";
import {
  applyGoalAction,
  reminderLabel,
  toggleGoal,
  validGoalTime,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraRoutine, PavraRoutinesSnapshot } from "@t3tools/contracts/pavraRoutines";
import type {
  PavraGoalBookkeepingEntry,
  PavraGoalBookkeepingSnapshot,
  PavraGoalCheck,
  PavraGoalEvent,
  PavraGoalSuggestion,
  PavraWorkResult,
} from "@t3tools/contracts/pavraWorkspace";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { goalSuggestionKindLabel, pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy, staleDaysLabel } from "@t3tools/shared/pavra/trackingCopy";
import {
  pavraWorkCopy,
  routineAutonomyLabel,
  routineReportModeLabel,
} from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BellIcon,
  BotIcon,
  CheckIcon,
  CheckSquare2Icon,
  ChevronRightIcon,
  DatabaseIcon,
  EllipsisIcon,
  FileTextIcon,
  FolderIcon,
  ImageIcon,
  InfoIcon,
  Link2Icon,
  Loader2Icon,
  MessageCircleIcon,
  MonitorIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RepeatIcon,
  SquareCheckBigIcon,
  SquareIcon,
  Unlink2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { GoalProgressBadge, GoalScheduleEditor } from "./AssistantGoals";
import { GoalLinkedTasks } from "./AssistantGoalTasks";
import { formatRoutineSchedule, keyedRoutineRuns, sortRoutines } from "./AssistantRoutineModel";
import { RoutineRunOutcomeBadge } from "./AssistantRoutineViews";

const NO_TASKS: readonly PavraTaskSummary[] = [];
const IDLE_TASKS_ATOM = Atom.make(AsyncResult.success(NO_TASKS));
const IDLE_ROUTINES_ATOM: Atom.Atom<AsyncResult.AsyncResult<PavraRoutinesSnapshot, never>> =
  Atom.make(AsyncResult.initial());
const IDLE_BOOKKEEPING_ATOM: Atom.Atom<
  AsyncResult.AsyncResult<PavraGoalBookkeepingSnapshot, never>
> = Atom.make(AsyncResult.initial());
const NO_ROUTINES: readonly PavraRoutine[] = [];

function ResultIcon({ kind }: { readonly kind: PavraWorkResult["kind"] }) {
  if (kind === "report")
    return <MonitorIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (kind === "message")
    return <MessageCircleIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (kind === "image")
    return <ImageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  if (kind === "data")
    return <DatabaseIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  return <FileTextIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function eventIcon(action: PavraGoalEvent["action"]) {
  if (action === "complete") return CheckSquare2Icon;
  if (action === "linkTask" || action === "unlinkTask") return Link2Icon;
  if (
    action === "setReminder" ||
    action === "pause" ||
    action === "resume" ||
    action === "cancel" ||
    action === "snooze" ||
    action === "acknowledge" ||
    action === "due"
  ) {
    return BellIcon;
  }
  return SquareCheckBigIcon;
}

export function AssistantGoalDetailDialog({
  session,
  goalId,
  timestampFormat,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly goalId: string;
  readonly timestampFormat: TimestampFormat;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const acopy = pavraActivityCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const wcopy = pavraWorkCopy(m);
  const locale = useFormattingLocale();
  const nowMs = Date.parse(useNowMinute() + ":00Z");
  const tasksProgress = useAtomValue(
    session.tasksSupported ? projectEnvironment.pavraTasksAtom(session.threadRef) : IDLE_TASKS_ATOM,
  );
  const tasks =
    session.tasksSupported && tasksProgress._tag === "Success" ? tasksProgress.value : NO_TASKS;
  const routinesEnabled =
    session.routinesSupported === true && typeof session.openWork === "function";
  const canUpdateRoutine = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(session.threadRef.environmentId),
  );
  const routinesProgress = useAtomValue(
    routinesEnabled ? projectEnvironment.pavraRoutinesAtom(session.threadRef) : IDLE_ROUTINES_ATOM,
  );
  const routinesSnapshot =
    routinesEnabled &&
    routinesProgress._tag === "Success" &&
    routinesProgress.value.threadId === session.threadRef.threadId
      ? routinesProgress.value
      : null;
  const updateRoutineCommand = useAtomCommand(projectEnvironment.pavraUpdateRoutine, {
    reportFailure: false,
  });
  const bookkeepingEnabled = session.goalBookkeepingSupported === true;
  const bookkeepingProgress = useAtomValue(
    bookkeepingEnabled
      ? projectEnvironment.pavraGoalBookkeepingAtom(session.threadRef)
      : IDLE_BOOKKEEPING_ATOM,
  );
  const bookkeepingSnapshot =
    bookkeepingEnabled &&
    bookkeepingProgress._tag === "Success" &&
    bookkeepingProgress.value.threadId === session.threadRef.threadId
      ? bookkeepingProgress.value
      : null;
  const canStudyGoal = useAtomValue(
    projectEnvironment.pavraStudyGoalNow.permissionAtom(session.threadRef.environmentId),
  );
  const canDecideSuggestion = useAtomValue(
    projectEnvironment.pavraDecideGoalSuggestion.permissionAtom(session.threadRef.environmentId),
  );
  const studyGoalCommand = useAtomCommand(projectEnvironment.pavraStudyGoalNow, {
    reportFailure: false,
  });
  const decideSuggestionCommand = useAtomCommand(projectEnvironment.pavraDecideGoalSuggestion, {
    reportFailure: false,
  });

  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [studyingGoal, setStudyingGoal] = useState(false);
  const [studyFeedback, setStudyFeedback] = useState<"ok" | "error" | null>(null);
  const [localBookkeeping, setLocalBookkeeping] = useState<PavraGoalBookkeepingEntry | null>(null);
  const [decidingSuggestionId, setDecidingSuggestionId] = useState<string | null>(null);
  const [watchDraft, setWatchDraft] = useState<WatchScheduleDraft | null>(null);
  const [confirmStopBaseKey, setConfirmStopBaseKey] = useState<string | null>(null);
  const [checksLimit, setChecksLimit] = useState(3);
  const [eventsLimit, setEventsLimit] = useState(5);
  const inFlightRef = useRef(false);

  const hasTracking = session.workspace.tracking?.threadId === session.threadRef.threadId;
  const goal = hasTracking
    ? (session.workspace.goals.find((row) => row.id === goalId) ?? null)
    : null;

  if (!hasTracking || !goal) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{tcopy.detail}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="text-sm text-muted-foreground">{copy.unavailable}</p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {copy.close}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }

  const tracking = goalTrackingFor(session, goal.id);
  const { watch, latest, checks, results, events, children, canChange } = tracking;
  const briefing = buildGoalProgressSummary({ goal, tracking, tasks });
  const archived = session.workspace.chats.some(
    (chat) => chat.threadId === session.threadRef.threadId && chat.archived,
  );
  const linkedRoutines = routinesSnapshot
    ? sortRoutines(routinesSnapshot.items.filter((routine) => routine.goalId === goal.id))
    : NO_ROUTINES;
  const streamBookkeeping =
    bookkeepingSnapshot?.entries.find((entry) => entry.goalId === goal.id) ?? null;
  const aiBookkeeping =
    streamBookkeeping ?? (localBookkeeping?.goalId === goal.id ? localBookkeeping : null);
  const visibleSuggestions = (aiBookkeeping?.suggestions ?? []).filter(
    (s) => s.status !== "dismissed",
  );

  const runStudyNow = async () => {
    if (!bookkeepingEnabled || !canStudyGoal || archived || goal.completed || studyingGoal) return;
    setStudyingGoal(true);
    setStudyFeedback(null);
    const outcome = await studyGoalCommand({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, goalId: goal.id },
    });
    setStudyingGoal(false);
    if (outcome._tag === "Success") {
      setLocalBookkeeping(outcome.value);
      setStudyFeedback("ok");
    } else {
      setStudyFeedback("error");
    }
  };

  const openSuggestionResult = (ref: NonNullable<PavraGoalSuggestion["resultRef"]>) => {
    if (ref.kind === "side_chat") {
      onClose();
      session.openChat(ref.threadId);
    } else if (ref.kind === "subgoal") {
      session.openGoal?.(ref.goalId);
    } else if (session.openWork) {
      onClose();
      session.openWork({ text: "", proposalId: ref.proposalId });
    }
  };

  const runDecideSuggestion = async (
    suggestion: PavraGoalSuggestion,
    decision: "accept" | "dismiss",
  ) => {
    if (!bookkeepingEnabled || !canDecideSuggestion || archived || decidingSuggestionId !== null)
      return;
    setDecidingSuggestionId(suggestion.suggestionId);
    const outcome = await decideSuggestionCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        goalId: goal.id,
        suggestionId: suggestion.suggestionId,
        decision,
      },
    });
    setDecidingSuggestionId(null);
    if (outcome._tag !== "Success") {
      setFailed(true);
      return;
    }
    const res = outcome.value;
    if (localBookkeeping && localBookkeeping.goalId === goal.id) {
      const resultRef =
        res.threadId !== undefined
          ? ({ kind: "side_chat", threadId: res.threadId } as const)
          : res.goalId !== undefined
            ? ({ kind: "subgoal", goalId: res.goalId } as const)
            : res.proposalId !== undefined
              ? ({ kind: "routine_proposal", proposalId: res.proposalId } as const)
              : undefined;
      setLocalBookkeeping({
        ...localBookkeeping,
        suggestions: localBookkeeping.suggestions.map((item) =>
          item.suggestionId === suggestion.suggestionId
            ? {
                ...item,
                status: res.status,
                ...(resultRef ? { resultRef } : {}),
              }
            : item,
        ),
      });
    }
    if (res.status === "accepted") {
      if (res.threadId !== undefined) {
        onClose();
        session.openChat(res.threadId);
      } else if (res.goalId !== undefined) {
        session.openGoal?.(res.goalId);
      } else if (res.proposalId !== undefined && session.openWork) {
        onClose();
        session.openWork({ text: "", proposalId: res.proposalId });
      }
    }
  };
  const parent = goal.parentId
    ? (session.workspace.goals.find((row) => row.id === goal.parentId) ?? null)
    : null;
  const space = session.workspace.spaces.find((row) => row.id === goal.spaceId) ?? null;
  const reminder = reminderLabel(goal, copy, locale);
  const completedChildren = children.filter((child) => child.completed).length;
  const toggleLocked = goal.parentId
    ? Boolean(parent?.completed)
    : !goal.completed && completedChildren < children.length;
  const toggleReason = toggleLocked
    ? goal.parentId
      ? copy.reopenParent
      : copy.finishChildren
    : null;
  const currentWatchKey = watchSignature(watch);
  const watchConflict = watchDraft !== null && hasWatchConflict(watchDraft.baseSignature, watch);
  const stopConflict =
    confirmStopBaseKey !== null && (watch === null || confirmStopBaseKey !== currentWatchKey);
  const invalidWatchTime = watchDraft !== null && !validGoalTime(watchDraft.schedule, nowMs);
  const nextWatchSchedule = watch
    ? formatProposalSchedule(
        { ...watch.schedule, startAt: watch.nextAt },
        copy[watch.schedule.repeat],
        locale,
      )
    : null;

  const runMutation = async (task: () => Promise<boolean>) => {
    if (inFlightRef.current || busy) return false;
    inFlightRef.current = true;
    setBusy(true);
    setFailed(false);
    const ok = await task();
    inFlightRef.current = false;
    setBusy(false);
    if (!ok) setFailed(true);
    return ok;
  };

  const toggleCompletion = async () => {
    if (toggleLocked) return;
    await runMutation(() => session.save(toggleGoal(goal)));
  };

  const openWatchEditor = () => {
    if (!canChange || busy) return;
    setFailed(false);
    setConfirmStopBaseKey(null);
    setWatchDraft(createWatchDraft(watch, nowMs));
  };

  const saveWatch = async () => {
    if (!canChange || !watchDraft || watchConflict || invalidWatchTime) return;
    const ok = await runMutation(() =>
      session.save({
        action: "setGoalWatch",
        goalId: goal.id,
        schedule: watchDraft.schedule,
        staleDays: watchDraft.staleDays,
      }),
    );
    if (ok) {
      setWatchDraft(null);
    }
  };

  const controlWatch = async (response: "pause" | "resume" | "stop" | "check" | "acknowledge") => {
    if (!canChange) return;
    if (response !== "check" && !watch) return;
    if (response === "stop" && stopConflict) return;
    const ok = await runMutation(() =>
      session.save({ action: "controlGoalWatch", goalId: goal.id, response }),
    );
    if (ok && response === "stop") {
      setConfirmStopBaseKey(null);
    }
  };

  const unlinkResult = async (resultId: string) => {
    if (archived) return;
    await runMutation(() => session.save({ action: "linkResult", id: resultId, goalId: null }));
  };

  const runRoutineControl = async (
    routine: PavraRoutine,
    action: "runNow" | "pause" | "resume",
  ) => {
    if (!routinesSnapshot || !canUpdateRoutine || archived) return;
    if (action === "runNow" && (routine.paused || session.museSupported !== true)) return;
    await runMutation(async () => {
      const outcome = await updateRoutineCommand({
        environmentId: session.threadRef.environmentId,
        input: {
          threadId: session.threadRef.threadId,
          revision: routinesSnapshot.revision,
          change: { action, id: routine.id },
        },
      });
      return outcome._tag === "Success";
    });
  };

  const openAddLinkedRoutine = () => {
    if (busy || !session.openWork) return;
    onClose();
    session.openWork({ text: "", repeat: "daily", goalId: goal.id });
  };

  const openRoutineDetail = (routineId: string) => {
    if (busy || !session.openWork) return;
    onClose();
    session.openWork({ text: "", routineId });
  };

  const openEditGoal = () => {
    if (busy) return;
    onClose();
    session.edit({ type: "goal", goal });
  };

  const openAddSubgoal = () => {
    if (busy) return;
    onClose();
    session.edit({ type: "goal", parent: goal });
  };

  const openGoalSource = () => {
    if (!goal.source) return;
    onClose();
    session.openSource(goal.source, goal.detail || goal.title);
  };

  const discussGoal = () => {
    onClose();
    applyGoalAction(session, goal, "discuss", copy);
  };

  const openGoalSpace = () => {
    if (!space) return;
    onClose();
    session.openSpace(space.id);
  };

  const openGoalById = (targetId: string) => {
    if (busy) return;
    session.openGoal?.(targetId);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-1 pe-4">
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={toggleLocked || busy}
              aria-label={
                (toggleReason ?? (goal.completed ? copy.reopen : copy.markDone)) +
                " · " +
                goal.title
              }
              onClick={() => void toggleCompletion()}
            >
              {goal.completed ? <CheckSquare2Icon aria-hidden /> : <SquareIcon aria-hidden />}
            </Button>
            <DialogTitle className="min-w-0 flex-1">{tcopy.detail}</DialogTitle>
            <SharedTooltipTrigger
              label={copy.editGoal}
              render={
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  className="shrink-0"
                  disabled={busy}
                  aria-label={copy.editGoal}
                  onClick={openEditGoal}
                />
              }
            >
              <PencilIcon aria-hidden />
            </SharedTooltipTrigger>
          </div>
        </DialogHeader>

        <DialogPanel className="min-w-0">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex min-w-0 flex-col gap-2">
              <h3
                dir="auto"
                className={cn(
                  "text-base leading-snug font-semibold wrap-anywhere sm:text-lg",
                  goal.completed && "text-muted-foreground line-through",
                )}
              >
                {goal.title}
              </h3>
              <DialogDescription className="min-w-0">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
                  <Badge size="sm" variant={goal.suggested ? "info" : "secondary"}>
                    {goal.suggested && <BotIcon aria-hidden />}
                    {goal.suggested ? tcopy.suggested : tcopy.user}
                  </Badge>
                  {!goal.completed && latest && <GoalProgressBadge progress={latest.progress} />}
                  {parent && (
                    <button
                      type="button"
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-md text-muted-foreground hover:text-foreground hover:underline"
                      onClick={() => openGoalById(parent.id)}
                    >
                      <SquareCheckBigIcon aria-hidden className="size-3 shrink-0" />
                      <span dir="auto" className="truncate">
                        {parent.title}
                      </span>
                    </button>
                  )}
                  {space && (
                    <button
                      type="button"
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-md text-muted-foreground hover:text-foreground hover:underline"
                      onClick={openGoalSpace}
                    >
                      <FolderIcon aria-hidden className="size-3 shrink-0" />
                      <span dir="auto" className="truncate">
                        {space.title}
                      </span>
                    </button>
                  )}
                </span>
              </DialogDescription>

              {reminder && (
                <p
                  className={cn(
                    "flex items-baseline gap-1.5 text-xs/5",
                    goal.followUp?.state === "due"
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  <BellIcon aria-hidden className="size-3 shrink-0" />
                  <span className="wrap-anywhere">{reminder}</span>
                </p>
              )}
            </div>
            {/* Deterministic Goal Progress Summary Card (0 LLM calls) */}
            {briefing.verdict === "unchecked" &&
            briefing.subgoals.total === 0 &&
            !briefing.upcomingReminderAt &&
            !reminder &&
            briefing.linkedTasks.total === 0 ? (
              <section
                aria-label={pcopy.goalBriefingTitle}
                className="flex items-center justify-between gap-2 rounded-xl bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
              >
                <span className="font-medium text-foreground/80">{pcopy.goalBriefingTitle}</span>
                <span>{pcopy.goalBriefingEmptyQuiet}</span>
              </section>
            ) : (
              <section
                aria-label={pcopy.goalBriefingTitle}
                className="rounded-xl border border-border/70 bg-muted/20 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{pcopy.goalBriefingTitle}</span>
                  {briefing.verdict === "completed" ? (
                    <Badge size="sm" variant="secondary">
                      {pcopy.goalBriefingCompleted}
                    </Badge>
                  ) : briefing.verdict === "unchecked" ? (
                    <span className="text-muted-foreground">{pcopy.goalBriefingUnchecked}</span>
                  ) : (
                    <GoalProgressBadge progress={briefing.verdict} />
                  )}
                </div>
                <div className="mt-2 grid gap-2 border-t border-border/50 pt-2 sm:grid-cols-2">
                  <div>
                    <div className="text-2xs text-muted-foreground">
                      {pcopy.goalBriefingSubgoals}
                    </div>
                    <div className="mt-0.5 font-medium tabular-nums text-foreground">
                      {briefing.subgoals.total > 0
                        ? `${briefing.subgoals.done} / ${briefing.subgoals.total} (${briefing.subgoals.percent}%)`
                        : "0 / 0"}
                    </div>
                  </div>
                  <div>
                    <div className="text-2xs text-muted-foreground">
                      {pcopy.goalBriefingNextReminder}
                    </div>
                    <div className="mt-0.5 font-medium text-foreground">
                      {briefing.upcomingReminderAt ? (
                        <TimelineRowTimestamp
                          alwaysVisible
                          createdAt={briefing.upcomingReminderAt}
                          timestampFormat={timestampFormat}
                        />
                      ) : (
                        (reminder ?? pcopy.goalBriefingNoReminder)
                      )}
                    </div>
                  </div>
                </div>
                {briefing.evidence.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2 text-muted-foreground">
                    <span>{pcopy.goalBriefingLatestCheck}:</span>
                    {briefing.checkedAt && (
                      <TimelineRowTimestamp
                        alwaysVisible
                        createdAt={briefing.checkedAt}
                        timestampFormat={timestampFormat}
                      />
                    )}
                    {briefing.evidence.map((ev) => (
                      <Badge
                        key={`${ev.kind}:${ev.count ?? ev.completed ?? 0}`}
                        size="sm"
                        variant={
                          ev.tone === "danger"
                            ? "error"
                            : ev.tone === "warning"
                              ? "warning"
                              : "secondary"
                        }
                      >
                        {tcopy[ev.kind]}{" "}
                        {ev.kind === "children"
                          ? `${ev.completed}/${ev.total}`
                          : ev.count !== undefined
                            ? ev.count
                            : ""}
                      </Badge>
                    ))}
                  </div>
                )}
                {briefing.linkedTasks.total > 0 && (
                  <div className="mt-2 border-t border-border/50 pt-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-2xs font-medium text-muted-foreground">
                        {pcopy.goalBriefingLinkedWorkers} ({briefing.linkedTasks.total})
                      </span>
                      <span className="text-2xs text-muted-foreground tabular-nums">
                        {briefing.linkedTasks.active} {pcopy.goalBriefingActiveTasks} ·{" "}
                        {briefing.linkedTasks.completed} {pcopy.goalBriefingDoneTasks}
                        {briefing.linkedTasks.waiting > 0
                          ? ` · ${briefing.linkedTasks.waiting} ${pcopy.goalBriefingWaitingTasks}`
                          : ""}
                        {briefing.linkedTasks.failed > 0
                          ? ` · ${briefing.linkedTasks.failed} ${pcopy.goalBriefingFailedTasks}`
                          : ""}
                      </span>
                    </div>
                    <ul className="mt-1.5 m-0 flex list-none flex-col divide-y divide-border/40 p-0">
                      {briefing.linkedTasks.recent.map((task) => (
                        <li
                          key={task.id}
                          className="flex flex-wrap items-center justify-between gap-2 py-1"
                        >
                          <span className="min-w-0 flex-1 truncate text-foreground">
                            {task.workerName ? `${task.workerName} · ` : ""}
                            {task.title}
                          </span>
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {pavraTaskStatusLabel(task.status, m)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}

            {/* Phase 2B Autonomous AI Goal Briefing & Actionable Suggestions (gated on pavraGoalBookkeeping) */}
            {bookkeepingEnabled && (
              <section
                aria-label={pcopy.goalAiBriefingTitle}
                className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-card/70 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <BotIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                    <span className="font-medium text-foreground">{pcopy.goalAiBriefingTitle}</span>
                    {aiBookkeeping?.lastStudiedAt && (
                      <TimelineRowTimestamp
                        alwaysVisible
                        createdAt={aiBookkeeping.lastStudiedAt}
                        timestampFormat={timestampFormat}
                      />
                    )}
                  </div>
                  {!goal.completed && !archived && canStudyGoal && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={studyingGoal || busy}
                      onClick={() => void runStudyNow()}
                    >
                      {studyingGoal ? (
                        <>
                          <Loader2Icon aria-hidden className="animate-spin" />
                          {pcopy.goalStudying}
                        </>
                      ) : (
                        <>
                          <RefreshCwIcon aria-hidden />
                          {pcopy.goalStudyNow}
                        </>
                      )}
                    </Button>
                  )}
                </div>

                {studyFeedback === "ok" && (
                  <p role="status" className="m-0 text-2xs text-success-foreground">
                    {pcopy.goalStudiedToast}
                  </p>
                )}
                {studyFeedback === "error" && (
                  <p role="alert" className="m-0 text-2xs text-destructive-foreground">
                    {pcopy.goalStudyFailed}
                  </p>
                )}

                {aiBookkeeping?.briefingSummary ? (
                  <p dir="auto" className="m-0 leading-relaxed text-foreground/90">
                    {aiBookkeeping.briefingSummary}
                  </p>
                ) : (
                  <p className="m-0 text-muted-foreground">{pcopy.goalAiBriefingEmpty}</p>
                )}

                {aiBookkeeping && aiBookkeeping.updates.length > 0 && (
                  <div className="border-t border-border/50 pt-2">
                    <div className="text-2xs font-medium text-muted-foreground">
                      {pcopy.goalRecentUpdates}
                    </div>
                    <ul className="mt-1.5 m-0 flex list-none flex-col gap-1.5 p-0">
                      {aiBookkeeping.updates.slice(0, 4).map((upd) => (
                        <li
                          key={`${upd.at}:${upd.summary}`}
                          className="flex flex-col gap-0.5 rounded-lg bg-muted/30 px-2.5 py-1.5"
                        >
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span dir="auto" className="text-foreground">
                              {upd.summary}
                            </span>
                            <TimelineRowTimestamp
                              alwaysVisible
                              createdAt={upd.at}
                              timestampFormat={timestampFormat}
                            />
                          </div>
                          {upd.evidence && (
                            <span className="text-2xs text-muted-foreground">{upd.evidence}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {visibleSuggestions.length > 0 && (
                  <div className="border-t border-border/50 pt-2">
                    <div className="text-2xs font-medium text-muted-foreground">
                      {pcopy.goalSuggestionsTitle}
                    </div>
                    <ul className="mt-1.5 m-0 flex list-none flex-col gap-2 p-0">
                      {visibleSuggestions.map((sugg) => {
                        const isDeciding = decidingSuggestionId === sugg.suggestionId;
                        return (
                          <li
                            key={sugg.suggestionId}
                            className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/60 p-2.5"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge size="sm" variant="outline">
                                {goalSuggestionKindLabel(sugg.actionKind, pcopy)}
                              </Badge>
                              {sugg.status === "accepted" && (
                                <Badge size="sm" variant="success">
                                  {pcopy.goalSuggestionAccepted}
                                </Badge>
                              )}
                              <span dir="auto" className="font-medium text-foreground">
                                {sugg.title}
                              </span>
                            </div>
                            <p
                              dir="auto"
                              className="m-0 text-2xs leading-relaxed text-muted-foreground"
                            >
                              {sugg.reason}
                            </p>
                            <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                              {sugg.status === "pending" && !archived && canDecideSuggestion ? (
                                <>
                                  <Button
                                    size="xs"
                                    variant="ghost-muted"
                                    disabled={isDeciding || decidingSuggestionId !== null}
                                    onClick={() => void runDecideSuggestion(sugg, "dismiss")}
                                  >
                                    <XIcon aria-hidden />
                                    {pcopy.goalSuggestionDismiss}
                                  </Button>
                                  <Button
                                    size="xs"
                                    variant="secondary"
                                    disabled={isDeciding || decidingSuggestionId !== null}
                                    onClick={() => void runDecideSuggestion(sugg, "accept")}
                                  >
                                    <CheckIcon aria-hidden />
                                    {pcopy.goalSuggestionAccept}
                                  </Button>
                                </>
                              ) : sugg.status === "accepted" && sugg.resultRef ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() => openSuggestionResult(sugg.resultRef!)}
                                >
                                  {sugg.resultRef.kind === "side_chat"
                                    ? pcopy.openSideChat
                                    : sugg.resultRef.kind === "subgoal"
                                      ? pcopy.goalSuggestionOpenSubgoal
                                      : pcopy.goalSuggestionReviewRoutine}
                                </Button>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </section>
            )}

            {(goal.detail || goal.source || session.draft) && (
              <section className="flex min-w-0 flex-col gap-2.5">
                {goal.detail && (
                  <p
                    dir="auto"
                    className="text-sm/6 text-foreground whitespace-pre-wrap wrap-anywhere"
                  >
                    {goal.detail}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  {goal.source && (
                    <Button size="xs" variant="outline" onClick={openGoalSource}>
                      <InfoIcon aria-hidden />
                      {copy.source}
                    </Button>
                  )}
                  {session.draft && (
                    <Button size="xs" variant="ghost-muted" onClick={discussGoal}>
                      <MessageCircleIcon aria-hidden />
                      {copy.discuss}
                    </Button>
                  )}
                </div>
              </section>
            )}

            {(children.length > 0 ||
              (!goal.parentId && !goal.completed && session.workspace.goalTracking)) && (
              <section
                aria-label={tcopy.children}
                className="flex min-w-0 flex-col gap-2.5 border-t border-border/70 pt-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-medium text-muted-foreground">{tcopy.children}</h3>
                    {children.length > 0 && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {completedChildren} / {children.length}
                      </span>
                    )}
                  </div>
                  {!goal.parentId && !goal.completed && session.workspace.goalTracking && (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={busy}
                      onClick={openAddSubgoal}
                    >
                      <PlusIcon aria-hidden />
                      {copy.newSubgoal}
                    </Button>
                  )}
                </div>
                {children.length > 0 && (
                  <>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary transition-[width]"
                        style={{
                          width: `${Math.round((completedChildren / children.length) * 100)}%`,
                        }}
                      />
                    </div>
                    <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                      {children.map((child) => {
                        const childLatest = goalTrackingFor(session, child.id).latest;
                        return (
                          <li key={child.id}>
                            <button
                              type="button"
                              className="flex min-h-10 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              onClick={() => openGoalById(child.id)}
                            >
                              {child.completed ? (
                                <CheckSquare2Icon
                                  aria-hidden
                                  className="size-4 shrink-0 text-muted-foreground"
                                />
                              ) : (
                                <SquareIcon
                                  aria-hidden
                                  className="size-4 shrink-0 text-muted-foreground"
                                />
                              )}
                              <span
                                dir="auto"
                                className={cn(
                                  "min-w-0 flex-1 truncate text-sm",
                                  child.completed && "text-muted-foreground line-through",
                                )}
                              >
                                {child.title}
                              </span>
                              {childLatest && <GoalProgressBadge progress={childLatest.progress} />}
                              <ChevronRightIcon
                                aria-hidden
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </section>
            )}

            <section
              aria-label={tcopy.checks}
              className="flex min-w-0 flex-col gap-3 border-t border-border/70 pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">{tcopy.checks}</h3>
                {latest && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>{tcopy.latest}</span>
                    <TimelineRowTimestamp
                      alwaysVisible
                      className="me-0"
                      createdAt={latest.at}
                      timestampFormat={timestampFormat}
                    />
                  </span>
                )}
              </div>

              <p className="text-xs leading-relaxed text-muted-foreground">{tcopy.checkHint}</p>

              {archived && (
                <p role="status" className="text-xs text-warning-foreground">
                  {tcopy.archived}
                </p>
              )}

              {watch?.alertAt && !watch.paused && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 basis-44 flex-wrap items-center gap-2 text-xs text-warning-foreground">
                    <ActivityIcon aria-hidden className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 basis-24 font-medium wrap-anywhere">
                      {tcopy.watchDue}
                    </span>
                    <TimelineRowTimestamp
                      alwaysVisible
                      className="me-0 shrink-0 text-warning-foreground/80"
                      createdAt={watch.alertAt}
                      timestampFormat={timestampFormat}
                    />
                  </div>
                  {canChange && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void controlWatch("acknowledge")}
                    >
                      {tcopy.read}
                    </Button>
                  )}
                </div>
              )}

              {watch && !watchDraft && (
                <dl className="m-0 grid grid-cols-1 gap-1.5 text-xs">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <dt className="min-w-0 text-muted-foreground wrap-anywhere">
                      {watch.paused ? tcopy.inactive : tcopy.next}
                    </dt>
                    <dd className="m-0 min-w-0 flex-1 basis-20 text-foreground wrap-anywhere">
                      {watch.paused
                        ? tcopy.pauseHint
                        : nextWatchSchedule
                          ? `${nextWatchSchedule.repeatLabel} · ${nextWatchSchedule.formattedTime} · ${nextWatchSchedule.timeZone}`
                          : watch.nextAt}
                    </dd>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <dt className="min-w-0 text-muted-foreground wrap-anywhere">
                      {tcopy.staleDays}
                    </dt>
                    <dd className="m-0 min-w-0 flex-1 basis-20 text-foreground">
                      {staleDaysLabel(watch.staleDays, tcopy)}
                    </dd>
                  </div>
                </dl>
              )}

              {confirmStopBaseKey !== null && (
                <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/25 p-3">
                  <p className="text-xs leading-relaxed text-foreground">{tcopy.stopHint}</p>
                  {stopConflict && (
                    <p role="alert" className="text-xs text-warning-foreground">
                      {tcopy.conflict}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setConfirmStopBaseKey(null)}
                    >
                      {copy.cancel}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy || stopConflict || !canChange}
                      onClick={() => void controlWatch("stop")}
                    >
                      {tcopy.stop}
                    </Button>
                  </div>
                </div>
              )}

              {watchDraft && canChange && (
                <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/25 p-3">
                  <GoalScheduleEditor
                    goal={goal}
                    schedule={watchDraft.schedule}
                    onChange={(next) => {
                      setFailed(false);
                      if (next) setWatchDraft({ ...watchDraft, schedule: next });
                    }}
                    invalid={invalidWatchTime}
                    repeats={WATCH_REPEATS}
                    embedded
                    timeLabel={tcopy.next}
                  />
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {tcopy.staleDays}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {WATCH_STALE_DAYS.map((days) => (
                        <Button
                          key={days}
                          size="sm-touch"
                          variant={watchDraft.staleDays === days ? "outline" : "ghost-muted"}
                          aria-pressed={watchDraft.staleDays === days}
                          disabled={busy}
                          onClick={() => setWatchDraft({ ...watchDraft, staleDays: days })}
                        >
                          {staleDaysLabel(days, tcopy)}
                        </Button>
                      ))}
                    </div>
                  </div>
                  {watchConflict && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2 text-xs text-warning-foreground"
                    >
                      <span className="min-w-0 flex-1">{tcopy.conflict}</span>
                      <Button size="xs" variant="outline" disabled={busy} onClick={openWatchEditor}>
                        {copy.reload}
                      </Button>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setWatchDraft(null);
                      }}
                    >
                      {copy.cancel}
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy || watchConflict || invalidWatchTime}
                      onClick={() => void saveWatch()}
                    >
                      {tcopy.save}
                    </Button>
                  </div>
                </div>
              )}

              {canChange && !watchDraft && confirmStopBaseKey === null && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void controlWatch("check")}
                  >
                    <RefreshCwIcon aria-hidden />
                    {tcopy.checkNow}
                  </Button>
                  <Button size="xs" variant="outline" disabled={busy} onClick={openWatchEditor}>
                    <ActivityIcon aria-hidden />
                    {watch ? tcopy.adjust : tcopy.start}
                  </Button>
                  {watch && (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost-muted"
                            aria-label={tcopy.checks + " · " + goal.title}
                            disabled={busy}
                          />
                        }
                      >
                        <EllipsisIcon aria-hidden />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem
                          onClick={() => void controlWatch(watch.paused ? "resume" : "pause")}
                        >
                          {watch.paused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
                          {watch.paused ? tcopy.resume : tcopy.pause}
                        </MenuItem>
                        <MenuItem
                          onClick={() => {
                            setFailed(false);
                            setConfirmStopBaseKey(currentWatchKey);
                          }}
                        >
                          {tcopy.stop}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  )}
                </div>
              )}

              {failed && (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {copy.saveError}
                </p>
              )}

              <div className="flex flex-col gap-2 pt-1">
                <h4 className="text-xs font-medium text-muted-foreground">{tcopy.history}</h4>
                {checks.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{tcopy.noCheck}</p>
                ) : (
                  <>
                    <div className="flex flex-col gap-3">
                      {groupEntriesByDate(
                        keyedGoalChecks(checks.slice(0, checksLimit)),
                        ({ check }) => check.at,
                        {
                          locale,
                          labels: {
                            today: gt`Today`,
                            yesterday: gt`Yesterday`,
                            undated: gt`Earlier`,
                          },
                        },
                      ).map((group) => (
                        <div key={group.key} className="flex flex-col gap-1">
                          <p className="m-0 text-xs font-medium text-muted-foreground/80">
                            {group.label}
                          </p>
                          <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                            {group.items.map(({ key, check }) => (
                              <CheckHistoryRow
                                key={key}
                                check={check}
                                timestampFormat={timestampFormat}
                              />
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                    {checks.length > checksLimit && (
                      <div className="self-start">
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          onClick={() => setChecksLimit(checksLimit + 6)}
                        >
                          {tcopy.more}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </section>

            {routinesEnabled && (
              <section
                aria-label={wcopy.linkedRoutinesTitle}
                className="flex min-w-0 flex-col gap-2.5 border-t border-border/70 pt-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {wcopy.linkedRoutinesTitle}
                    </h3>
                    {linkedRoutines.length > 0 && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {linkedRoutines.length}
                      </span>
                    )}
                  </div>
                  {canUpdateRoutine &&
                    !archived &&
                    !goal.completed &&
                    session.museSupported === true && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={openAddLinkedRoutine}
                      >
                        <PlusIcon aria-hidden />
                        {wcopy.addRecurringTask}
                      </Button>
                    )}
                </div>

                {linkedRoutines.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{wcopy.noLinkedRoutines}</p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {linkedRoutines.map((routine) => {
                      const nextSchedule = formatRoutineSchedule(
                        routine.schedule,
                        routine.nextAt,
                        wcopy,
                        locale,
                      );
                      const latestRun = keyedRoutineRuns(routine.runs)[0]?.run ?? null;
                      const autonomyLabel = routineAutonomyLabel(routine.autonomy, wcopy);
                      return (
                        <li
                          key={routine.id}
                          className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 p-2.5"
                        >
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => openRoutineDetail(routine.id)}
                            className="flex min-h-9 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <RepeatIcon
                              aria-hidden
                              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            />
                            <span className="min-w-0 flex-1">
                              <span
                                dir="auto"
                                className="line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                              >
                                {routine.text}
                              </span>
                              <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                <span dir="auto" className="truncate">
                                  {routine.machineName}
                                </span>
                                {routine.paused ? (
                                  <Badge size="sm" variant="secondary">
                                    {wcopy.paused}
                                  </Badge>
                                ) : (
                                  <span className="wrap-anywhere">
                                    {nextSchedule.repeatLabel} · {nextSchedule.formattedTime}
                                  </span>
                                )}
                                {session.proactiveOutreachSupported === true && (
                                  <Badge size="sm" variant="outline">
                                    {routineReportModeLabel(routine.reportMode, wcopy)}
                                  </Badge>
                                )}
                                {autonomyLabel && (
                                  <Badge size="sm" variant="secondary">
                                    {autonomyLabel}
                                  </Badge>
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
                              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            />
                          </button>

                          {canUpdateRoutine && !archived && (
                            <div className="flex flex-wrap items-center gap-1.5 ps-1">
                              {session.museSupported === true && !routine.paused && (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() => void runRoutineControl(routine, "runNow")}
                                >
                                  <ZapIcon aria-hidden />
                                  {pcopy.routineRunNow}
                                </Button>
                              )}
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() =>
                                  void runRoutineControl(
                                    routine,
                                    routine.paused ? "resume" : "pause",
                                  )
                                }
                              >
                                {routine.paused ? (
                                  <PlayIcon aria-hidden />
                                ) : (
                                  <PauseIcon aria-hidden />
                                )}
                                {routine.paused ? wcopy.resume : wcopy.pause}
                              </Button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {tracking.links.length > 0 && (
              <div className="border-t border-border/70 pt-4">
                <GoalLinkedTasks
                  session={session}
                  goalId={goal.id}
                  showHeading
                  onOpenTask={onClose}
                />
              </div>
            )}

            {results.length > 0 && (
              <section
                aria-label={tcopy.results}
                className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-4"
              >
                <div className="flex items-center gap-1.5">
                  <h3 className="text-xs font-medium text-muted-foreground">{tcopy.results}</h3>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {results.length}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{tcopy.privateHint}</p>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                  {results.map((item) => (
                    <li key={item.id} className="flex min-w-0 items-start gap-1.5 py-2 first:pt-0">
                      <button
                        type="button"
                        className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => {
                          onClose();
                          session.openSource(item.source, item.title);
                        }}
                      >
                        <span className="mt-0.5 shrink-0">
                          <ResultIcon kind={item.kind} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span dir="auto" className="block truncate text-sm font-medium">
                            {item.title}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                            <span>{tcopy[item.kind]}</span>
                            <span aria-hidden>·</span>
                            <TimelineRowTimestamp
                              alwaysVisible
                              className="me-0"
                              createdAt={item.updatedAt}
                              timestampFormat={timestampFormat}
                            />
                          </span>
                        </span>
                      </button>
                      {!archived && (
                        <SharedTooltipTrigger
                          label={tcopy.unlink}
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={busy}
                              aria-label={tcopy.unlink + " · " + item.title}
                              onClick={() => void unlinkResult(item.id)}
                            />
                          }
                        >
                          <Unlink2Icon aria-hidden />
                        </SharedTooltipTrigger>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {events.length > 0 && (
              <section
                aria-label={tcopy.goalUpdates}
                className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-4"
              >
                <h3 className="text-xs font-medium text-muted-foreground">{tcopy.goalUpdates}</h3>
                <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
                  {events.slice(0, eventsLimit).map((event) => {
                    const Icon = eventIcon(event.action);
                    const rowContent = (
                      <>
                        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                          {acopy.events[event.action]}
                        </span>
                        <TimelineRowTimestamp
                          alwaysVisible
                          className="me-0 shrink-0 text-xs text-muted-foreground"
                          createdAt={event.at}
                          timestampFormat={timestampFormat}
                        />
                      </>
                    );
                    const taskId = event.taskId;
                    return (
                      <li
                        key={`${event.revision}:${event.action}:${event.at}`}
                        className="py-1.5 first:pt-0"
                      >
                        {taskId && session.tasksSupported ? (
                          <button
                            type="button"
                            className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            onClick={() => {
                              onClose();
                              session.openSource({ kind: "task", taskId }, goal.title);
                            }}
                          >
                            {rowContent}
                            <ChevronRightIcon
                              aria-hidden
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          </button>
                        ) : (
                          <div className="flex min-h-8 min-w-0 items-center gap-2 px-1">
                            {rowContent}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {events.length > eventsLimit && (
                  <div className="self-start">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => setEventsLimit(eventsLimit + 8)}
                    >
                      {tcopy.more}
                    </Button>
                  </div>
                )}
              </section>
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function CheckHistoryRow({
  check,
  timestampFormat,
}: {
  readonly check: PavraGoalCheck;
  readonly timestampFormat: TimestampFormat;
}) {
  const tcopy = pavraTrackingCopy(useMessages());
  return (
    <li className="flex flex-col gap-1 py-2.5 first:pt-1 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <GoalProgressBadge progress={check.progress} />
        <span className="text-muted-foreground">
          {check.scheduledFor ? tcopy.scheduled : tcopy.manual}
        </span>
        <TimelineRowTimestamp
          alwaysVisible
          className="ms-auto me-0 text-muted-foreground"
          createdAt={check.at}
          timestampFormat={timestampFormat}
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs tabular-nums">
        {goalCheckEvidence(check).map((evidence) => (
          <span
            key={evidence.kind}
            className={
              evidence.tone === "danger"
                ? "text-destructive-foreground"
                : evidence.tone === "warning"
                  ? "text-warning-foreground"
                  : "text-muted-foreground"
            }
          >
            {tcopy[evidence.kind]}{" "}
            {evidence.kind === "children"
              ? `${evidence.completed}/${evidence.total}`
              : evidence.count}
          </span>
        ))}
        {!hasGoalCheckIssues(check) && (
          <span className="text-muted-foreground">{tcopy.noIssue}</span>
        )}
      </div>
    </li>
  );
}

export function WatchNotice({
  session,
  goal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
}) {
  const tcopy = pavraTrackingCopy(useMessages());
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const tracking = goalTrackingFor(session, goal.id);
  const acknowledge = async () => {
    if (inFlightRef.current || pending || !tracking.canChange || !tracking.watch) return;
    inFlightRef.current = true;
    setPending(true);
    await session.save({
      action: "controlGoalWatch",
      goalId: goal.id,
      response: "acknowledge",
    });
    inFlightRef.current = false;
    setPending(false);
  };
  return (
    <div className="@container flex min-w-0 flex-1 items-center gap-1">
      <button
        type="button"
        className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 text-start text-sm"
        aria-live="polite"
        onClick={() => {
          if (session.openGoal) session.openGoal(goal.id);
          else session.edit({ type: "goal", goal });
        }}
      >
        <ActivityIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
        <span className="truncate">
          <span className="hidden @md:inline">{tcopy.watchDue} · </span>
          {goal.title}
        </span>
      </button>
      {tracking.canChange && tracking.watch && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => void acknowledge()}>
          {tcopy.read}
        </Button>
      )}
    </div>
  );
}
