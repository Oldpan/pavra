import * as Haptics from "expo-haptics";
import type { MenuAction } from "@react-native-menu/menu";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import IconSquare from "@tabler/icons-react-native/IconSquare";
import IconCheckbox from "@tabler/icons-react-native/IconCheckbox";
import { groupCompletedGoalsByMonth } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import {
  goalTrackingFor,
  watchTimeFields,
  watchTimeInstant,
} from "@t3tools/client-runtime/pavra/tracking";
import {
  applyGoalAction,
  canNestGoal,
  canPromoteGoal,
  canReorderGoals,
  computeSiblingReorderTarget,
  defaultGoalSchedule,
  localGoalTime,
  goalActions,
  goalGroups,
  reminderLabel,
  toggleGoal,
  type AssistantGoal,
  type AssistantSession,
} from "@t3tools/client-runtime/pavra/workspace";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraGoalCheck,
  PavraGoalSchedule,
  PavraGoalTaskLink,
} from "@t3tools/contracts/pavraWorkspace";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  LinearTransition,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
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

interface GoalDragState {
  readonly id: string;
  readonly groupKey: string;
  readonly parentId: string | null;
  readonly orderedIds: readonly string[];
  readonly fromIndex: number;
  readonly targetIndex: number;
  readonly offsetY: number;
}

function GoalDisclosureChevron({ collapsed }: { readonly collapsed: boolean }) {
  const rotation = useSharedValue(collapsed ? -90 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Rotates subgoal disclosure chevron 200ms between collapsed (-90deg) and expanded (0deg).
  useEffect(() => {
    rotation.set(
      withTiming(collapsed ? -90 : 0, {
        duration: 200,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [collapsed, rotation]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View style={animatedStyle}>
      <SymbolView name="chevron.down" size={12} tintColorClassName="accent-foreground-muted" />
    </Animated.View>
  );
}

function GoalDragHandle(props: {
  readonly title: string;
  readonly disabled?: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onStart: () => void;
  readonly onMove: (translationY: number) => void;
  readonly onEnd: (translationY: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
}) {
  const gt = useGT();
  const activeRef = useRef(false);
  const onStart = useEffectEvent(() => {
    if (props.disabled) return;
    activeRef.current = true;
    props.onStart();
  });
  const onMove = useEffectEvent((translationY: number) => {
    if (!activeRef.current) return;
    props.onMove(translationY);
  });
  const onEnd = useEffectEvent((translationY: number, cancelled: boolean) => {
    if (!activeRef.current) return;
    activeRef.current = false;
    props.onEnd(translationY, cancelled);
  });
  const [gesture] = useState(() =>
    Gesture.Pan()
      .minDistance(4)
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart(() => onStart())
      .onUpdate((event) => onMove(event.translationY))
      .onFinalize((event, success) => onEnd(event.translationY, !success)),
  );
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityState={{ disabled: props.disabled === true }}
        accessibilityLabel={gt`Reorder ${{ item: props.title }}`}
        accessibilityActions={
          props.disabled
            ? []
            : [
                ...(props.canMoveUp ? [{ name: "decrement", label: gt`Move up` }] : []),
                ...(props.canMoveDown ? [{ name: "increment", label: gt`Move down` }] : []),
              ]
        }
        onAccessibilityAction={({ nativeEvent }) => {
          if (props.disabled) return;
          if (nativeEvent.actionName === "decrement" && props.canMoveUp) props.onStep("up");
          if (nativeEvent.actionName === "increment" && props.canMoveDown) props.onStep("down");
        }}
        className={cn(
          "h-12 w-8 items-center justify-center",
          props.disabled ? "opacity-25" : "opacity-55",
        )}
      >
        <SymbolView
          name="line.3.horizontal"
          size={16}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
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
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const locale = useFormattingLocale();
  const theme = usePersonalChatTheme();
  const [limit, setLimit] = useState(8);
  const [sortMode, setSortMode] = useState<"manual" | "recent">("manual");
  const [completedOpen, setCompletedOpen] = useState(false);
  const [collapsedParents, setCollapsedParents] = useState<ReadonlySet<string>>(() => new Set());
  const [drag, setDrag] = useState<GoalDragState | null>(null);
  const [reordering, setReordering] = useState(false);
  const rowHeightsRef = useRef<Map<string, number>>(new Map());
  const canLinkTasks =
    tasksSupported && session.workspace.activity?.threadId === session.threadRef.threadId;
  const links = canLinkTasks ? (session.workspace.activity?.links ?? noLinks) : noLinks;
  const archived = session.workspace.chats.some(
    (row) => row.threadId === session.threadRef.threadId && row.archived,
  );
  const reorderCapable = canReorderGoals(session) && sortMode === "manual";
  const visibleTasks = canLinkTasks ? tasks : noTasks;

  const commitReorder = async (
    id: string,
    parentId: string | null,
    orderedIds: readonly string[],
    fromIndex: number,
    toIndex: number,
  ) => {
    const target = computeSiblingReorderTarget(orderedIds, fromIndex, toIndex);
    if (!target) return;
    setReordering(true);
    await session
      .save({
        action: "reorderGoal",
        id,
        parentId,
        beforeId: target.beforeId,
      })
      .catch(() => false);
    setReordering(false);
  };

  const computeTargetIndex = (
    orderedIds: readonly string[],
    fromIndex: number,
    translationY: number,
  ) => {
    if (orderedIds.length <= 1) return fromIndex;
    let accumulated = 0;
    let cursor = fromIndex;
    if (translationY > 0) {
      while (cursor < orderedIds.length - 1) {
        const nextHeight = rowHeightsRef.current.get(orderedIds[cursor + 1]!) ?? 64;
        if (translationY >= accumulated + nextHeight * 0.5) {
          accumulated += nextHeight;
          cursor += 1;
        } else {
          break;
        }
      }
    } else if (translationY < 0) {
      while (cursor > 0) {
        const prevHeight = rowHeightsRef.current.get(orderedIds[cursor - 1]!) ?? 64;
        if (-translationY >= accumulated + prevHeight * 0.5) {
          accumulated += prevHeight;
          cursor -= 1;
        } else {
          break;
        }
      }
    }
    return cursor;
  };

  const toggleSubgoals = (parentId: string) => {
    void Haptics.selectionAsync();
    setCollapsedParents((current) => {
      const next = new Set(current);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const activeGroupsRaw = goalGroups(session.workspace, false);
  const completedGroups = goalGroups(session.workspace, true);
  const sortActiveGroups = (list: typeof activeGroupsRaw) =>
    sortMode === "recent"
      ? [...list].sort(
          (a, b) =>
            (Date.parse(b.goal.lastEventAt ?? b.goal.updatedAt) || 0) -
            (Date.parse(a.goal.lastEventAt ?? a.goal.updatedAt) || 0),
        )
      : list;
  const userGoalGroups = sortActiveGroups(
    activeGroupsRaw.filter(({ goal }) => goal.origin !== "assistant_tracking"),
  );
  const trackingGoalGroups = sortActiveGroups(
    activeGroupsRaw.filter(({ goal }) => goal.origin === "assistant_tracking"),
  );
  const completedByMonth = groupCompletedGoalsByMonth(
    completedGroups,
    ({ goal }) => goal.completedAt ?? goal.updatedAt,
    { locale, undatedLabel: gt`Earlier` },
  );

  const renderSection = (
    groupKey: string,
    title: string,
    groups: typeof activeGroupsRaw,
    completed: boolean,
    dotClass: string,
    textClass: string,
  ) => {
    if (!groups.length) return null;
    const visibleGroups = groups.slice(0, limit);
    const allTopIds = groups.map((item) => item.goal.id);
    const visibleTopIds = visibleGroups.map((item) => item.goal.id);
    return (
      <View key={groupKey} className="mb-4">
        <View className="mb-2 min-h-11 flex-row items-center gap-2">
          <View className={cn("h-2 w-2 rounded-full", dotClass)} />
          <Text className={cn("font-t3-medium text-base", textClass)}>{title}</Text>
          <Text className="text-sm text-foreground-muted">{groups.length}</Text>
        </View>
        {visibleGroups.map(({ goal, subgoals, done, locked }, index) => {
          const isCollapsed = collapsedParents.has(goal.id);
          const isDraggingThis = drag?.id === goal.id;
          const showDropBefore =
            drag !== null &&
            drag.groupKey === groupKey &&
            drag.id !== goal.id &&
            drag.targetIndex === index &&
            drag.fromIndex > index;
          const showDropAfter =
            drag !== null &&
            drag.groupKey === groupKey &&
            drag.id !== goal.id &&
            drag.targetIndex === index &&
            drag.fromIndex < index;
          const subgoalIds = subgoals.map((child) => child.id);
          return (
            <Animated.View
              key={goal.id}
              layout={
                drag === null
                  ? LinearTransition.duration(200).reduceMotion(ReduceMotion.System)
                  : undefined
              }
              onLayout={(event) => {
                rowHeightsRef.current.set(goal.id, event.nativeEvent.layout.height);
              }}
              className="relative mb-3"
              style={
                isDraggingThis
                  ? {
                      zIndex: 20,
                      transform: [{ translateY: drag.offsetY }, { scale: 1.02 }],
                      backgroundColor: theme.assistantBubble,
                      borderRadius: 16,
                      paddingHorizontal: 6,
                      shadowColor: "#000000",
                      shadowOpacity: 0.18,
                      shadowRadius: 10,
                      shadowOffset: { width: 0, height: 4 },
                      elevation: 6,
                    }
                  : undefined
              }
            >
              {showDropBefore ? (
                <View
                  pointerEvents="none"
                  className="absolute inset-x-0 -top-1.5 h-0.5 rounded-full bg-primary"
                />
              ) : null}
              <GoalRow
                session={session}
                goal={goal}
                locked={locked}
                progress={null}
                canLinkTasks={canLinkTasks}
                archived={archived}
                links={links}
                tasks={visibleTasks}
                reorderEnabled={reorderCapable && visibleTopIds.length > 1}
                reorderBusy={reordering}
                canMoveUp={index > 0}
                canMoveDown={index < visibleTopIds.length - 1}
                onDragStart={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  setDrag({
                    id: goal.id,
                    groupKey,
                    parentId: null,
                    orderedIds: visibleTopIds,
                    fromIndex: index,
                    targetIndex: index,
                    offsetY: 0,
                  });
                }}
                onDragMove={(translationY) => {
                  setDrag((current) => {
                    if (!current || current.id !== goal.id) return current;
                    const nextTarget = computeTargetIndex(
                      current.orderedIds,
                      current.fromIndex,
                      translationY,
                    );
                    if (nextTarget !== current.targetIndex) {
                      void Haptics.selectionAsync();
                    }
                    return { ...current, targetIndex: nextTarget, offsetY: translationY };
                  });
                }}
                onDragEnd={(translationY, cancelled) => {
                  const targetIndex = computeTargetIndex(visibleTopIds, index, translationY);
                  setDrag(null);
                  if (!cancelled && targetIndex !== index) {
                    void commitReorder(goal.id, null, allTopIds, index, targetIndex);
                  }
                }}
                onStepMove={(direction) => {
                  const nextIndex = direction === "up" ? index - 1 : index + 1;
                  void commitReorder(goal.id, null, allTopIds, index, nextIndex);
                }}
              />
              {subgoals.length ? (
                <View className="ml-3">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: !isCollapsed }}
                    accessibilityLabel={isCollapsed ? gt`Show subgoals` : gt`Hide subgoals`}
                    onPress={() => toggleSubgoals(goal.id)}
                    className="mb-1 flex-row items-center gap-1.5 py-1 pl-2 active:opacity-60"
                  >
                    <GoalDisclosureChevron collapsed={isCollapsed} />
                    <Text className="font-t3-medium text-xs text-foreground-muted tabular-nums">
                      {`${done} / ${subgoals.length}`}
                    </Text>
                  </Pressable>
                  {!isCollapsed ? (
                    <View className="border-l border-border-subtle pl-3">
                      {subgoals.map((child, childIndex) => {
                        const childGroupKey = `sub:${goal.id}`;
                        const isDraggingChild = drag?.id === child.id;
                        const childDropBefore =
                          drag !== null &&
                          drag.groupKey === childGroupKey &&
                          drag.id !== child.id &&
                          drag.targetIndex === childIndex &&
                          drag.fromIndex > childIndex;
                        const childDropAfter =
                          drag !== null &&
                          drag.groupKey === childGroupKey &&
                          drag.id !== child.id &&
                          drag.targetIndex === childIndex &&
                          drag.fromIndex < childIndex;
                        return (
                          <View
                            key={child.id}
                            className="relative"
                            onLayout={(event) => {
                              rowHeightsRef.current.set(child.id, event.nativeEvent.layout.height);
                            }}
                            style={
                              isDraggingChild
                                ? {
                                    zIndex: 20,
                                    transform: [{ translateY: drag.offsetY }, { scale: 1.02 }],
                                    backgroundColor: theme.assistantBubble,
                                    borderRadius: 14,
                                    paddingHorizontal: 4,
                                    elevation: 5,
                                  }
                                : undefined
                            }
                          >
                            {childDropBefore ? (
                              <View
                                pointerEvents="none"
                                className="absolute inset-x-0 -top-0.5 h-0.5 rounded-full bg-primary"
                              />
                            ) : null}
                            <GoalRow
                              session={session}
                              goal={child}
                              locked={completed}
                              progress={null}
                              canLinkTasks={canLinkTasks}
                              archived={archived}
                              links={links}
                              tasks={visibleTasks}
                              reorderEnabled={reorderCapable && subgoalIds.length > 1}
                              reorderBusy={reordering}
                              canMoveUp={childIndex > 0}
                              canMoveDown={childIndex < subgoalIds.length - 1}
                              onDragStart={() => {
                                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                                setDrag({
                                  id: child.id,
                                  groupKey: childGroupKey,
                                  parentId: goal.id,
                                  orderedIds: subgoalIds,
                                  fromIndex: childIndex,
                                  targetIndex: childIndex,
                                  offsetY: 0,
                                });
                              }}
                              onDragMove={(translationY) => {
                                setDrag((current) => {
                                  if (!current || current.id !== child.id) return current;
                                  const nextTarget = computeTargetIndex(
                                    current.orderedIds,
                                    current.fromIndex,
                                    translationY,
                                  );
                                  if (nextTarget !== current.targetIndex) {
                                    void Haptics.selectionAsync();
                                  }
                                  return {
                                    ...current,
                                    targetIndex: nextTarget,
                                    offsetY: translationY,
                                  };
                                });
                              }}
                              onDragEnd={(translationY, cancelled) => {
                                const targetIndex = computeTargetIndex(
                                  subgoalIds,
                                  childIndex,
                                  translationY,
                                );
                                setDrag(null);
                                if (!cancelled && targetIndex !== childIndex) {
                                  void commitReorder(
                                    child.id,
                                    goal.id,
                                    subgoalIds,
                                    childIndex,
                                    targetIndex,
                                  );
                                }
                              }}
                              onStepMove={(direction) => {
                                const nextIndex =
                                  direction === "up" ? childIndex - 1 : childIndex + 1;
                                void commitReorder(
                                  child.id,
                                  goal.id,
                                  subgoalIds,
                                  childIndex,
                                  nextIndex,
                                );
                              }}
                            />
                            {childDropAfter ? (
                              <View
                                pointerEvents="none"
                                className="absolute inset-x-0 -bottom-0.5 h-0.5 rounded-full bg-primary"
                              />
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}
              {showDropAfter ? (
                <View
                  pointerEvents="none"
                  className="absolute inset-x-0 -bottom-1.5 h-0.5 rounded-full bg-primary"
                />
              ) : null}
            </Animated.View>
          );
        })}
        {groups.length > limit ? (
          <Button tone="text" label={copy.more} onPress={() => setLimit(limit + 12)} />
        ) : null}
      </View>
    );
  };

  return (
    <>
      {activeGroupsRaw.length > 1 ? (
        <View className="mb-3 flex-row items-center justify-end gap-1.5">
          {(["manual", "recent"] as const).map((mode) => {
            const selected = sortMode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setSortMode(mode);
                }}
                className="min-h-9 rounded-full border px-3 py-1.5 active:opacity-70"
                style={{
                  backgroundColor: selected ? theme.userBubble : theme.controlFill,
                  borderColor: selected ? theme.foreground : theme.controlBorder,
                }}
              >
                <Text
                  className={cn(
                    "text-xs",
                    selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {mode === "manual" ? pCopy.goalOrderManual : pCopy.goalOrderRecent}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {renderSection(
        "goals",
        pCopy.goalsSectionTitle,
        userGoalGroups,
        false,
        "bg-adaptive-emerald-600-400",
        "text-adaptive-emerald-600-400",
      )}
      {renderSection(
        "tracking",
        pCopy.trackingSectionTitle,
        trackingGoalGroups,
        false,
        "bg-primary",
        "text-primary-text",
      )}

      {completedGroups.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${pCopy.completedGoalsTitle} (${completedGroups.length})`}
          onPress={() => {
            void Haptics.selectionAsync();
            setCompletedOpen(true);
          }}
          className="mb-4 min-h-12 flex-row items-center justify-between gap-2 rounded-2xl border px-3.5 py-2.5 active:opacity-70"
          style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
        >
          <View className="flex-row items-center gap-2">
            <SymbolView
              name="checkmark.circle.fill"
              size={18}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="font-t3-medium text-sm text-foreground">
              {pCopy.completedGoalsTitle}
            </Text>
            <Text className="text-xs text-foreground-muted tabular-nums">
              {completedGroups.length}
            </Text>
          </View>
          <View className="flex-row items-center gap-1">
            <Text className="text-xs text-foreground-secondary">{pCopy.viewCompletedGoals}</Text>
            <SymbolView
              name="chevron.right"
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </View>
        </Pressable>
      ) : null}

      {completedOpen ? (
        <Sheet
          title={`${pCopy.completedGoalsTitle} (${completedGroups.length})`}
          onClose={() => setCompletedOpen(false)}
          androidInitiallyExpanded
        >
          <SheetScrollView
            contentContainerStyle={{
              paddingHorizontal: 18,
              paddingTop: 14,
              paddingBottom: 28,
              gap: 16,
            }}
          >
            {completedGroups.length === 0 ? (
              <Text className="py-6 text-center text-sm text-foreground-muted">
                {pCopy.noCompletedGoals}
              </Text>
            ) : (
              completedByMonth.map((monthGroup) => (
                <View key={monthGroup.key} className="gap-2">
                  <Text
                    accessibilityRole="header"
                    className="font-t3-semibold text-xs text-foreground-muted"
                  >
                    {`${monthGroup.label} · ${monthGroup.items.length}`}
                  </Text>
                  {monthGroup.items.map(({ goal, subgoals, locked }) => (
                    <View key={goal.id} className="mb-1">
                      <GoalRow
                        session={session}
                        goal={goal}
                        locked={locked}
                        progress={null}
                        canLinkTasks={canLinkTasks}
                        archived={archived}
                        links={links}
                        tasks={visibleTasks}
                      />
                      {subgoals.length > 0 ? (
                        <View className="ml-6 border-l border-border-subtle pl-3">
                          {subgoals.map((child) => (
                            <GoalRow
                              key={child.id}
                              session={session}
                              goal={child}
                              locked={true}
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
                </View>
              ))
            )}
          </SheetScrollView>
        </Sheet>
      ) : null}
    </>
  );
}

const TASK_LINK_EVENT_PREFIX = "pavra-goal-task:";
const GOAL_NEST_EVENT_PREFIX = "pavra-goal-nest:";
const GOAL_PROMOTE_EVENT = "pavra-goal-promote";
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
  reorderEnabled = false,
  reorderBusy = false,
  canMoveUp = false,
  canMoveDown = false,
  onDragStart,
  onDragMove,
  onDragEnd,
  onStepMove,
}: {
  readonly session: AssistantSession;
  readonly goal: AssistantGoal;
  readonly locked: boolean;
  readonly progress: string | null;
  readonly canLinkTasks: boolean;
  readonly archived: boolean;
  readonly links: readonly PavraGoalTaskLink[];
  readonly tasks: readonly PavraTaskSummary[];
  readonly reorderEnabled?: boolean;
  readonly reorderBusy?: boolean;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onDragStart?: () => void;
  readonly onDragMove?: (translationY: number) => void;
  readonly onDragEnd?: (translationY: number, cancelled: boolean) => void;
  readonly onStepMove?: (direction: "up" | "down") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraWorkspaceCopy(m);
  const aCopy = pavraActivityCopy(m);
  const tCopy = pavraTrackingCopy(m);
  const locale = useFormattingLocale();
  const theme = usePersonalChatTheme();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const checkScale = useSharedValue(1);

  const checkAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: checkScale.value }],
  }));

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
    if (action === "toggle") {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      checkScale.set(
        withSequence(
          withTiming(0.84, { duration: 75, reduceMotion: ReduceMotion.System }),
          withTiming(1.1, { duration: 110, reduceMotion: ReduceMotion.System }),
          withTiming(1, { duration: 100, reduceMotion: ReduceMotion.System }),
        ),
      );
    }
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

  const reparentGoal = async (parentId: string | null) => {
    if (inFlight.current || !canReorderGoals(session)) return;
    void Haptics.selectionAsync();
    inFlight.current = true;
    setPending(true);
    await session
      .save({ action: "reorderGoal", id: goal.id, parentId, beforeId: null })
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

  const canReparent = canReorderGoals(session);
  const nestTargets = canReparent
    ? session.workspace.goals.filter((candidate) =>
        canNestGoal(session.workspace, goal.id, candidate.id),
      )
    : [];

  const menuActions: MenuAction[] = [
    ...(session.openGoal ? [{ id: GOAL_DETAIL_EVENT, title: tCopy.detail }] : []),
    ...actions.map((action) => ({ id: action, title: copy[action] })),
  ];
  if (canReparent && canPromoteGoal(goal)) {
    menuActions.push({
      id: GOAL_PROMOTE_EVENT,
      title: gt`Move to top level`,
      image: "arrow.turn.left.up",
    });
  }
  if (nestTargets.length > 0) {
    menuActions.push({
      id: "pavra-goal-nest-menu",
      title: gt`Move into goal`,
      image: "arrow.uturn.forward",
      subactions: nestTargets.map((target) => ({
        id: GOAL_NEST_EVENT_PREFIX + target.id,
        title: target.title,
      })),
    });
  }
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
      {reorderEnabled && onDragStart && onDragMove && onDragEnd && onStepMove ? (
        <GoalDragHandle
          title={goal.title}
          disabled={reorderBusy}
          canMoveUp={canMoveUp}
          canMoveDown={canMoveDown}
          onStart={onDragStart}
          onMove={onDragMove}
          onEnd={onDragEnd}
          onStep={onStepMove}
        />
      ) : null}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: goal.completed, disabled: locked || pending }}
        accessibilityLabel={goal.title}
        accessibilityHint={reason ?? (goal.completed ? copy.reopen : copy.markDone)}
        className={cn("min-h-12 w-11 pt-2 active:opacity-60", locked && "opacity-40")}
        disabled={locked || pending}
        onPress={() => void submit("toggle")}
      >
        <Animated.View style={checkAnimatedStyle}>
          <Check color={theme.timestampColor} size={24} />
        </Animated.View>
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
          if (event === GOAL_PROMOTE_EVENT) {
            void reparentGoal(null);
            return;
          }
          if (event.startsWith(GOAL_NEST_EVENT_PREFIX)) {
            const parentId = event.slice(GOAL_NEST_EVENT_PREFIX.length);
            if (nestTargets.some((target) => target.id === parentId)) {
              void reparentGoal(parentId);
            }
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
