import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import IconSquare from "@tabler/icons-react-native/IconSquare";
import { groupEntriesByDate } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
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
  PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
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
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  buildGoalProgressSummary,
  createWatchDraft,
  goalTrackingFor,
  formatResultDiscussionDraft,
  goalCheckEvidence,
  hasGoalCheckIssues,
  hasWatchConflict,
  keyedGoalChecks,
  WATCH_REPEATS,
  WATCH_STALE_DAYS,
  watchSignature,
  type WatchScheduleDraft,
} from "@t3tools/client-runtime/pavra/tracking";
import { GoalProgressBadge, GoalScheduleEditor } from "./AssistantGoals";
import { RoutineOutcomeBadge } from "./AssistantRoutineViews";
import {
  formatRoutineSchedule,
  matchingRoutinesSnapshot,
  sortRoutines,
} from "./AssistantWork.logic";
import { PavraTaskStatusBadge } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));
const idleRoutinesAtom: Atom.Atom<AsyncResult.AsyncResult<PavraRoutinesSnapshot, never>> =
  Atom.make(AsyncResult.initial());
const idleBookkeepingAtom: Atom.Atom<AsyncResult.AsyncResult<PavraGoalBookkeepingSnapshot, never>> =
  Atom.make(AsyncResult.initial());
const noRoutines: readonly PavraRoutine[] = [];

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

export function resultKindIcon(kind: PavraWorkResult["kind"]): AppSymbolName {
  switch (kind) {
    case "report":
      return "server.rack";
    case "message":
      return "text.bubble";
    case "image":
      return "photo";
    case "data":
      return "internaldrive";
    case "document":
      return "doc.text";
  }
}

export function AssistantGoalDetailSheet({
  session,
  goalId,
  tasksSupported,
  onSelectGoal,
  onClose,
}: {
  readonly session: AssistantSession;
  readonly goalId: string;
  readonly tasksSupported: boolean;
  readonly onSelectGoal: (id: string) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
  const aCopy = pavraActivityCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const workCopy = pavraWorkCopy(m);
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();
  const registry = useContext(RegistryContext);
  const canUpdateWorkspace = useAtomValue(
    projectEnvironment.pavraUpdateWorkspace.permissionAtom(session.threadRef.environmentId),
  );
  const canUpdateRoutine = useAtomValue(
    projectEnvironment.pavraUpdateRoutine.permissionAtom(session.threadRef.environmentId),
  );
  const routinesEnabled =
    session.routinesSupported === true && typeof session.openWork === "function";
  const routinesProgress = useAtomValue(
    routinesEnabled ? projectEnvironment.pavraRoutinesAtom(session.threadRef) : idleRoutinesAtom,
  );
  const routinesSnapshot =
    routinesEnabled && routinesProgress._tag === "Success"
      ? matchingRoutinesSnapshot(routinesProgress.value, session.threadRef.threadId)
      : null;
  const updateRoutineCommand = useAtomCommand(projectEnvironment.pavraUpdateRoutine, {
    reportFailure: false,
  });
  const bookkeepingEnabled = session.goalBookkeepingSupported === true;
  const bookkeepingProgress = useAtomValue(
    bookkeepingEnabled
      ? projectEnvironment.pavraGoalBookkeepingAtom(session.threadRef)
      : idleBookkeepingAtom,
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
  const tasksAtom = tasksSupported
    ? projectEnvironment.pavraTasksAtom(session.threadRef)
    : noTasksAtom;
  const tasksProgress = useAtomValue(tasksAtom);
  const tasks = tasksSupported && tasksProgress._tag === "Success" ? tasksProgress.value : noTasks;

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [studyingGoal, setStudyingGoal] = useState(false);
  const [localBookkeeping, setLocalBookkeeping] = useState<PavraGoalBookkeepingEntry | null>(null);
  const [decidingSuggestionId, setDecidingSuggestionId] = useState<string | null>(null);
  const [watchDraft, setWatchDraft] = useState<WatchScheduleDraft | null>(null);
  const [stopConfirmBase, setStopConfirmBase] = useState<string | null>(null);
  const [checksLimit, setChecksLimit] = useState(5);
  const [eventsLimit, setEventsLimit] = useState(8);
  const [prevGoalId, setPrevGoalId] = useState(goalId);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after closing the goal detail sheet.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const nowMs = useNowMinuteMs(watchDraft !== null);
  if (prevGoalId !== goalId) {
    setPrevGoalId(goalId);
    setWatchDraft(null);
    setStopConfirmBase(null);
    setChecksLimit(5);
    setEventsLimit(8);
  }
  const goal = session.workspace.goals.find((item) => item.id === goalId) ?? null;
  if (!goal) return null;

  const tracking = goalTrackingFor(session, goal.id);
  const { watch, latest, checks, results, links, events, children, canChange } = tracking;
  const briefing = buildGoalProgressSummary({ goal, tracking, tasks });
  const archived = session.workspace.chats.some(
    (row) => row.threadId === session.threadRef.threadId && row.archived,
  );
  const linkedRoutines = routinesSnapshot
    ? sortRoutines(routinesSnapshot.items.filter((routine) => routine.goalId === goal.id))
    : noRoutines;
  const streamBookkeeping =
    bookkeepingSnapshot?.entries.find((entry) => entry.goalId === goal.id) ?? null;
  const aiBookkeeping =
    streamBookkeeping ?? (localBookkeeping?.goalId === goal.id ? localBookkeeping : null);
  const visibleSuggestions = (aiBookkeeping?.suggestions ?? []).filter(
    (s) => s.status !== "dismissed",
  );

  const runStudyGoalNow = async () => {
    if (!bookkeepingEnabled || !canStudyGoal || archived || goal.completed || studyingGoal) return;
    setStudyingGoal(true);
    const outcome = await studyGoalCommand({
      environmentId: session.threadRef.environmentId,
      input: { threadId: session.threadRef.threadId, goalId: goal.id },
    }).catch(() => null);
    if (!mounted.current) return;
    setStudyingGoal(false);
    if (outcome?._tag === "Success") {
      setLocalBookkeeping(outcome.value);
    } else {
      Dialog.alert(pCopy.goalStudyFailed);
    }
  };

  const openSuggestionResult = (ref: NonNullable<PavraGoalSuggestion["resultRef"]>) => {
    if (ref.kind === "side_chat") {
      onClose();
      session.openChat(ref.threadId);
    } else if (ref.kind === "subgoal") {
      onSelectGoal(ref.goalId);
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
    }).catch(() => null);
    if (!mounted.current) return;
    setDecidingSuggestionId(null);
    if (outcome?._tag !== "Success") {
      Dialog.alert(wCopy.saveError);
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
            ? { ...item, status: res.status, ...(resultRef ? { resultRef } : {}) }
            : item,
        ),
      });
    }
    if (res.status === "accepted") {
      if (res.threadId !== undefined) {
        onClose();
        session.openChat(res.threadId);
      } else if (res.goalId !== undefined) {
        onSelectGoal(res.goalId);
      } else if (res.proposalId !== undefined && session.openWork) {
        onClose();
        session.openWork({ text: "", proposalId: res.proposalId });
      }
    }
  };
  const hasResults = session.workspace.results?.threadId === session.threadRef.threadId;
  const canMutateWatch = canChange && canUpdateWorkspace && !archived;
  const parentGoal = goal.parentId
    ? (session.workspace.goals.find((item) => item.id === goal.parentId) ?? null)
    : null;
  const space = session.workspace.spaces.find((item) => item.id === goal.spaceId) ?? null;
  const reminder = reminderLabel(goal, wCopy, locale);
  const doneChildren = children.filter((child) => child.completed).length;
  const toggleLocked = goal.parentId
    ? parentGoal?.completed === true
    : children.length > 0 && doneChildren !== children.length;
  const lockReason = toggleLocked
    ? goal.parentId
      ? wCopy.reopenParent
      : wCopy.finishChildren
    : null;
  const linkedTaskIds = new Set(links.map((item) => item.taskId));
  const unlinkedTasks =
    tasksSupported && !archived ? tasks.filter((task) => !linkedTaskIds.has(task.id)) : noTasks;

  const watchConflict = watchDraft !== null && hasWatchConflict(watchDraft.baseSignature, watch);
  const stopConflict = stopConfirmBase !== null && hasWatchConflict(stopConfirmBase, watch);
  const invalidWatchTime = watchDraft !== null && !validGoalTime(watchDraft.schedule, nowMs);
  const busy = busyKey !== null;

  const hasPermissionNow = () =>
    registry.get(
      projectEnvironment.pavraUpdateWorkspace.permissionAtom(session.threadRef.environmentId),
    );

  const runWorkspaceChange = async (
    key: string,
    change: PavraWorkspaceChange,
  ): Promise<boolean> => {
    if (inFlight.current || !hasPermissionNow()) return false;
    inFlight.current = true;
    setBusyKey(key);
    let ok = false;
    try {
      ok = await session.save(change);
    } catch {
      ok = false;
    }
    inFlight.current = false;
    if (mounted.current) setBusyKey(null);
    return mounted.current && ok;
  };

  const runWatchControl = async (
    response: "pause" | "resume" | "stop" | "check" | "acknowledge",
  ) => {
    if (!canMutateWatch) return;
    if (response !== "check" && !watch) return;
    if (response === "stop" && stopConflict) return;
    const ok = await runWorkspaceChange(`watch:${response}`, {
      action: "controlGoalWatch",
      goalId: goal.id,
      response,
    });
    if (ok && response === "stop") {
      setStopConfirmBase(null);
      setWatchDraft(null);
    }
  };

  const saveWatchSchedule = async () => {
    if (!watchDraft || !canMutateWatch || watchConflict || invalidWatchTime) return;
    const ok = await runWorkspaceChange("watch:save", {
      action: "setGoalWatch",
      goalId: goal.id,
      schedule: watchDraft.schedule,
      staleDays: watchDraft.staleDays,
    });
    if (ok) setWatchDraft(null);
  };

  const unlinkResult = async (resultId: string) => {
    if (archived) return;
    await runWorkspaceChange(`unlink-result:${resultId}`, {
      action: "linkResult",
      id: resultId,
      goalId: null,
    });
  };

  const runRoutineControl = async (
    routine: PavraRoutine,
    action: "runNow" | "pause" | "resume",
  ) => {
    if (inFlight.current || !routinesSnapshot || !canUpdateRoutine || archived) return;
    if (action === "runNow" && (routine.paused || session.museSupported !== true)) return;
    inFlight.current = true;
    setBusyKey(`routine:${routine.id}:${action}`);
    const outcome = await updateRoutineCommand({
      environmentId: session.threadRef.environmentId,
      input: {
        threadId: session.threadRef.threadId,
        revision: routinesSnapshot.revision,
        change: { action, id: routine.id },
      },
    }).catch(() => null);
    inFlight.current = false;
    if (mounted.current) {
      setBusyKey(null);
      if (outcome?._tag !== "Success") {
        Dialog.alert(workCopy.error);
      }
    }
  };

  const nextScheduleInfo = watch
    ? formatProposalSchedule(
        { ...watch.schedule, startAt: watch.nextAt },
        wCopy[watch.schedule.repeat],
        locale,
      )
    : null;
  const CheckIcon = goal.completed ? IconCheckbox : IconSquare;

  return (
    <Sheet title={tCopy.detail} dismissDisabled={busy} onClose={onClose}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 18,
          paddingTop: 14,
          paddingBottom: 28,
          gap: 16,
        }}
      >
        {parentGoal ? (
          <Button
            size="compact"
            tone="text"
            icon="arrow.left"
            label={parentGoal.title}
            disabled={busy}
            onPress={() => onSelectGoal(parentGoal.id)}
          />
        ) : null}

        {watch?.alertAt ? (
          <View
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="gap-2.5 rounded-2xl bg-warning px-3.5 py-3"
          >
            <View className="flex-row items-start gap-2.5">
              <View className="pt-0.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={17}
                  tintColorClassName="accent-warning-foreground"
                />
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="font-t3-semibold text-sm text-warning-foreground">
                  {tCopy.watchDue}
                </Text>
                <Text className="text-xs leading-relaxed text-warning-foreground">
                  {latest ? `${tCopy[latest.progress]} · ${format(latest.at)}` : tCopy.alerts}
                </Text>
              </View>
            </View>
            {canMutateWatch ? (
              <View className="flex-row flex-wrap justify-end gap-2">
                <Button
                  size="compact"
                  tone="contrast"
                  label={tCopy.read}
                  disabled={busy}
                  loading={busyKey === "watch:acknowledge"}
                  onPress={() => void runWatchControl("acknowledge")}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {archived ? (
          <View
            accessibilityRole="alert"
            className="flex-row items-start gap-2.5 rounded-2xl bg-subtle px-3.5 py-2.5"
          >
            <View className="pt-0.5">
              <SymbolView
                name="archivebox"
                size={15}
                tintColorClassName="accent-foreground-secondary"
              />
            </View>
            <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
              {tCopy.archived}
            </Text>
          </View>
        ) : null}

        {/* Deterministic Goal Progress Summary Card (0 LLM calls) */}
        {briefing.verdict === "unchecked" &&
        briefing.subgoals.total === 0 &&
        !briefing.upcomingReminderAt &&
        !reminder &&
        briefing.linkedTasks.total === 0 ? (
          <View
            className="flex-row items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <Text className="text-xs font-t3-medium text-foreground-secondary">
              {pCopy.goalBriefingTitle}
            </Text>
            <Text className="text-xs text-foreground-muted">{pCopy.goalBriefingEmptyQuiet}</Text>
          </View>
        ) : (
          <View
            className="gap-2.5 rounded-2xl border p-3.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <View className="flex-row items-center justify-between gap-2">
              <Text className="font-t3-semibold text-sm text-foreground">
                {pCopy.goalBriefingTitle}
              </Text>
              {briefing.verdict === "completed" ? (
                <Text className="text-xs font-t3-medium text-foreground-secondary">
                  {pCopy.goalBriefingCompleted}
                </Text>
              ) : briefing.verdict === "unchecked" ? (
                <Text className="text-xs text-foreground-muted">{pCopy.goalBriefingUnchecked}</Text>
              ) : (
                <GoalProgressBadge progress={briefing.verdict} />
              )}
            </View>
            <View className="flex-row gap-2">
              <View className="min-w-0 flex-1 rounded-xl bg-subtle px-2.5 py-2">
                <Text className="text-2xs text-foreground-muted">{pCopy.goalBriefingSubgoals}</Text>
                <Text className="mt-0.5 font-t3-semibold text-xs tabular-nums text-foreground">
                  {briefing.subgoals.total > 0
                    ? `${briefing.subgoals.done} / ${briefing.subgoals.total} (${briefing.subgoals.percent}%)`
                    : "0 / 0"}
                </Text>
              </View>
              <View className="min-w-0 flex-1 rounded-xl bg-subtle px-2.5 py-2">
                <Text className="text-2xs text-foreground-muted">
                  {pCopy.goalBriefingNextReminder}
                </Text>
                <Text numberOfLines={1} className="mt-0.5 font-t3-medium text-xs text-foreground">
                  {briefing.upcomingReminderAt
                    ? format(briefing.upcomingReminderAt)
                    : (reminder ?? pCopy.goalBriefingNoReminder)}
                </Text>
              </View>
            </View>
            {briefing.evidence.length > 0 ? (
              <Text className="text-xs text-foreground-secondary">
                {pCopy.goalBriefingLatestCheck}
                {briefing.checkedAt ? ` (${format(briefing.checkedAt)})` : ""}:{" "}
                {briefing.evidence
                  .map((ev) =>
                    ev.kind === "children"
                      ? `${tCopy.children} ${ev.completed}/${ev.total}`
                      : ev.count !== undefined
                        ? `${tCopy[ev.kind]} ${ev.count}`
                        : tCopy[ev.kind],
                  )
                  .join(" · ")}
              </Text>
            ) : null}
            <View className="gap-1 border-t border-border-subtle pt-2">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text className="text-2xs font-t3-medium text-foreground-muted">
                  {pCopy.goalBriefingLinkedWorkers} ({briefing.linkedTasks.total})
                </Text>
                {briefing.linkedTasks.total > 0 ? (
                  <Text className="text-2xs text-foreground-muted tabular-nums">
                    {briefing.linkedTasks.active} {pCopy.goalBriefingActiveTasks} ·{" "}
                    {briefing.linkedTasks.completed} {pCopy.goalBriefingDoneTasks}
                    {briefing.linkedTasks.waiting > 0
                      ? ` · ${briefing.linkedTasks.waiting} ${pCopy.goalBriefingWaitingTasks}`
                      : ""}
                    {briefing.linkedTasks.failed > 0
                      ? ` · ${briefing.linkedTasks.failed} ${pCopy.goalBriefingFailedTasks}`
                      : ""}
                  </Text>
                ) : null}
              </View>
              {briefing.linkedTasks.recent.length === 0 ? (
                <Text className="text-xs text-foreground-muted">{pCopy.goalBriefingNoTasks}</Text>
              ) : (
                briefing.linkedTasks.recent.map((task) => (
                  <View
                    key={task.id}
                    className="flex-row items-center justify-between gap-2 py-0.5"
                  >
                    <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
                      {task.workerName ? `${task.workerName} · ` : ""}
                      {task.title}
                    </Text>
                    <Text className="shrink-0 text-2xs text-foreground-muted">
                      {pavraTaskStatusLabel(task.status, m)}
                    </Text>
                  </View>
                ))
              )}
            </View>
          </View>
        )}

        {/* Phase 2B Autonomous AI Goal Briefing & Actionable Suggestions (gated on pavraGoalBookkeeping) */}
        {bookkeepingEnabled ? (
          <View
            className="gap-2.5 rounded-2xl border p-3.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                <SymbolView name="star" size={14} tintColorClassName="accent-primary-text" />
                <Text className="font-t3-semibold text-sm text-foreground">
                  {pCopy.goalAiBriefingTitle}
                </Text>
              </View>
              {!goal.completed && !archived && canStudyGoal ? (
                <Button
                  size="compact"
                  tone="secondary"
                  label={studyingGoal ? pCopy.goalStudying : pCopy.goalStudyNow}
                  loading={studyingGoal}
                  disabled={studyingGoal || busy}
                  onPress={() => void runStudyGoalNow()}
                />
              ) : null}
            </View>
            {aiBookkeeping?.lastStudiedAt ? (
              <Text className="text-2xs text-foreground-muted">
                {format(aiBookkeeping.lastStudiedAt)}
              </Text>
            ) : null}
            <Text className="text-xs leading-relaxed text-foreground-secondary">
              {aiBookkeeping?.briefingSummary || pCopy.goalAiBriefingEmpty}
            </Text>

            {aiBookkeeping && aiBookkeeping.updates.length > 0 ? (
              <View className="gap-1.5 border-t border-border-subtle pt-2">
                <Text className="text-2xs font-t3-medium text-foreground-muted">
                  {pCopy.goalRecentUpdates}
                </Text>
                {aiBookkeeping.updates.slice(0, 4).map((upd) => (
                  <View
                    key={`${upd.at}:${upd.summary}`}
                    className="gap-0.5 rounded-xl bg-subtle px-2.5 py-2"
                  >
                    <Text className="text-xs text-foreground">{upd.summary}</Text>
                    <Text className="text-2xs text-foreground-muted">
                      {[format(upd.at), upd.evidence].filter(Boolean).join(" · ")}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {visibleSuggestions.length > 0 ? (
              <View className="gap-2 border-t border-border-subtle pt-2">
                <Text className="text-2xs font-t3-medium text-foreground-muted">
                  {pCopy.goalSuggestionsTitle}
                </Text>
                {visibleSuggestions.map((sugg) => {
                  const isDeciding = decidingSuggestionId === sugg.suggestionId;
                  return (
                    <View
                      key={sugg.suggestionId}
                      className="gap-1.5 rounded-xl border border-border-subtle p-2.5"
                    >
                      <View className="flex-row flex-wrap items-center gap-1.5">
                        <View className="rounded-full bg-subtle px-2 py-0.5">
                          <Text className="text-2xs font-t3-medium text-foreground-secondary">
                            {goalSuggestionKindLabel(sugg.actionKind, pCopy)}
                          </Text>
                        </View>
                        {sugg.status === "accepted" ? (
                          <Text className="text-2xs font-t3-medium text-adaptive-emerald-600-400">
                            {pCopy.goalSuggestionAccepted}
                          </Text>
                        ) : null}
                      </View>
                      <Text className="font-t3-medium text-xs text-foreground">{sugg.title}</Text>
                      <Text className="text-2xs leading-relaxed text-foreground-muted">
                        {sugg.reason}
                      </Text>
                      <View className="flex-row flex-wrap justify-end gap-1.5 pt-0.5">
                        {sugg.status === "pending" && !archived && canDecideSuggestion ? (
                          <>
                            <Button
                              size="compact"
                              tone="text"
                              label={pCopy.goalSuggestionDismiss}
                              disabled={isDeciding || decidingSuggestionId !== null}
                              onPress={() => void runDecideSuggestion(sugg, "dismiss")}
                            />
                            <Button
                              size="compact"
                              tone="contrast"
                              label={pCopy.goalSuggestionAccept}
                              loading={isDeciding}
                              disabled={isDeciding || decidingSuggestionId !== null}
                              onPress={() => void runDecideSuggestion(sugg, "accept")}
                            />
                          </>
                        ) : sugg.status === "accepted" && sugg.resultRef ? (
                          <Button
                            size="compact"
                            tone="secondary"
                            label={
                              sugg.resultRef.kind === "side_chat"
                                ? pCopy.openSideChat
                                : sugg.resultRef.kind === "subgoal"
                                  ? pCopy.goalSuggestionOpenSubgoal
                                  : pCopy.goalSuggestionReviewRoutine
                            }
                            onPress={() => openSuggestionResult(sugg.resultRef!)}
                          />
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        <View
          className="gap-3 rounded-2xl border p-4"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <View className="flex-row items-start gap-2.5">
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{
                checked: goal.completed,
                disabled: toggleLocked || busy || !canUpdateWorkspace,
              }}
              accessibilityLabel={goal.title}
              accessibilityHint={lockReason ?? (goal.completed ? wCopy.reopen : wCopy.markDone)}
              disabled={toggleLocked || busy || !canUpdateWorkspace}
              onPress={() => void runWorkspaceChange("toggle", toggleGoal(goal))}
              className={cn(
                "min-h-11 w-9 items-start pt-0.5 active:opacity-60",
                toggleLocked && "opacity-40",
              )}
            >
              <CheckIcon color={theme.timestampColor} size={24} />
            </Pressable>
            <View className="min-w-0 flex-1 gap-1.5">
              <Text
                selectable
                className={cn(
                  "font-t3-semibold text-lg text-foreground",
                  goal.completed && "text-foreground-muted line-through",
                )}
              >
                {goal.title}
              </Text>
              {goal.detail ? (
                <Text selectable className="text-sm leading-relaxed text-foreground-secondary">
                  {goal.detail}
                </Text>
              ) : null}
            </View>
          </View>

          <View className="gap-2 border-t border-border-subtle pt-3">
            <View className="flex-row flex-wrap items-center gap-2">
              <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1">
                <SymbolView
                  name={goal.suggested ? "star" : "person.crop.circle"}
                  size={12}
                  tintColorClassName="accent-foreground-secondary"
                />
                <Text className="font-t3-medium text-xs text-foreground-secondary">
                  {goal.suggested ? tCopy.suggested : tCopy.user}
                </Text>
              </View>
              {space ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${wCopy.spaces} · ${space.title}`}
                  onPress={() => session.openSpace(space.id)}
                  className="min-h-8 max-w-full flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 active:opacity-60"
                >
                  <SymbolView
                    name="folder"
                    size={12}
                    tintColorClassName="accent-foreground-secondary"
                  />
                  <Text numberOfLines={1} className="shrink text-xs text-foreground-secondary">
                    {space.title}
                  </Text>
                </Pressable>
              ) : (
                <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1">
                  <SymbolView
                    name="folder"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text className="text-xs text-foreground-muted">{wCopy.noSpace}</Text>
                </View>
              )}
            </View>

            {reminder ? (
              <View className="flex-row items-start gap-2">
                <View className="pt-0.5">
                  <SymbolView
                    name="bell.badge"
                    size={14}
                    tintColorClassName={
                      goal.followUp?.state === "due"
                        ? "accent-warning-foreground"
                        : "accent-foreground-muted"
                    }
                  />
                </View>
                <Text
                  className={cn(
                    "min-w-0 flex-1 text-xs leading-relaxed",
                    goal.followUp?.state === "due"
                      ? "font-t3-medium text-warning-foreground"
                      : "text-foreground-secondary",
                  )}
                >
                  {reminder}
                </Text>
              </View>
            ) : null}

            {goal.source ? (
              <Pressable
                accessibilityRole="button"
                className="min-h-10 flex-row items-center gap-1.5 self-start active:opacity-60"
                onPress={() => {
                  if (goal.source) session.openSource(goal.source, goal.detail || goal.title);
                }}
              >
                <SymbolView name="info.circle" size={14} tintColorClassName="accent-primary-text" />
                <Text className="font-t3-medium text-xs text-primary-text">{wCopy.source}</Text>
              </Pressable>
            ) : null}
          </View>

          <View className="flex-row flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
            <Button
              size="compact"
              tone="secondary"
              icon="pencil"
              label={wCopy.editGoal}
              disabled={busy}
              onPress={() => {
                Keyboard.dismiss();
                session.edit({ type: "goal", goal });
              }}
            />
            {session.workspace.goalTracking && !goal.completed && !goal.parentId ? (
              <Button
                size="compact"
                tone="secondary"
                icon="plus"
                label={wCopy.newSubgoal}
                disabled={busy}
                onPress={() => {
                  Keyboard.dismiss();
                  session.edit({ type: "goal", parent: goal });
                }}
              />
            ) : null}
            {session.draft ? (
              <Button
                size="compact"
                tone="text"
                icon="bubble.left"
                label={wCopy.discuss}
                disabled={busy}
                onPress={() => {
                  void applyGoalAction(session, goal, "discuss", wCopy);
                }}
              />
            ) : null}
          </View>
        </View>

        <View
          className="gap-3 rounded-2xl border p-4"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text accessibilityRole="header" className="font-t3-semibold text-base text-foreground">
              {tCopy.checks}
            </Text>
            {latest ? <GoalProgressBadge progress={latest.progress} /> : null}
          </View>

          {latest ? (
            <View className="gap-2 rounded-xl border border-border-subtle p-3">
              <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                <Text className="text-xs font-t3-medium text-foreground-secondary">
                  {`${tCopy.latest} · ${format(latest.at)}`}
                </Text>
                <Text className="text-2xs text-foreground-muted">
                  {latest.scheduledFor ? tCopy.scheduled : tCopy.manual}
                </Text>
              </View>
              <CheckEvidenceList check={latest} />
            </View>
          ) : (
            <View className="gap-1">
              <Text className="text-sm text-foreground-secondary">{tCopy.noCheck}</Text>
            </View>
          )}

          {watch && nextScheduleInfo ? (
            <View className="gap-1 border-t border-border-subtle pt-3">
              <Text className="font-t3-medium text-sm text-foreground">
                {watch.paused
                  ? tCopy.inactive
                  : `${tCopy.next} · ${nextScheduleInfo.repeatLabel} · ${nextScheduleInfo.formattedTime}`}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {`${watch.schedule.timeZone} · ${tCopy.staleDays}: ${staleDaysLabel(watch.staleDays, tCopy)}`}
              </Text>
              {watch.paused ? (
                <Text className="text-xs leading-relaxed text-foreground-secondary">
                  {tCopy.pauseHint}
                </Text>
              ) : null}
            </View>
          ) : null}

          <Text className="text-xs leading-relaxed text-foreground-muted">{tCopy.checkHint}</Text>

          {watchDraft ? (
            <View className="gap-3 border-t border-border-subtle pt-3">
              <GoalScheduleEditor
                goal={null}
                schedule={watchDraft.schedule}
                onChange={(next) => {
                  if (next) setWatchDraft({ ...watchDraft, schedule: next });
                }}
                invalid={invalidWatchTime}
                repeats={WATCH_REPEATS}
                embedded
                timeLabel={tCopy.next}
              />
              <View className="gap-2">
                <Text className="font-t3-medium text-sm text-foreground">{tCopy.staleDays}</Text>
                <View className="flex-row flex-wrap gap-2">
                  {WATCH_STALE_DAYS.map((days) => {
                    const selected = watchDraft.staleDays === days;
                    return (
                      <Pressable
                        key={days}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: busy }}
                        disabled={busy}
                        onPress={() => setWatchDraft({ ...watchDraft, staleDays: days })}
                        className={cn(
                          "min-h-11 min-w-16 items-center justify-center rounded-full px-3.5 active:opacity-70",
                          selected ? "bg-foreground" : "bg-subtle",
                        )}
                      >
                        <Text
                          className={cn(
                            "text-sm",
                            selected ? "font-t3-medium text-screen" : "text-foreground",
                          )}
                        >
                          {staleDaysLabel(days, tCopy)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              {watchConflict ? (
                <View className="flex-row flex-wrap items-center gap-2 rounded-xl bg-warning px-3 py-2.5">
                  <Text
                    accessibilityRole="alert"
                    className="min-w-0 flex-1 text-xs leading-relaxed text-warning-foreground"
                  >
                    {tCopy.conflict}
                  </Text>
                  <Button
                    size="compact"
                    label={wCopy.reload}
                    disabled={busy}
                    onPress={() => setWatchDraft(createWatchDraft(watch, Date.now()))}
                  />
                </View>
              ) : null}
              <View className="flex-row flex-wrap justify-end gap-2">
                <Button
                  size="compact"
                  tone="secondary"
                  label={wCopy.cancel}
                  disabled={busy}
                  onPress={() => setWatchDraft(null)}
                />
                <Button
                  size="compact"
                  tone="contrast"
                  label={tCopy.save}
                  loading={busyKey === "watch:save"}
                  disabled={busy || !canMutateWatch || watchConflict || invalidWatchTime}
                  onPress={() => void saveWatchSchedule()}
                />
              </View>
            </View>
          ) : stopConfirmBase !== null ? (
            <View className="gap-3 border-t border-border-subtle pt-3">
              <Text className="text-sm leading-relaxed text-foreground">{tCopy.stopHint}</Text>
              {stopConflict ? (
                <View className="flex-row flex-wrap items-center gap-2 rounded-xl bg-warning px-3 py-2.5">
                  <Text
                    accessibilityRole="alert"
                    className="min-w-0 flex-1 text-xs leading-relaxed text-warning-foreground"
                  >
                    {tCopy.conflict}
                  </Text>
                  <Button
                    size="compact"
                    label={wCopy.reload}
                    disabled={busy}
                    onPress={() => setStopConfirmBase(watch ? watchSignature(watch) : null)}
                  />
                </View>
              ) : null}
              <View className="flex-row flex-wrap justify-end gap-2">
                <Button
                  size="compact"
                  tone="secondary"
                  label={wCopy.cancel}
                  disabled={busy}
                  onPress={() => setStopConfirmBase(null)}
                />
                <Button
                  size="compact"
                  tone="danger"
                  label={tCopy.stop}
                  loading={busyKey === "watch:stop"}
                  disabled={busy || !canMutateWatch || !watch || stopConflict}
                  onPress={() => void runWatchControl("stop")}
                />
              </View>
            </View>
          ) : canMutateWatch ? (
            <View className="flex-row flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
              <Button
                size="compact"
                tone="contrast"
                icon="arrow.clockwise"
                label={tCopy.checkNow}
                loading={busyKey === "watch:check"}
                disabled={busy}
                onPress={() => void runWatchControl("check")}
              />
              <Button
                size="compact"
                tone="secondary"
                icon="calendar.badge.clock"
                label={watch ? tCopy.adjust : tCopy.start}
                disabled={busy}
                onPress={() => {
                  Keyboard.dismiss();
                  setStopConfirmBase(null);
                  setWatchDraft(createWatchDraft(watch, Date.now()));
                }}
              />
              {watch ? (
                <Menu
                  accessibilityLabel={tCopy.checks + " · " + goal.title}
                  title={tCopy.checks}
                  actions={[
                    {
                      id: watch.paused ? "resume" : "pause",
                      title: watch.paused ? tCopy.resume : tCopy.pause,
                    },
                    { id: "stop", title: tCopy.stop },
                  ]}
                  onPressAction={({ nativeEvent: { event } }) => {
                    if (busy) return;
                    if (event === "stop") {
                      setWatchDraft(null);
                      setStopConfirmBase(watchSignature(watch));
                    } else if (event === "pause" || event === "resume") {
                      void runWatchControl(event);
                    }
                  }}
                >
                  <View className="h-11 w-11 items-center justify-center">
                    <SymbolView
                      name="ellipsis"
                      size={20}
                      tintColorClassName="accent-foreground-secondary"
                    />
                  </View>
                </Menu>
              ) : null}
            </View>
          ) : null}
        </View>

        {checks.length > 0 ? (
          <GoalChecksHistorySection
            checks={checks}
            checksLimit={checksLimit}
            onLoadMore={() => setChecksLimit(checksLimit + 10)}
            format={format}
            locale={locale}
          />
        ) : null}

        {children.length > 0 ? (
          <View className="gap-2">
            <DetailSectionHeader
              title={tCopy.children}
              badge={`${doneChildren} / ${children.length}`}
            />
            <View className="h-1.5 overflow-hidden rounded-full bg-subtle">
              <View
                className="h-full rounded-full bg-adaptive-emerald-600-400"
                style={{ width: `${Math.round((doneChildren / children.length) * 100)}%` }}
              />
            </View>
            {children.map((child) => (
              <SubgoalDetailRow
                key={child.id}
                session={session}
                child={child}
                onPress={() => onSelectGoal(child.id)}
              />
            ))}
          </View>
        ) : null}

        {routinesEnabled ? (
          <View className="gap-2.5">
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <DetailSectionHeader
                title={workCopy.linkedRoutinesTitle}
                count={linkedRoutines.length}
              />
              {canUpdateRoutine &&
              !archived &&
              !goal.completed &&
              session.museSupported === true ? (
                <Button
                  size="compact"
                  tone="secondary"
                  icon="plus"
                  label={workCopy.addRecurringTask}
                  disabled={busy}
                  onPress={() => {
                    Keyboard.dismiss();
                    onClose();
                    session.openWork?.({ text: "", repeat: "daily", goalId: goal.id });
                  }}
                />
              ) : null}
            </View>
            {linkedRoutines.length === 0 ? (
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {workCopy.noLinkedRoutines}
              </Text>
            ) : (
              linkedRoutines.map((routine) => {
                const scheduleInfo = formatRoutineSchedule(
                  routine.schedule,
                  workCopy[routine.schedule.repeat],
                  locale,
                  routine.nextAt,
                );
                const latestRun = routine.runs[0] ?? null;
                const autonomyLabel = routineAutonomyLabel(routine.autonomy, workCopy);
                return (
                  <View
                    key={routine.id}
                    className="gap-2.5 rounded-2xl border p-3.5"
                    style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={routine.text}
                      disabled={busy}
                      onPress={() => {
                        Keyboard.dismiss();
                        onClose();
                        session.openWork?.({ text: "", routineId: routine.id });
                      }}
                      className="gap-1 active:opacity-70"
                    >
                      <Text numberOfLines={2} className="font-t3-medium text-sm text-foreground">
                        {routine.text}
                      </Text>
                      <View className="flex-row flex-wrap items-center gap-1.5">
                        <Text numberOfLines={1} className="text-xs text-foreground-secondary">
                          {routine.machineName}
                        </Text>
                        <Text className="text-xs text-foreground-muted">
                          {routine.paused
                            ? workCopy.paused
                            : `${scheduleInfo.repeatLabel} · ${scheduleInfo.formattedTime}`}
                        </Text>
                        {session.proactiveOutreachSupported === true ? (
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text className="font-t3-medium text-2xs text-foreground-secondary">
                              {routineReportModeLabel(routine.reportMode, workCopy)}
                            </Text>
                          </View>
                        ) : null}
                        {autonomyLabel ? (
                          <View className="rounded-full bg-subtle px-2 py-0.5">
                            <Text className="font-t3-medium text-2xs text-foreground-secondary">
                              {autonomyLabel}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      {latestRun ? (
                        <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                          <RoutineOutcomeBadge outcome={latestRun.outcome} />
                          <Text className="text-2xs text-foreground-muted tabular-nums">
                            {format(latestRun.at)}
                          </Text>
                        </View>
                      ) : null}
                    </Pressable>
                    {canUpdateRoutine && !archived ? (
                      <View className="flex-row flex-wrap items-center gap-2">
                        {session.museSupported === true && !routine.paused ? (
                          <Button
                            size="compact"
                            tone="secondary"
                            icon="play.fill"
                            label={pCopy.routineRunNow}
                            loading={busyKey === `routine:${routine.id}:runNow`}
                            disabled={busy}
                            onPress={() => void runRoutineControl(routine, "runNow")}
                          />
                        ) : null}
                        <Button
                          size="compact"
                          tone="secondary"
                          icon={routine.paused ? "play" : "pause"}
                          label={routine.paused ? workCopy.resume : workCopy.pause}
                          loading={
                            busyKey ===
                            `routine:${routine.id}:${routine.paused ? "resume" : "pause"}`
                          }
                          disabled={busy}
                          onPress={() =>
                            void runRoutineControl(routine, routine.paused ? "resume" : "pause")
                          }
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        ) : null}

        {tasksSupported && (links.length > 0 || unlinkedTasks.length > 0) ? (
          <View className="gap-2">
            <DetailSectionHeader title={aCopy.linked} count={links.length} />
            {links.map((link) => {
              const live = tasks.find((item) => item.id === link.taskId);
              return (
                <View
                  key={link.taskId}
                  className="flex-row items-center gap-1 border-b border-border-subtle py-1.5"
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={[
                      link.title,
                      live ? pavraTaskStatusLabel(live.status, m) : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                    onPress={() =>
                      session.openSource({ kind: "task", taskId: link.taskId }, link.title)
                    }
                    className="min-h-11 min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-1 py-1 active:opacity-60"
                  >
                    <SymbolView
                      name="server.rack"
                      size={15}
                      tintColorClassName="accent-foreground-muted"
                    />
                    <Text numberOfLines={2} className="min-w-0 shrink text-sm text-foreground">
                      {link.title}
                    </Text>
                    {live ? (
                      <PavraTaskStatusBadge
                        status={live.status}
                        label={pavraTaskStatusLabel(live.status, m)}
                      />
                    ) : null}
                  </Pressable>
                  {!archived && canUpdateWorkspace ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${aCopy.actions.unlinkTask} · ${link.title}`}
                      accessibilityState={{ disabled: busy }}
                      disabled={busy}
                      hitSlop={4}
                      onPress={() =>
                        void runWorkspaceChange(`unlink-task:${link.taskId}`, {
                          action: "goalTask",
                          goalId: goal.id,
                          taskId: link.taskId,
                          linked: false,
                        })
                      }
                      className={cn(
                        "h-11 w-11 items-center justify-center active:opacity-60",
                        busy && "opacity-40",
                      )}
                    >
                      <SymbolView
                        name="xmark"
                        size={15}
                        tintColorClassName="accent-foreground-muted"
                      />
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
            {unlinkedTasks.length > 0 && canUpdateWorkspace ? (
              <Menu
                accessibilityLabel={aCopy.actions.linkTask}
                title={aCopy.actions.linkTask}
                actions={unlinkedTasks.map((task) => ({ id: task.id, title: task.title }))}
                onPressAction={({ nativeEvent: { event } }) => {
                  if (unlinkedTasks.some((task) => task.id === event)) {
                    void runWorkspaceChange(`link-task:${event}`, {
                      action: "goalTask",
                      goalId: goal.id,
                      taskId: event,
                      linked: true,
                    });
                  }
                }}
              >
                <View
                  className={cn(
                    "min-h-11 flex-row items-center gap-2 py-1 active:opacity-60",
                    busy && "opacity-40",
                  )}
                >
                  <SymbolView name="link" size={16} tintColorClassName="accent-primary-text" />
                  <Text className="min-w-0 flex-1 font-t3-medium text-sm text-primary-text">
                    {aCopy.actions.linkTask}
                  </Text>
                </View>
              </Menu>
            ) : null}
            <Text className="text-xs leading-relaxed text-foreground-muted">{aCopy.linkHint}</Text>
          </View>
        ) : null}

        {hasResults && results.length > 0 ? (
          <View className="gap-2">
            <DetailSectionHeader title={tCopy.results} count={results.length} />
            <Text className="text-xs leading-relaxed text-foreground-muted">
              {tCopy.privateHint}
            </Text>
            {results.map((result) => (
              <View
                key={result.id}
                className="gap-2 rounded-2xl border p-3.5"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${tCopy[result.kind]}, ${result.title}`}
                  accessibilityHint={tCopy.open}
                  onPress={() => session.openSource(result.source, result.title)}
                  className="gap-1 active:opacity-70"
                >
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name={resultKindIcon(result.kind)}
                        size={14}
                        tintColorClassName="accent-foreground-secondary"
                      />
                      <Text className="font-t3-medium text-xs text-foreground-secondary">
                        {tCopy[result.kind]}
                      </Text>
                    </View>
                    <Text className="text-2xs text-foreground-muted tabular-nums">
                      {format(result.updatedAt)}
                    </Text>
                  </View>
                  <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
                    {result.title}
                  </Text>
                  {result.preview ? (
                    <Text numberOfLines={2} className="text-sm text-foreground-secondary">
                      {result.preview}
                    </Text>
                  ) : null}
                </Pressable>
                <View className="flex-row flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="compact"
                    tone="secondary"
                    icon="arrow.up.right"
                    label={tCopy.open}
                    disabled={busy}
                    onPress={() => session.openSource(result.source, result.title)}
                  />
                  {session.draft ? (
                    <Button
                      size="compact"
                      tone="text"
                      icon="bubble.left"
                      label={tCopy.discuss}
                      disabled={busy}
                      onPress={() =>
                        session.draft?.(formatResultDiscussionDraft(wCopy.discussPrompt, result))
                      }
                    />
                  ) : null}
                  {!archived && canUpdateWorkspace ? (
                    <Button
                      size="compact"
                      tone="text"
                      icon="xmark"
                      label={tCopy.unlink}
                      loading={busyKey === `unlink-result:${result.id}`}
                      disabled={busy}
                      onPress={() => void unlinkResult(result.id)}
                    />
                  ) : null}
                </View>
              </View>
            ))}
          </View>
        ) : null}

        {events.length > 0 ? (
          <View className="gap-1">
            <DetailSectionHeader title={tCopy.goalUpdates} count={events.length} />
            {events.slice(0, eventsLimit).map((event) => {
              const icon = goalEventIcon(event.action);
              const taskTitle =
                tasksSupported && event.taskId
                  ? (links.find((item) => item.taskId === event.taskId)?.title ??
                    tasks.find((item) => item.id === event.taskId)?.title ??
                    null)
                  : null;
              return (
                <View
                  key={`${event.revision}:${event.action}:${event.taskId ?? ""}`}
                  className="flex-row items-start gap-3 border-b border-border-subtle py-2.5"
                >
                  <View className="pt-0.5">
                    <SymbolView name={icon.name} size={17} tintColorClassName={icon.tint} />
                  </View>
                  <View className="min-w-0 flex-1 gap-0.5">
                    <View className="flex-row flex-wrap items-baseline justify-between gap-2">
                      <Text className="min-w-0 shrink font-t3-medium text-sm text-foreground">
                        {aCopy.events[event.action]}
                      </Text>
                      <Text className="text-2xs text-foreground-muted tabular-nums">
                        {format(event.at)}
                      </Text>
                    </View>
                    {taskTitle ? (
                      <Text numberOfLines={1} className="text-xs text-foreground-muted">
                        {taskTitle}
                      </Text>
                    ) : null}
                  </View>
                </View>
              );
            })}
            {events.length > eventsLimit ? (
              <Button
                tone="text"
                label={tCopy.more}
                onPress={() => setEventsLimit(eventsLimit + 12)}
              />
            ) : null}
          </View>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

function DetailSectionHeader({
  title,
  count,
  badge,
}: {
  readonly title: string;
  readonly count?: number;
  readonly badge?: string;
}) {
  return (
    <View className="flex-row items-center gap-2 pb-1">
      <Text
        accessibilityRole="header"
        className="font-t3-semibold text-sm text-foreground-secondary"
      >
        {title}
      </Text>
      {badge !== undefined ? (
        <Text className="text-xs text-foreground-muted tabular-nums">{badge}</Text>
      ) : count !== undefined ? (
        <Text className="text-xs text-foreground-muted tabular-nums">{count}</Text>
      ) : null}
    </View>
  );
}

function CheckEvidenceList({ check }: { readonly check: PavraGoalCheck }) {
  const tCopy = pavraTrackingCopy(useMessages());
  const evidence = goalCheckEvidence(check);
  const issues = hasGoalCheckIssues(check);

  return (
    <View className="gap-1.5">
      {evidence.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5">
          {evidence.map((item) => {
            const label =
              item.kind === "children"
                ? `${tCopy.children} ${item.completed}/${item.total}`
                : item.kind === "due"
                  ? tCopy.due
                  : `${tCopy[item.kind]} · ${item.count}`;
            return (
              <View
                key={item.kind}
                className={cn(
                  "rounded-full px-2.5 py-0.5",
                  item.tone === "danger"
                    ? "bg-danger"
                    : item.tone === "warning"
                      ? "bg-warning"
                      : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "font-t3-medium text-xs",
                    item.tone === "danger"
                      ? "text-danger-foreground"
                      : item.tone === "warning"
                        ? "text-warning-foreground"
                        : "text-foreground-secondary",
                  )}
                >
                  {label}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {!issues ? <Text className="text-xs text-foreground-secondary">{tCopy.noIssue}</Text> : null}
    </View>
  );
}

function SubgoalDetailRow({
  session,
  child,
  onPress,
}: {
  readonly session: AssistantSession;
  readonly child: AssistantGoal;
  readonly onPress: () => void;
}) {
  const tCopy = pavraTrackingCopy(useMessages());
  const tracking = goalTrackingFor(session, child.id);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={child.title}
      accessibilityHint={tCopy.detail}
      onPress={onPress}
      className="min-h-12 flex-row items-center gap-3 border-b border-border-subtle py-2.5 active:opacity-60"
    >
      <SymbolView
        name={child.completed ? "checkmark.circle" : "circle"}
        size={18}
        tintColorClassName={
          child.completed ? "accent-adaptive-emerald-600-400" : "accent-foreground-muted"
        }
      />
      <View className="min-w-0 flex-1 gap-1">
        <Text
          numberOfLines={2}
          className={cn(
            "text-base text-foreground",
            child.completed && "text-foreground-muted line-through",
          )}
        >
          {child.title}
        </Text>
        {child.suggested || tracking.latest ? (
          <View className="flex-row flex-wrap items-center gap-1.5">
            {tracking.latest ? <GoalProgressBadge progress={tracking.latest.progress} /> : null}
            {child.suggested ? (
              <Text className="text-xs text-foreground-muted">{tCopy.suggested}</Text>
            ) : null}
          </View>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function GoalChecksHistorySection({
  checks,
  checksLimit,
  onLoadMore,
  format,
  locale,
}: {
  readonly checks: readonly PavraGoalCheck[];
  readonly checksLimit: number;
  readonly onLoadMore: () => void;
  readonly format: (iso: string) => string;
  readonly locale: string;
}) {
  const gt = useGT();
  const tCopy = pavraTrackingCopy(useMessages());
  const groups = groupEntriesByDate(
    keyedGoalChecks(checks).slice(0, checksLimit),
    ({ check }) => check.at,
    {
      locale,
      labels: {
        today: gt`Today`,
        yesterday: gt`Yesterday`,
        undated: gt`Earlier`,
      },
    },
  );
  return (
    <View className="gap-2">
      <DetailSectionHeader title={tCopy.history} count={checks.length} />
      {groups.map((group) => (
        <View key={group.key} className="gap-1">
          <Text className="mt-1 font-t3-medium text-xs text-foreground-muted">{group.label}</Text>
          {group.items.map(({ key, check }) => (
            <View key={key} className="gap-1.5 border-b border-border-subtle py-2.5">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <GoalProgressBadge progress={check.progress} />
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {`${check.scheduledFor ? tCopy.scheduled : tCopy.manual} · ${format(check.at)}`}
                </Text>
              </View>
              <CheckEvidenceList check={check} />
            </View>
          ))}
        </View>
      ))}
      {checks.length > checksLimit ? (
        <Button tone="text" label={tCopy.more} onPress={onLoadMore} />
      ) : null}
    </View>
  );
}
