import type { MenuAction } from "@react-native-menu/menu";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import IconSquare from "@tabler/icons-react-native/IconSquare";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import {
  goalTrackingFor,
  watchTimeFields,
  watchTimeInstant,
} from "@t3tools/client-runtime/pavra/tracking";
import {
  applyGoalAction,
  defaultGoalSchedule,
  localGoalTime,
  goalActions,
  goalGroups,
  reminderLabel,
  toggleGoal,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type {
  PavraGoalCheck,
  PavraGoalSchedule,
  PavraGoalTaskLink,
  PavraTaskSummary,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { linkedTasksForGoal } from "./AssistantActivity.logic";
import { PavraTaskStatusBadge } from "./PavraTaskProgressCard";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const noTasks: readonly PavraTaskSummary[] = [];
const noLinks: readonly PavraGoalTaskLink[] = [];
const DEFAULT_SCHEDULE_REPEATS = [
  "once",
  "daily",
  "weekly",
] as const satisfies readonly PavraGoalSchedule["repeat"][];

const PROGRESS_DOT_CLASS = {
  onTrack: "bg-adaptive-emerald-600-400",
  atRisk: "bg-warning-foreground",
  behind: "bg-danger-foreground",
} as const satisfies Record<PavraGoalCheck["progress"], string>;

const PROGRESS_PILL_CLASS = {
  onTrack: "bg-subtle",
  atRisk: "bg-warning",
  behind: "bg-danger",
} as const satisfies Record<PavraGoalCheck["progress"], string>;

const PROGRESS_TEXT_CLASS = {
  onTrack: "text-adaptive-emerald-600-400",
  atRisk: "text-warning-foreground",
  behind: "text-danger-foreground",
} as const satisfies Record<PavraGoalCheck["progress"], string>;

export function GoalProgressBadge({ progress }: { readonly progress: PavraGoalCheck["progress"] }) {
  const tCopy = pavraTrackingCopy(useMessages());
  return (
    <View
      className={cn(
        "shrink-0 flex-row items-center gap-1.5 rounded-full px-2 py-0.5",
        PROGRESS_PILL_CLASS[progress],
      )}
    >
      <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", PROGRESS_DOT_CLASS[progress])} />
      <Text className={cn("font-t3-bold text-2xs", PROGRESS_TEXT_CLASS[progress])}>
        {tCopy[progress]}
      </Text>
    </View>
  );
}

export function AssistantGoals({
  session,
  tasksSupported = false,
  tasks = noTasks,
}: {
  readonly session: AssistantSession;
  readonly tasksSupported?: boolean;
  readonly tasks?: readonly PavraTaskSummary[];
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const [limit, setLimit] = useState(8);
  const canLinkTasks =
    tasksSupported && session.workspace.activity?.threadId === session.threadRef.threadId;
  const links = canLinkTasks ? (session.workspace.activity?.links ?? noLinks) : noLinks;
  const archived = session.workspace.chats.some(
    (row) => row.threadId === session.threadRef.threadId && row.archived,
  );
  const visibleTasks = canLinkTasks ? tasks : noTasks;
  return [false, true].map((completed) => {
    const groups = goalGroups(session.workspace, completed);
    if (!groups.length) return null;
    return (
      <View key={String(completed)} className="mb-4">
        <View className="mb-2 min-h-11 flex-row items-center gap-2">
          <View
            className={cn(
              "h-2 w-2 rounded-full",
              completed ? "bg-foreground-muted" : "bg-adaptive-emerald-600-400",
            )}
          />
          <Text
            className={cn(
              "font-t3-medium text-base",
              completed ? "text-foreground-muted" : "text-adaptive-emerald-600-400",
            )}
          >
            {completed ? copy.done : copy.tracking}
          </Text>
          <Text className="text-sm text-foreground-muted">{groups.length}</Text>
        </View>
        {groups.slice(0, limit).map(({ goal, subgoals, done, locked }) => (
          <View key={goal.id} className="mb-3">
            <GoalRow
              session={session}
              goal={goal}
              locked={locked}
              progress={subgoals.length ? done + " / " + subgoals.length : null}
              canLinkTasks={canLinkTasks}
              archived={archived}
              links={links}
              tasks={visibleTasks}
            />
            {subgoals.length ? (
              <View className="ml-3 border-l border-border-subtle pl-3">
                {subgoals.map((child) => (
                  <GoalRow
                    key={child.id}
                    session={session}
                    goal={child}
                    locked={completed}
                    progress={null}
                    canLinkTasks={canLinkTasks}
                    archived={archived}
                    links={links}
                    tasks={visibleTasks}
                  />
                ))}
              </View>
            ) : null}
          </View>
        ))}
        {groups.length > limit ? (
          <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
        ) : null}
      </View>
    );
  });
}

const TASK_LINK_EVENT_PREFIX = "pavra-goal-task:";
const GOAL_DETAIL_EVENT = "pavra-goal-detail";

function GoalRow({
  session,
  goal,
  locked,
  progress,
  canLinkTasks,
  archived,
  links,
  tasks,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly locked: boolean;
  readonly progress: string | null;
  readonly canLinkTasks: boolean;
  readonly archived: boolean;
  readonly links: readonly PavraGoalTaskLink[];
  readonly tasks: readonly PavraTaskSummary[];
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const aCopy = pavraActivityCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const theme = usePersonalChatTheme();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after navigating away from the goals tab.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const actions = goalActions(session, goal);
  const hasTracking = session.workspace.tracking?.threadId === session.threadRef.threadId;
  const tracking = hasTracking ? goalTrackingFor(session, goal.id) : null;
  const watch = tracking?.watch ?? null;
  const latestCheck = tracking?.latest ?? null;
  const nextWatch =
    watch && !watch.paused
      ? formatProposalSchedule(
          { ...watch.schedule, startAt: watch.nextAt },
          copy[watch.schedule.repeat],
          locale,
        )
      : null;
  const Check = goal.completed ? IconCheckbox : IconSquare;
  const space = !goal.parentId && session.workspace.spaces.find((item) => item.id === goal.spaceId);
  const reminder = reminderLabel(goal, copy, locale);
  const source = goal.source;
  const reason = locked ? (goal.parentId ? copy.reopenParent : copy.finishChildren) : null;
  const goalLinks = canLinkTasks ? linkedTasksForGoal(links, goal.id) : noLinks;
  const linkedIds = new Set(goalLinks.map((item) => item.taskId));
  const linkableTasks = canLinkTasks
    ? tasks.filter((task) => !archived || linkedIds.has(task.id))
    : noTasks;

  const openGoal = () => {
    if (session.openGoal) session.openGoal(goal.id);
    else session.edit({ type: "goal", goal });
  };

  const submit = async (action: (typeof actions)[number] | "toggle") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    await Promise.resolve(
      action === "toggle"
        ? session.save(toggleGoal(goal))
        : applyGoalAction(session, goal, action, copy),
    )
      .catch(() => false)
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setPending(false);
      });
  };

  const toggleTaskLink = async (taskId: string, linked: boolean) => {
    if (!canLinkTasks || inFlight.current || (linked && archived)) return;
    inFlight.current = true;
    setPending(true);
    await session
      .save({ action: "goalTask", goalId: goal.id, taskId, linked })
      .catch(() => false)
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setPending(false);
      });
  };

  const menuActions: MenuAction[] = [
    ...(session.openGoal ? [{ id: GOAL_DETAIL_EVENT, title: tCopy.detail }] : []),
    ...actions.map((action) => ({ id: action, title: copy[action] })),
  ];
  if (linkableTasks.length > 0) {
    menuActions.push({
      id: "pavra-goal-link-menu",
      title: aCopy.actions.linkTask,
      image: "link",
      subactions: linkableTasks.map((task) => ({
        id: TASK_LINK_EVENT_PREFIX + task.id,
        title: task.title,
        state: linkedIds.has(task.id) ? "on" : "off",
      })),
    });
  }

  return (
    <View className="flex-row items-start">
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: goal.completed, disabled: locked || pending }}
        accessibilityLabel={goal.title}
        accessibilityHint={reason ?? (goal.completed ? copy.reopen : copy.markDone)}
        className={cn("min-h-12 w-11 pt-2 active:opacity-60", locked && "opacity-40")}
        disabled={locked || pending}
        onPress={() => void submit("toggle")}
      >
        <Check color={theme.timestampColor} size={24} />
      </Pressable>
      <View className="min-w-0 flex-1">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={session.openGoal ? tCopy.detail : copy.editGoal}
          className="min-h-12 gap-1 py-2 active:opacity-60"
          onPress={openGoal}
        >
          <Text
            className={cn(
              goal.parentId ? "text-base" : "font-t3-medium text-base",
              goal.completed && "text-foreground-muted line-through",
            )}
          >
            {goal.title}
          </Text>
          {goal.detail ? (
            <Text numberOfLines={3} className="text-sm leading-relaxed text-foreground-secondary">
              {goal.detail}
            </Text>
          ) : null}
          {space || progress || goal.suggested ? (
            <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
              {space || progress ? (
                <Text numberOfLines={2} className="text-xs text-foreground-muted">
                  {[progress, space && space.title].filter(Boolean).join(" · ")}
                </Text>
              ) : null}
              {goal.suggested ? (
                <View className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5">
                  <SymbolView
                    name="star"
                    size={11}
                    tintColorClassName="accent-foreground-secondary"
                  />
                  <Text className="font-t3-medium text-2xs text-foreground-secondary">
                    {tCopy.suggested}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
          {latestCheck || watch ? (
            <View className="mt-0.5 flex-row flex-wrap items-center gap-x-2 gap-y-1">
              {latestCheck ? <GoalProgressBadge progress={latestCheck.progress} /> : null}
              {watch?.alertAt && !watch.paused ? (
                <View className="flex-row items-center gap-1">
                  <SymbolView
                    name="exclamationmark.triangle"
                    size={12}
                    tintColorClassName="accent-warning-foreground"
                  />
                  <Text className="font-t3-medium text-xs text-warning-foreground">
                    {tCopy.alerts}
                  </Text>
                </View>
              ) : null}
              {watch?.paused ? (
                <Text className="text-xs text-foreground-muted">{tCopy.inactive}</Text>
              ) : null}
              {!latestCheck && !watch?.alertAt && nextWatch ? (
                <Text numberOfLines={2} className="text-xs text-foreground-muted">
                  {`${tCopy.next} · ${nextWatch.repeatLabel} · ${nextWatch.formattedTime}`}
                </Text>
              ) : null}
            </View>
          ) : null}
          {reminder ? (
            <Text
              className={cn(
                "text-sm",
                goal.followUp?.state === "due"
                  ? "text-warning-foreground"
                  : "text-foreground-secondary",
              )}
            >
              {reminder}
            </Text>
          ) : null}
        </Pressable>
        {goalLinks.length > 0 ? (
          <View className="mt-1 gap-1 border-t border-border-subtle pt-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{aCopy.linked}</Text>
            {goalLinks.map((link) => {
              const live = tasks.find((item) => item.id === link.taskId);
              return (
                <View key={link.taskId} className="flex-row items-center gap-1">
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
                      size={14}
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
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${aCopy.actions.unlinkTask} · ${link.title}`}
                    accessibilityState={{ disabled: pending }}
                    disabled={pending}
                    hitSlop={4}
                    onPress={() => void toggleTaskLink(link.taskId, false)}
                    className={cn(
                      "h-11 w-11 items-center justify-center active:opacity-60",
                      pending && "opacity-40",
                    )}
                  >
                    <SymbolView
                      name="xmark"
                      size={15}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}
        {source ? (
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center active:opacity-60"
            onPress={() => session.openSource(source, goal.detail || goal.title)}
          >
            <Text className="text-sm text-primary-text">{copy.source}</Text>
          </Pressable>
        ) : null}
      </View>
      <Menu
        accessibilityLabel={copy.goalActions + " · " + goal.title}
        actions={menuActions}
        onPressAction={({ nativeEvent: { event } }) => {
          if (event === GOAL_DETAIL_EVENT) {
            openGoal();
            return;
          }
          if (event.startsWith(TASK_LINK_EVENT_PREFIX)) {
            const taskId = event.slice(TASK_LINK_EVENT_PREFIX.length);
            if (linkableTasks.some((task) => task.id === taskId)) {
              void toggleTaskLink(taskId, !linkedIds.has(taskId));
            }
            return;
          }
          const action = actions.find((id) => id === event);
          if (action) void submit(action);
        }}
      >
        <View className="h-12 w-11 items-center justify-center">
          <SymbolView name="ellipsis" size={20} tintColorClassName="accent-foreground-muted" />
        </View>
      </Menu>
    </View>
  );
}

export function GoalScheduleEditor({
  goal,
  schedule,
  onChange,
  invalid,
  repeats = DEFAULT_SCHEDULE_REPEATS,
  embedded = false,
  timeLabel,
}: {
  readonly goal: AssistantGoal | null;
  readonly schedule: PavraGoalSchedule | null;
  readonly onChange: (value: PavraGoalSchedule | null) => void;
  readonly invalid: boolean;
  readonly repeats?: readonly PavraGoalSchedule["repeat"][];
  readonly embedded?: boolean;
  readonly timeLabel?: string;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  const locale = useFormattingLocale();
  const [picker, setPicker] = useState<"date" | "time" | null>(null);
  if (goal?.completed) return null;
  const label = !embedded && goal ? reminderLabel(goal, copy, locale) : null;
  const fieldLabel = timeLabel ?? copy.startAt;
  // Android's picker uses the device zone. Show the schedule's wall clock instead.
  const date = schedule && new Date(embedded ? watchTimeFields(schedule) : schedule.startAt);
  return (
    <View className="gap-2">
      {!embedded && !schedule && label ? (
        <Text className="text-sm text-foreground-secondary">{label}</Text>
      ) : null}
      {!embedded && !goal?.followUpElsewhere && !schedule ? (
        <Button
          label={goal?.followUp ? copy.reschedule : copy.schedule}
          icon="calendar.badge.clock"
          onPress={() => {
            Keyboard.dismiss();
            onChange(defaultGoalSchedule(Date.now(), goal?.followUp));
          }}
        />
      ) : null}
      {schedule && date ? (
        <>
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className="font-t3-medium text-sm">{fieldLabel}</Text>
            {!embedded ? (
              <Button
                size="compact"
                tone="text"
                label={copy.undoSchedule}
                onPress={() => {
                  setPicker(null);
                  onChange(null);
                }}
              />
            ) : null}
          </View>
          {(["date", "time"] as const).map((part) => {
            const value = new Intl.DateTimeFormat(
              locale,
              part === "date" ? { dateStyle: "medium" } : { hour: "numeric", minute: "2-digit" },
            ).format(date);
            return (
              <Pressable
                key={part}
                accessibilityRole="button"
                className="min-h-12 flex-row items-center justify-between gap-3 rounded-2xl bg-subtle px-4 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  setPicker(part);
                }}
              >
                <Text className="text-sm">{copy[part]}</Text>
                <Text className="min-w-0 flex-1 text-right text-sm text-foreground-secondary">
                  {value}
                </Text>
              </Pressable>
            );
          })}
          {picker ? (
            <DateTimePicker
              value={date}
              mode={picker}
              display="default"
              onDismiss={() => setPicker(null)}
              onValueChange={(_, selection) => {
                setPicker(null);
                if (embedded) {
                  const current = watchTimeFields(schedule);
                  const selected = localGoalTime(selection.toISOString());
                  const fields =
                    picker === "date"
                      ? selected.slice(0, 10) + current.slice(10)
                      : current.slice(0, 10) + selected.slice(10);
                  const startAt = watchTimeInstant(fields, schedule.timeZone);
                  if (startAt) onChange({ ...schedule, startAt });
                  else Dialog.alert(copy.futureTime);
                  return;
                }
                const next = new Date(schedule.startAt);
                if (picker === "date")
                  next.setFullYear(
                    selection.getFullYear(),
                    selection.getMonth(),
                    selection.getDate(),
                  );
                else next.setHours(selection.getHours(), selection.getMinutes(), 0, 0);
                onChange({ ...schedule, startAt: next.toISOString() });
              }}
            />
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            {repeats.map((repeat) => (
              <Pressable
                key={repeat}
                accessibilityRole="radio"
                accessibilityState={{ checked: schedule.repeat === repeat }}
                className={cn(
                  "min-h-11 min-w-14 items-center justify-center rounded-full px-3",
                  schedule.repeat === repeat ? "bg-foreground" : "bg-subtle",
                )}
                onPress={() => onChange({ ...schedule, repeat })}
              >
                <Text
                  className={cn(
                    "text-sm",
                    schedule.repeat === repeat ? "text-screen" : "text-foreground",
                  )}
                >
                  {copy[repeat]}
                </Text>
              </Pressable>
            ))}
          </View>
          {invalid ? (
            <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
              {copy.futureTime}
            </Text>
          ) : null}
          <Text className="text-sm text-foreground-secondary">
            {schedule.timeZone}
            {!embedded && ` · ${copy.reminderHint}`}
          </Text>
        </>
      ) : null}
    </View>
  );
}

export function GoalNotice({
  session,
  goal,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
}) {
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore async save completions after unmounting the notice.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const respond = async (action: "snooze" | "acknowledge") => {
    if (inFlight.current || pending) return;
    inFlight.current = true;
    setPending(true);
    await Promise.resolve(applyGoalAction(session, goal, action, copy))
      .catch(() => false)
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setPending(false);
      });
  };
  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLiveRegion="polite"
        className="min-h-11 min-w-0 flex-1 flex-row items-center gap-1 active:opacity-60"
        onPress={() => {
          if (session.openGoal) session.openGoal(goal.id);
          else session.edit({ type: "goal", goal });
        }}
      >
        <SymbolView name="bell.badge" size={15} tintColorClassName="accent-foreground-secondary" />
        <Text numberOfLines={2} className="min-w-0 flex-1 font-t3-medium text-sm">
          {goal.title}
        </Text>
      </Pressable>
      <Button
        size="compact"
        tone="text"
        icon="clock"
        accessibilityLabel={copy.snooze}
        label={formatDuration(3_600_000, m)}
        disabled={pending}
        onPress={() => void respond("snooze")}
      />
      <Button
        size="compact"
        label={copy.acknowledge}
        disabled={pending}
        onPress={() => void respond("acknowledge")}
      />
    </View>
  );
}
