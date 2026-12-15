import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  activityForChat,
  applyGoalAction,
  chatActivityLabel,
  goalActions,
  reminderLabel,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraGoalEvent, PavraPlanProposal, PavraTaskSummary } from "@t3tools/contracts";
import type { ThreadListStatusInput } from "@t3tools/client-runtime/state/thread-status";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  evaluatePlanProposal,
  formatProposalSchedule,
} from "@t3tools/client-runtime/pavra/planReview";
import { type ActivitySheetState, type ActivitySheetTab } from "./AssistantActivity.logic";
import { AssistantAvatar } from "./AssistantAvatar";
import { PavraTaskStatusBadge } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const noTasks: readonly PavraTaskSummary[] = [];
const noTasksAtom = Atom.make(AsyncResult.success(noTasks));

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
  const { proposals, archived } = activityForChat(session, noTasks);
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
  const heading = `${aCopy.review} · ${proposals.length}`;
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
  readonly onClose: () => void;
}

export function AssistantActivitySheet({
  session,
  thread,
  state,
  tasksSupported,
  onChangeState,
  onEditIdentity,
  onClose,
}: ActivitySheetProps) {
  // Keep the active review mounted if task access changes mid-decision.
  const tasksAtom = tasksSupported
    ? projectEnvironment.pavraTasksAtom(session.threadRef)
    : noTasksAtom;
  const progress = useAtomValue(tasksAtom);
  const onRetryTasks = useAtomRefresh(tasksAtom);
  const tasks = tasksSupported && progress._tag === "Success" ? progress.value : noTasks;
  const tasksLoading = progress._tag === "Initial";
  const tasksFailed = progress._tag === "Failure";
  const m = useMessages();
  const aCopy = pavraActivityCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const tCopy = pavraTaskCopy(m);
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
  const localStatus = chatActivityLabel(thread, m);
  const hasScheduledProposal = data.proposals.some((item) => item.schedule !== undefined);
  const side = session.workspace.chats.find((chat) => chat.threadId === session.threadRef.threadId);
  const activeProposal =
    state.proposalId !== null
      ? (data.proposals.find((item) => item.id === state.proposalId) ?? null)
      : null;
  const activeScheduleMs = activeProposal?.schedule
    ? Date.parse(activeProposal.schedule.startAt)
    : Number.NaN;
  const minuteNowMs = useNowMinuteMs(hasScheduledProposal);
  const deadlineNowMs = useNowAfter(Number.isFinite(activeScheduleMs) ? activeScheduleMs : null);
  const nowMs = Math.max(minuteNowMs, deadlineNowMs);
  const showingProposal = activeProposal !== null;
  const sheetTitle = showingProposal ? aCopy.review : aCopy.status;

  const decideProposal = async (proposal: PavraPlanProposal, decision: "accept" | "dismiss") => {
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
      const next = data.proposals.find((item) => item.id !== proposal.id);
      if (next) onChangeState({ mode: "status", tab: "activity", proposalId: null });
      else onClose();
    } else {
      onChangeState({ ...state, proposalId: null });
    }
  };

  const busy = busyDecision !== null;
  const tab: ActivitySheetTab = state.mode === "status" ? state.tab : "activity";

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
            allProposals={data.proposals}
            archived={data.archived}
            tasksSupported={tasksSupported}
            tasks={tasks}
            links={data.links}
            nowMs={nowMs}
            busyDecision={busyDecision}
            showBack={state.mode === "status"}
            onBack={() => onChangeState({ mode: "status", tab, proposalId: null })}
            onSelectProposal={(proposalId) =>
              onChangeState(
                state.mode === "proposal"
                  ? { mode: "proposal", proposalId }
                  : { mode: "status", tab, proposalId },
              )
            }
            onDecide={(decision) => void decideProposal(activeProposal, decision)}
          />
        ) : (
          <>
            <View className="gap-1.5">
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
            </View>

            <View
              accessibilityRole="tablist"
              className="flex-row rounded-full p-1"
              style={{ backgroundColor: theme.controlFill }}
            >
              {(["activity", "upcoming"] as const).map((item) => {
                const selected = tab === item;
                const count =
                  item === "upcoming"
                    ? data.upcoming.length
                    : data.proposals.length +
                      data.attention.length +
                      data.running.length +
                      Number(!!localStatus);
                const label = count > 0 ? `${aCopy[item]} · ${count}` : aCopy[item];
                return (
                  <Pressable
                    key={item}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    accessibilityLabel={label}
                    onPress={() => onChangeState({ mode: "status", tab: item, proposalId: null })}
                    className="min-h-11 flex-1 items-center justify-center rounded-full px-2 active:opacity-60"
                    style={{ backgroundColor: selected ? theme.userBubble : "transparent" }}
                  >
                    <Text
                      numberOfLines={1}
                      className={cn(
                        "text-sm",
                        selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                      )}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {tab === "activity" ? (
              <View className="gap-5">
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

                {data.proposals.length > 0 ? (
                  <View className="gap-2">
                    <SectionHeader title={aCopy.proposals} count={data.proposals.length} />
                    {data.proposals.map((proposal) => {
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
                      return (
                        <Pressable
                          key={proposal.id}
                          accessibilityRole="button"
                          accessibilityLabel={[
                            aCopy.actions[proposal.action],
                            proposal.title,
                            createdAt,
                            aCopy.review,
                          ]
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
                                {aCopy.actions[proposal.action]}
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
                    <SectionHeader title={aCopy.attention} count={data.attention.length} />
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
                  <View className="gap-1">
                    <SectionHeader title={aCopy.recent} />
                    {data.timeline
                      .slice(0, recentLimit)
                      .map((entry) =>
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
                            onPress={() => session.edit({ type: "goal", goal: entry.goal })}
                          />
                        ),
                      )}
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
                data.proposals.length === 0 &&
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
              <View className="gap-2">
                {data.upcoming.length === 0 ? (
                  <Text className="py-6 text-center text-base leading-relaxed text-foreground-muted">
                    {aCopy.emptyUpcoming}
                  </Text>
                ) : (
                  data.upcoming.map((goal) => (
                    <UpcomingGoalRow key={goal.id} session={session} goal={goal} />
                  ))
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
  const statusLabel = pavraTaskStatusLabel(task.status, m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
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
          <Text
            numberOfLines={1}
            className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary"
          >
            {machineName}
          </Text>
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
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
}) {
  const m = useMessages();
  const wCopy = pavraWorkspaceCopy(m);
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
          accessibilityHint={wCopy.editGoal}
          onPress={() => session.edit({ type: "goal", goal })}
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
  readonly proposal: PavraPlanProposal;
  readonly allProposals: readonly PavraPlanProposal[];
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
  const theme = usePersonalChatTheme();
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const busy = busyDecision !== null;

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
    taskTitle ||
    currentReminder ||
    scheduleInfo,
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
            {evalResult.space || proposal.action === "create" ? (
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
            {scheduleInfo ? (
              <MetaRow
                icon="calendar.badge.clock"
                label={wCopy.startAt}
                value={`${scheduleInfo.repeatLabel} · ${scheduleInfo.formattedTime} · ${scheduleInfo.timeZone}`}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <View className="gap-2">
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
            {aCopy.sharedHint}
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
