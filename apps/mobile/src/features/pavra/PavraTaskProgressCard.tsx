import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  readTaskDetailsMachineId,
  resolveTaskMachineId,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import {
  buildPendingRequestAnswers,
  canCancelPavraTask,
  canConfirmPavraTaskCancellation,
  canSubmitPendingInputInline,
  createTaskWorkerLinksAtom,
  isPavraTaskApprovalsSupported,
  isPavraTaskProgressSupported,
  pavraTaskStatusTone,
  resolveTaskSnapshot,
  selectPrimaryPavraTask,
  setPendingQuestionText,
  togglePendingQuestionOption,
  type PavraPendingInputDraft,
  type PavraTaskTone,
  type PavraTaskWorkerLink,
} from "@t3tools/client-runtime/pavra/taskProgress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isPavraTaskSettled,
  type PavraTaskPendingRequest,
  type PavraTaskRespondDecision,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import type { ServerConfig } from "@t3tools/contracts/server";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, Pressable, ScrollView, TextInput, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  LinearTransition,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";

import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { useAssistantSession } from "./AssistantActions";
import { linkedGoalsForTask, unlinkedGoalsForTask } from "./AssistantActivity.logic";
import { AssistantDeliveriesSection, AssistantTaskFollowUp } from "./AssistantDeliveries";
import {
  canDisplayDeliveries,
  canDisplayDeliveryCount,
  matchesAssistantThread,
  resolveFollowUpWork,
} from "./AssistantDeliveries.logic";

const taskWorkerLinks = createTaskWorkerLinksAtom({
  presentations: environmentPresentations.presentationsAtom,
  canRead: (id) => projectEnvironment.pavraTaskDetails.permissionAtom(id),
  details: projectEnvironment.pavraTaskDetailsAtom,
});

const STATUS_DOT_CLASS = {
  working: "bg-adaptive-sky-600-400",
  pending: "bg-primary",
  warning: "bg-warning-foreground",
  completed: "bg-adaptive-emerald-600-400",
  failed: "bg-danger-foreground",
  cancelled: "bg-foreground-muted",
} as const satisfies Record<PavraTaskTone, string>;

const STATUS_PILL_CLASS = {
  working: "bg-adaptive-sky-500-a25-400-a25",
  pending: "bg-subtle",
  warning: "bg-warning",
  completed: "bg-subtle",
  failed: "bg-danger",
  cancelled: "bg-subtle",
} as const satisfies Record<PavraTaskTone, string>;

const STATUS_TEXT_CLASS = {
  working: "text-adaptive-sky-600-400",
  pending: "text-foreground-secondary",
  warning: "text-warning-foreground",
  completed: "text-adaptive-emerald-600-400",
  failed: "text-danger-foreground",
  cancelled: "text-foreground-muted",
} as const satisfies Record<PavraTaskTone, string>;

function TaskWorkingPulseDot({ className }: { readonly className: string }) {
  const reducedMotion = Boolean(useReducedMotion());
  const opacity = useSharedValue(1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Pulses status dot only while task is actively working; cancelled on unmount/settle.
  useEffect(() => {
    if (reducedMotion) {
      opacity.set(1);
      return;
    }
    opacity.set(
      withRepeat(
        withSequence(
          withTiming(0.35, {
            duration: 650,
            easing: Easing.inOut(Easing.ease),
            reduceMotion: ReduceMotion.System,
          }),
          withTiming(1, {
            duration: 650,
            easing: Easing.inOut(Easing.ease),
            reduceMotion: ReduceMotion.System,
          }),
        ),
        -1,
        false,
      ),
    );
    return () => {
      cancelAnimation(opacity);
    };
  }, [opacity, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return <Animated.View className={className} style={animatedStyle} />;
}

function TaskExpandChevron({
  expanded,
  tintColorClassName,
}: {
  readonly expanded: boolean;
  readonly tintColorClassName: string;
}) {
  const rotation = useSharedValue(expanded ? 0 : -90);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Smoothly rotates disclosure chevron 200ms between collapsed (-90deg) and expanded (0deg).
  useEffect(() => {
    rotation.set(
      withTiming(expanded ? 0 : -90, {
        duration: 200,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [expanded, rotation]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View style={animatedStyle}>
      <SymbolView name="chevron.down" size={11} tintColorClassName={tintColorClassName} />
    </Animated.View>
  );
}

export function PavraTaskStatusBadge(props: {
  readonly status: PavraTaskSummary["status"];
  readonly label: string;
}) {
  const tone = pavraTaskStatusTone(props.status);
  return (
    <View
      className={cn(
        "shrink-0 flex-row items-center gap-1.5 rounded-full px-2 py-0.5",
        STATUS_PILL_CLASS[tone],
      )}
    >
      {tone === "working" ? (
        <TaskWorkingPulseDot
          className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[tone])}
        />
      ) : (
        <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[tone])} />
      )}
      <Text className={cn("font-t3-bold text-2xs", STATUS_TEXT_CLASS[tone])}>{props.label}</Text>
    </View>
  );
}

function usePavraTaskApprovalsEnabled(
  environmentId: EnvironmentId,
  serverConfig?: Pick<ServerConfig, "pavraTaskApprovals" | "pavraHost" | "pavraNode"> | null,
): boolean {
  const canRespond = useAtomValue(
    projectEnvironment.pavraRespondTaskRequest.permissionAtom(environmentId),
  );
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (!canRespond) return false;
  return isPavraTaskApprovalsSupported(
    serverConfig ?? presentations.get(environmentId)?.serverConfig,
  );
}

function PavraTaskPendingRequestCard({
  threadRef,
  taskId,
  request,
  inline = false,
  onRefreshDetails,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly request: PavraTaskPendingRequest;
  readonly inline?: boolean;
  readonly onRefreshDetails?: () => void;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const registry = useContext(RegistryContext);
  const refreshTasks = useAtomRefresh(projectEnvironment.pavraTasksAtom(threadRef));
  const respond = useAtomCommand(projectEnvironment.pavraRespondTaskRequest, {
    reportFailure: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<PavraPendingInputDraft>({});

  const refreshTaskState = () => {
    refreshTasks();
    if (onRefreshDetails) {
      onRefreshDetails();
    } else {
      registry.refresh(projectEnvironment.pavraTaskDetailsAtom(threadRef, taskId));
    }
  };

  const sendDecision = async (decision: PavraTaskRespondDecision) => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    const outcome = await respond({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        taskId,
        requestId: request.requestId,
        decision,
        assistantThreadId: threadRef.threadId,
      },
    });
    setSubmitting(false);
    if (outcome._tag === "Failure") {
      setErrorMessage(copy.approvalFailed);
      refreshTaskState();
    }
  };

  const isInput = request.attention === "input";
  const inlineInputSupported = isInput && canSubmitPendingInputInline(request);
  const answers = inlineInputSupported ? buildPendingRequestAnswers(request, draft) : null;

  const sendAnswers = async () => {
    if (submitting || !answers) return;
    setSubmitting(true);
    setErrorMessage(null);
    const outcome = await respond({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        taskId,
        requestId: request.requestId,
        answers,
        assistantThreadId: threadRef.threadId,
      },
    });
    setSubmitting(false);
    if (outcome._tag === "Failure") {
      setErrorMessage(copy.inputFailed);
      refreshTaskState();
    }
  };

  const allowForTask = !isInput && request.kind !== "mcp-elicitation";

  return (
    <View
      className={cn(
        "gap-2 rounded-xl border border-warning-foreground/30 bg-warning/20 px-3 py-2.5",
        inline && "mx-3 mb-2.5",
      )}
    >
      <View className="flex-row items-start gap-2">
        <SymbolView
          name="exclamationmark.triangle"
          size={15}
          tintColorClassName="accent-warning-foreground"
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-t3-bold text-2xs text-warning-foreground">
            {isInput ? copy.inputNeeded : copy.approvalNeeded}
          </Text>
          <Text className="font-t3-medium text-sm leading-snug text-foreground">
            {request.title}
          </Text>
          {request.summary ? (
            <Text className="text-xs leading-relaxed text-foreground-secondary">
              {request.summary}
            </Text>
          ) : null}
        </View>
      </View>
      {request.command ? (
        <View className="gap-1">
          <Text className="font-t3-medium text-2xs text-foreground-muted">{copy.commandLabel}</Text>
          <View className="rounded-lg bg-card px-2.5 py-1.5">
            <Text selectable className="font-t3-mono text-xs text-foreground">
              {request.command}
            </Text>
          </View>
        </View>
      ) : null}
      {request.filePaths && request.filePaths.length > 0 ? (
        <View className="gap-0.5">
          <Text className="font-t3-medium text-2xs text-foreground-muted">{copy.filesLabel}</Text>
          {request.filePaths.map((filePath) => (
            <Text
              key={filePath}
              numberOfLines={1}
              className="font-t3-mono text-2xs text-foreground"
            >
              {filePath}
            </Text>
          ))}
        </View>
      ) : null}
      {isInput ? (
        <View className="gap-2">
          {inlineInputSupported && request.questions ? (
            request.questions.map((question) => {
              const selectedValues = draft[question.id] ?? [];
              const multi = question.multiSelect === true;
              const optionLabels = new Set((question.options ?? []).map((opt) => opt.label));
              const customValue =
                !multi && selectedValues.length === 1 && !optionLabels.has(selectedValues[0]!)
                  ? selectedValues[0]!
                  : "";
              return (
                <View key={question.id} className="gap-1.5">
                  {question.header ? (
                    <Text className="font-t3-medium text-2xs text-foreground-muted">
                      {question.header}
                    </Text>
                  ) : null}
                  <Text className="font-t3-medium text-xs text-foreground">
                    {question.question}
                  </Text>
                  {question.options && question.options.length > 0 ? (
                    <View className="flex-row flex-wrap gap-1.5">
                      {question.options.map((option) => {
                        const isSelected = selectedValues.includes(option.label);
                        return (
                          <Pressable
                            key={option.label}
                            accessibilityRole="button"
                            accessibilityState={{ selected: isSelected, disabled: submitting }}
                            disabled={submitting}
                            onPress={() =>
                              setDraft((current) =>
                                togglePendingQuestionOption(
                                  current,
                                  question.id,
                                  option.label,
                                  multi,
                                ),
                              )
                            }
                            className={cn(
                              "min-h-9 items-center justify-center rounded-full border px-3 py-1.5 active:opacity-75",
                              isSelected
                                ? "border-primary bg-primary"
                                : "border-border-subtle bg-card",
                            )}
                          >
                            <Text
                              className={cn(
                                "font-t3-medium text-xs",
                                isSelected ? "text-primary-foreground" : "text-foreground",
                              )}
                            >
                              {option.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                  {!question.options || question.options.length === 0 || !multi ? (
                    <TextInput
                      editable={!submitting}
                      placeholder={copy.answerPlaceholder}
                      value={
                        question.options && question.options.length > 0
                          ? customValue
                          : (selectedValues[0] ?? "")
                      }
                      onChangeText={(text) =>
                        setDraft((current) => setPendingQuestionText(current, question.id, text))
                      }
                      className="min-h-10 rounded-xl border border-border-subtle bg-card px-3 py-2 text-sm text-foreground"
                    />
                  ) : null}
                </View>
              );
            })
          ) : (
            <Text className="text-xs leading-relaxed text-foreground-secondary">
              {copy.answerInWorkerThread}
            </Text>
          )}
          {errorMessage ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {errorMessage}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            {inlineInputSupported ? (
              <Button
                size="compact"
                tone="primary"
                label={submitting ? copy.sendingDecision : copy.submitAnswer}
                disabled={submitting || !answers}
                onPress={() => void sendAnswers()}
              />
            ) : null}
            <Button
              size="compact"
              tone="danger"
              label={copy.deny}
              disabled={submitting}
              onPress={() => void sendDecision("deny")}
            />
          </View>
        </View>
      ) : (
        <>
          {errorMessage ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {errorMessage}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              label={submitting ? copy.sendingDecision : copy.approveOnce}
              disabled={submitting}
              onPress={() => void sendDecision("approve")}
            />
            {allowForTask ? (
              <Button
                size="compact"
                tone="secondary"
                label={copy.allowForTask}
                disabled={submitting}
                onPress={() => void sendDecision("approve_for_task")}
              />
            ) : null}
            <Button
              size="compact"
              tone="danger"
              label={copy.deny}
              disabled={submitting}
              onPress={() => void sendDecision("deny")}
            />
          </View>
        </>
      )}
    </View>
  );
}

export function PavraTaskProgressCard(
  props: ScopedThreadRef & {
    readonly serverConfig: Pick<
      ServerConfig,
      "pavraMachine" | "pavraNode" | "pavraHost" | "pavraAssistant" | "pavraTaskApprovals"
    > | null;
  },
) {
  const binding = useAssistantSession();
  const review =
    binding &&
    binding.session.threadRef.threadId === props.threadId &&
    binding.session.threadRef.environmentId === props.environmentId
      ? binding.review
      : null;
  if (!isPavraTaskProgressSupported(props)) return <TaskPanel review={review} />;
  return (
    <TaskPermissionGate
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      serverConfig={props.serverConfig}
      review={review}
    />
  );
}

function TaskPanel({
  review,
  children,
}: {
  readonly review: ReactNode;
  readonly children?: ReactNode;
}) {
  if (!review && !children) return null;
  return (
    <Animated.View
      layout={LinearTransition.duration(200).reduceMotion(ReduceMotion.System)}
      className="mx-3 mb-2 overflow-hidden rounded-2xl border border-border-subtle bg-card"
    >
      {review}
      {review && children ? <View className="mx-3 border-t border-border-subtle" /> : null}
      {children}
    </Animated.View>
  );
}

interface TaskListProps {
  readonly threadRef: ScopedThreadRef;
  readonly serverConfig: Pick<
    ServerConfig,
    "pavraMachine" | "pavraNode" | "pavraHost" | "pavraAssistant" | "pavraTaskApprovals"
  > | null;
  readonly review: ReactNode;
}

function TaskPermissionGate({ threadRef, serverConfig, review }: TaskListProps) {
  const focused = useIsFocused();
  const canRead = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
  );
  if (!focused) return null;
  if (!canRead) return <TaskPanel review={review} />;
  return (
    <TaskList
      review={review}
      serverConfig={serverConfig}
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId])}
      threadRef={threadRef}
    />
  );
}

function TaskList({ threadRef, serverConfig, review }: TaskListProps) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const wcopy = pavraWorkCopy(m);
  const assistant = useAssistantSession();
  const matchingSession = matchesAssistantThread(assistant?.session ?? null, threadRef)
    ? assistant!.session
    : null;
  const canFetchDelivery = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(threadRef.environmentId),
  );
  const canAuthorizeDelivery = useAtomValue(
    projectEnvironment.pavraAuthorizeDelivery.permissionAtom(threadRef.environmentId),
  );
  const approvalsEnabled = usePavraTaskApprovalsEnabled(threadRef.environmentId, serverConfig);
  const canReadDeliveries = canFetchDelivery && canAuthorizeDelivery;
  const tasksAtom = projectEnvironment.pavraTasksAtom(threadRef);
  const progress = useAtomValue(tasksAtom);
  const retry = useAtomRefresh(tasksAtom);
  const [expanded, setExpanded] = useState(false);
  const [selectedId, select] = useState<string | null>(null);
  const formatTime = useMessageTimeFormatter();

  if (progress._tag === "Failure") {
    return (
      <TaskPanel review={review}>
        <View className="flex-row items-center gap-2 px-3 py-2">
          <Text accessibilityRole="alert" className="min-w-0 flex-1 text-xs text-danger-foreground">
            {copy.progressError}
          </Text>
          <Button label={copy.retry} size="compact" onPress={retry} />
        </View>
      </TaskPanel>
    );
  }
  if (progress._tag !== "Success" || progress.value.length === 0)
    return <TaskPanel review={review} />;
  const tasks = progress.value;
  const selected = tasks.find((task) => task.id === selectedId);
  const allFinished = tasks.every((task) => isPavraTaskSettled(task.status));
  const latest = tasks[0]!;
  const openTask = (taskId: string) => {
    Keyboard.dismiss();
    select(taskId);
  };

  if (allFinished && !expanded) {
    const latestMachine = latest.machineName ?? copy.unknownMachine;
    const latestStatus =
      latest.status === "waiting" && latest.pendingAttention === "approval"
        ? copy.waitingApproval
        : latest.status === "waiting" && latest.pendingAttention === "input"
          ? copy.waitingInput
          : pavraTaskStatusLabel(latest.status, m);
    const latestTone = pavraTaskStatusTone(latest.status);
    const latestTime = latest.updatedAt ? formatTime(latest.updatedAt) : null;
    const latestDeliveryCount = canDisplayDeliveryCount({
      session: matchingSession,
      threadRef,
      hasPermission: canReadDeliveries,
      deliveryCount: latest.deliveryCount,
    })
      ? latest.deliveryCount!
      : 0;
    return (
      <>
        <TaskPanel review={review}>
          <View className="flex-row items-center">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={[
                copy.more,
                latest.workerName ? `@${latest.workerName}` : null,
                latestMachine,
                latestStatus,
                latestDeliveryCount > 0 ? `${wcopy.fileCount} ${latestDeliveryCount}` : null,
                latestTime,
                tasks.length > 1 ? String(tasks.length) : null,
              ]
                .filter(Boolean)
                .join(", ")}
              accessibilityState={{ expanded: false }}
              hitSlop={4}
              onPress={() => setExpanded(true)}
              className="min-h-10 min-w-0 flex-1 flex-row items-center gap-1.5 py-2 pl-3 pr-2 active:opacity-70"
            >
              <View
                className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[latestTone])}
              />
              {latest.originChatId ? (
                <View className="max-w-[30%] shrink rounded bg-primary/15 px-1.5 py-0.5">
                  <Text numberOfLines={1} className="font-t3-medium text-2xs text-primary-text">
                    {latest.originChatTitle ?? copy.fromSideChat}
                  </Text>
                </View>
              ) : null}
              {latest.workerName ? (
                <Text
                  numberOfLines={1}
                  className="max-w-[34%] shrink font-t3-medium text-xs text-foreground"
                >
                  @{latest.workerName}
                </Text>
              ) : null}
              <Text
                numberOfLines={1}
                className="max-w-[42%] shrink font-t3-medium text-xs text-foreground-secondary"
              >
                {latestMachine}
              </Text>
              <Text
                numberOfLines={1}
                className={cn("shrink font-t3-medium text-xs", STATUS_TEXT_CLASS[latestTone])}
              >
                {latestStatus}
              </Text>
              {latestDeliveryCount > 0 ? (
                <View className="shrink-0 flex-row items-center gap-0.5">
                  <SymbolView name="doc" size={11} tintColorClassName="accent-icon-muted" />
                  <Text
                    numberOfLines={1}
                    className="shrink-0 text-2xs text-foreground-muted tabular-nums"
                  >
                    {latestDeliveryCount}
                  </Text>
                </View>
              ) : null}
              {latestTime ? (
                <Text
                  numberOfLines={1}
                  className="shrink-0 text-2xs text-foreground-muted tabular-nums"
                >
                  {latestTime}
                </Text>
              ) : null}
              {!review && tasks.length > 1 ? (
                <Text
                  numberOfLines={1}
                  className="shrink-0 text-2xs text-foreground-muted tabular-nums"
                >
                  · {tasks.length}
                </Text>
              ) : null}
              <SymbolView name="chevron.down" size={11} tintColorClassName="accent-icon-muted" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={[
                copy.view,
                latestMachine,
                latestStatus,
                latestDeliveryCount > 0 ? `${wcopy.fileCount} ${latestDeliveryCount}` : null,
                latestTime,
                latest.title,
              ]
                .filter(Boolean)
                .join(", ")}
              hitSlop={4}
              onPress={() => openTask(latest.id)}
              className="min-h-10 shrink-0 flex-row items-center gap-1 border-l border-border-subtle py-2 pl-2.5 pr-3 active:opacity-70"
            >
              <Text numberOfLines={1} className="font-t3-medium text-xs text-primary-text">
                {copy.view}
              </Text>
              <SymbolView name="chevron.right" size={11} tintColorClassName="accent-primary-text" />
            </Pressable>
          </View>
        </TaskPanel>
        {selected ? (
          <PavraTaskSheet
            key={selected.id}
            task={selected}
            threadRef={threadRef}
            time={selected.updatedAt ? formatTime(selected.updatedAt) : null}
            onClose={() => select(null)}
          />
        ) : null}
      </>
    );
  }

  const compactToggle = !!review && !expanded && tasks.length > 1;
  const showHeader = !compactToggle && (tasks.length > 1 || (allFinished && expanded));
  const primaryTask = selectPrimaryPavraTask(tasks)!;
  const visibleTasks = expanded ? tasks : [primaryTask];
  const rows = visibleTasks.map((task, index) => {
    const machineName = task.machineName ?? copy.unknownMachine;
    const status =
      task.status === "waiting" && task.pendingAttention === "approval"
        ? copy.waitingApproval
        : task.status === "waiting" && task.pendingAttention === "input"
          ? copy.waitingInput
          : pavraTaskStatusLabel(task.status, m);
    const time = task.updatedAt ? formatTime(task.updatedAt) : null;
    const deliveryCount = canDisplayDeliveryCount({
      session: matchingSession,
      threadRef,
      hasPermission: canReadDeliveries,
      deliveryCount: task.deliveryCount,
    })
      ? task.deliveryCount!
      : 0;
    return (
      <View key={task.id} className={cn(index > 0 && "border-t border-border-subtle")}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[
            copy.view,
            task.workerName ? `@${task.workerName}` : null,
            machineName,
            status,
            deliveryCount > 0 ? `${wcopy.fileCount} ${deliveryCount}` : null,
            time,
            task.title,
            task.unreachable ? copy.unreachable : null,
          ]
            .filter(Boolean)
            .join(", ")}
          onPress={() => openTask(task.id)}
          className="gap-1 px-3 py-2 active:opacity-75"
        >
          <View className="flex-row items-center gap-1.5">
            <Text
              numberOfLines={expanded ? 2 : 1}
              className="min-w-0 flex-1 font-t3-medium text-sm leading-snug text-foreground"
            >
              {task.title}
            </Text>
            {!compactToggle && (
              <Text
                numberOfLines={1}
                className="max-w-[40%] font-t3-medium text-xs text-primary-text"
              >
                {copy.view}
              </Text>
            )}
            <SymbolView name="chevron.right" size={11} tintColorClassName="accent-primary-text" />
          </View>
          <View className="flex-row flex-wrap items-center gap-1.5">
            {task.originChatId ? (
              <View className="max-w-[40%] rounded bg-primary/15 px-1.5 py-0.5">
                <Text numberOfLines={1} className="font-t3-medium text-2xs text-primary-text">
                  {task.originChatTitle ?? copy.fromSideChat}
                </Text>
              </View>
            ) : null}
            {task.workerName ? (
              <View className="rounded bg-subtle px-1.5 py-0.5">
                <Text numberOfLines={1} className="font-t3-medium text-2xs text-foreground">
                  @{task.workerName}
                </Text>
              </View>
            ) : null}
            <SymbolView name="server.rack" size={12} tintColorClassName="accent-icon-muted" />
            <Text
              numberOfLines={1}
              className="max-w-[46%] shrink font-t3-medium text-xs text-foreground-secondary"
            >
              {machineName}
            </Text>
            {task.workerKind === "sandbox" ? (
              <Text className="text-2xs text-foreground-muted">{copy.sandbox}</Text>
            ) : null}
            {task.handoffMode === "batch" || task.handoffMode === "silent" ? (
              <View className="rounded bg-subtle px-1.5 py-0.5">
                <Text className="text-2xs text-foreground-muted">
                  {task.handoffMode === "batch"
                    ? pavraProactiveCopy(m).handoffBadgeBatch
                    : pavraProactiveCopy(m).handoffBadgeSilent}
                </Text>
              </View>
            ) : null}
            <PavraTaskStatusBadge status={task.status} label={status} />
            {deliveryCount > 0 ? (
              <View className="shrink-0 flex-row items-center gap-0.5">
                <SymbolView name="doc" size={11} tintColorClassName="accent-icon-muted" />
                <Text className="text-2xs text-foreground-muted tabular-nums">{deliveryCount}</Text>
              </View>
            ) : null}
            {time && (!review || expanded) ? (
              <Text className="text-2xs text-foreground-muted tabular-nums">{time}</Text>
            ) : null}
          </View>
          {task.unreachable ? (
            <Text className="text-xs text-warning-foreground">{copy.unreachable}</Text>
          ) : null}
        </Pressable>
        {approvalsEnabled && task.status === "waiting" && task.pendingRequest ? (
          <PavraTaskPendingRequestCard
            key={`${task.id}:${task.pendingRequest.requestId}`}
            threadRef={threadRef}
            taskId={task.id}
            request={task.pendingRequest}
            inline
          />
        ) : null}
      </View>
    );
  });

  return (
    <>
      <TaskPanel review={review}>
        {showHeader ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? copy.less : copy.more}
            accessibilityState={{ expanded }}
            hitSlop={4}
            onPress={() => setExpanded((current) => !current)}
            className="flex-row items-center gap-2 border-b border-border-subtle px-3 py-1.5 active:opacity-70"
          >
            <Text
              className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-secondary"
              numberOfLines={1}
            >
              {tasks.length > 1 ? `${copy.tasks} · ${tasks.length}` : copy.tasks}
            </Text>
            <Text className="font-t3-medium text-xs text-primary-text">
              {expanded ? copy.less : copy.more}
            </Text>
            <TaskExpandChevron expanded={expanded} tintColorClassName="accent-primary-text" />
          </Pressable>
        ) : null}
        {compactToggle ? (
          <View className="flex-row items-center">
            <View className="min-w-0 flex-1">{rows}</View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copy.more}
              accessibilityState={{ expanded: false }}
              onPress={() => setExpanded(true)}
              className="size-11 items-center justify-center border-l border-border-subtle active:opacity-70"
            >
              <SymbolView name="chevron.up" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </View>
        ) : expanded && tasks.length > 1 ? (
          <ScrollView
            style={{ maxHeight: 196 }}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            {rows}
          </ScrollView>
        ) : (
          rows
        )}
      </TaskPanel>
      {selected ? (
        <PavraTaskSheet
          key={selected.id}
          task={selected}
          threadRef={threadRef}
          time={selected.updatedAt ? formatTime(selected.updatedAt) : null}
          onClose={() => select(null)}
        />
      ) : null}
    </>
  );
}

export function PavraTaskSheet({
  task: source,
  threadRef,
  time,
  fallbackTitle,
  onClose,
}: {
  readonly task: PavraTaskSummary | string;
  readonly threadRef: ScopedThreadRef;
  readonly time?: string | null;
  readonly fallbackTitle?: string;
  readonly onClose: (reason?: "open-worker") => void;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const activityCopy = pavraActivityCopy(m);
  const workspaceCopy = pavraWorkspaceCopy(m);
  const formatTime = useMessageTimeFormatter();
  const registry = useContext(RegistryContext);
  const openThread = useOpenLinkedThread();
  const assistant = useAssistantSession();
  const task = typeof source === "string" ? null : source;
  const detailsAtom = projectEnvironment.pavraTaskDetailsAtom(threadRef, source);
  const workerLinksAtom = taskWorkerLinks(threadRef, source);
  const result = useAtomValue(detailsAtom);
  const retry = useAtomRefresh(detailsAtom);
  const workers = useAtomValue(workerLinksAtom);
  const details = result._tag === "Success" ? result.value : null;
  const snapshot = resolveTaskSnapshot(source, details);
  const formattedTime = time ?? (snapshot.updatedAt ? formatTime(snapshot.updatedAt) : null);
  const cancel = useAtomCommand(projectEnvironment.pavraCancelTask, { reportFailure: false });
  const cancelPermission = projectEnvironment.pavraCancelTask.permissionAtom(
    threadRef.environmentId,
  );
  const canCancel = useAtomValue(cancelPermission);
  const canFetchDelivery = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(threadRef.environmentId),
  );
  const canAuthorizeDelivery = useAtomValue(
    projectEnvironment.pavraAuthorizeDelivery.permissionAtom(threadRef.environmentId),
  );
  const approvalsEnabled = usePavraTaskApprovalsEnabled(threadRef.environmentId);
  const matchingSession = matchesAssistantThread(assistant?.session ?? null, threadRef)
    ? assistant!.session
    : null;
  const resolvedMachine = resolveTaskMachineId({
    summaryMachineId: task?.machineId,
    detailsMachineId: readTaskDetailsMachineId(details),
  });
  const showDeliveries = canDisplayDeliveries({
    session: matchingSession,
    threadRef,
    hasPermission: canFetchDelivery && canAuthorizeDelivery,
    deliveries: details?.deliveries,
  });
  const followUp = resolveFollowUpWork({
    session: matchingSession,
    threadRef,
    status: snapshot.status,
    text: details?.text,
    machineId: resolvedMachine.ok ? (resolvedMachine.machineId ?? undefined) : undefined,
  });
  const cancelSent = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const linkInFlight = useRef(false);
  const openingWorker = useRef(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android can deliver a native confirmation after the task sheet was closed.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const originChatId = task?.originChatId ?? details?.originChatId;
  const originChatTitle = task?.originChatTitle ?? details?.originChatTitle;
  const session =
    !originChatId &&
    details &&
    assistant &&
    assistant.tasksSupported &&
    assistant.session.threadRef.environmentId === threadRef.environmentId &&
    assistant.session.threadRef.threadId === threadRef.threadId &&
    assistant.session.workspace.activity?.threadId === threadRef.threadId
      ? assistant.session
      : null;
  const activityLinks = session?.workspace.activity?.links ?? [];
  const chatArchived =
    session !== null &&
    session.workspace.chats.some((row) => row.threadId === threadRef.threadId && row.archived);
  const linkedGoals = session
    ? linkedGoalsForTask(activityLinks, session.workspace.goals, snapshot.taskId)
    : [];
  const unlinkedGoals =
    session && !chatArchived
      ? unlinkedGoalsForTask(activityLinks, session.workspace.goals, snapshot.taskId)
      : [];

  const toggleGoalLink = async (goalId: string, linked: boolean) => {
    if (!session || linkInFlight.current || (linked && chatArchived)) return;
    linkInFlight.current = true;
    setLinkBusy(true);
    await session
      .save({
        action: "goalTask",
        goalId,
        taskId: snapshot.taskId,
        linked,
      })
      .catch(() => false)
      .finally(() => {
        linkInFlight.current = false;
        if (mounted.current) setLinkBusy(false);
      });
  };

  const cancellable =
    !originChatId && task !== null && canCancel && canCancelPavraTask(task.status);
  const requestCancellation = () => {
    if (submitting || !cancellable) return;
    Dialog.confirm({
      title: copy.confirmCancel,
      message: task.title + "\n\n" + copy.cancelWarning,
      confirmText: copy.cancel,
      cancelText: copy.keepRunning,
      destructive: true,
      onConfirm: () => {
        if (
          !mounted.current ||
          cancelSent.current ||
          !registry.get(cancelPermission) ||
          !registry.get(
            projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
          ) ||
          !canConfirmPavraTaskCancellation(
            registry.get(projectEnvironment.pavraTasksAtom(threadRef)),
            task.id,
          )
        )
          return;
        cancelSent.current = true;
        setSubmitting(true);
        setFailed(false);
        void cancel({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, taskId: task.id },
        }).then((outcome) => {
          if (outcome._tag === "Failure" && mounted.current) {
            cancelSent.current = false;
            setSubmitting(false);
            setFailed(true);
          }
        });
      },
    });
  };
  const openWorker = (worker: PavraTaskWorkerLink) => {
    if (openingWorker.current || !mounted.current) return;
    const live = registry.get(workerLinksAtom);
    if (
      !live.some(
        (item) => item.environmentId === worker.environmentId && item.threadId === worker.threadId,
      )
    ) {
      return;
    }
    openingWorker.current = true;
    onClose("open-worker");
    openThread({ environmentId: worker.environmentId, threadId: worker.threadId });
  };
  const sheetTitle = task?.title ?? fallbackTitle ?? copy.report;
  return (
    <Sheet title={sheetTitle} onClose={onClose}>
      <SheetScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 16,
        }}
      >
        {snapshot.hasMachineName || snapshot.status !== null || formattedTime ? (
          <View className="flex-row flex-wrap items-center gap-2">
            {originChatId ? (
              <View className="max-w-[50%] rounded bg-primary/15 px-1.5 py-0.5">
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className="font-t3-medium text-primary-text"
                >
                  {originChatTitle ?? copy.fromSideChat}
                </Text>
              </View>
            ) : null}
            {(task?.workerName ?? details?.workerName) ? (
              <View className="rounded bg-subtle px-1.5 py-0.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground">
                  @{task?.workerName ?? details?.workerName}
                </Text>
              </View>
            ) : null}
            {snapshot.hasMachineName ? (
              <Text textRole="footnote" className="min-w-0 shrink text-foreground-secondary">
                {snapshot.machineName ?? copy.unknownMachine}
              </Text>
            ) : null}
            {(task?.workerKind ?? details?.workerKind) === "sandbox" ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {copy.sandbox}
              </Text>
            ) : null}
            {snapshot.status !== null ? (
              <PavraTaskStatusBadge
                status={snapshot.status}
                label={
                  snapshot.status === "waiting" &&
                  (task?.pendingAttention ?? details?.pendingAttention) === "approval"
                    ? copy.waitingApproval
                    : snapshot.status === "waiting" &&
                        (task?.pendingAttention ?? details?.pendingAttention) === "input"
                      ? copy.waitingInput
                      : pavraTaskStatusLabel(snapshot.status, m)
                }
              />
            ) : null}
            {formattedTime ? (
              <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                {formattedTime}
              </Text>
            ) : null}
          </View>
        ) : null}
        {snapshot.unreachable ? (
          <Text textRole="footnote" className="text-warning-foreground">
            {copy.unreachable}
          </Text>
        ) : null}
        {snapshot.waitingForMachine && !snapshot.pendingRequest ? (
          <Text textRole="footnote" className="text-foreground-secondary">
            {activityCopy.taskHint}
          </Text>
        ) : null}
        {approvalsEnabled && snapshot.waitingForMachine && snapshot.pendingRequest ? (
          <PavraTaskPendingRequestCard
            key={`${snapshot.taskId}:${snapshot.pendingRequest.requestId}`}
            threadRef={threadRef}
            taskId={snapshot.taskId}
            request={snapshot.pendingRequest}
            onRefreshDetails={retry}
          />
        ) : null}
        {originChatId ? (
          <ListSection title={copy.fromSideChat}>
            <View className="gap-2 px-4 py-3">
              <Text textRole="footnote" className="text-foreground-secondary">
                {copy.manageInSideChat}
              </Text>
              <Button
                size="compact"
                tone="secondary"
                icon="bubble.left"
                label={
                  originChatTitle ? `${copy.openSideChat} · ${originChatTitle}` : copy.openSideChat
                }
                onPress={() => {
                  onClose("open-worker");
                  openThread({
                    environmentId: threadRef.environmentId,
                    threadId: originChatId,
                  });
                }}
              />
            </View>
          </ListSection>
        ) : null}
        {workers.length > 0 ? (
          <ListSection title={copy.workers}>
            {workers.map((worker, index) => (
              <Pressable
                key={`${worker.environmentId}:${worker.threadId}`}
                accessibilityRole="button"
                accessibilityLabel={worker.title}
                onPress={() => openWorker(worker)}
                className={cn(
                  "min-h-11 flex-row items-center gap-2.5 px-4 py-2.5 active:opacity-70",
                  index > 0 && "border-t border-border-subtle",
                )}
              >
                <SymbolView
                  name="bubble.left"
                  size={16}
                  tintColorClassName="accent-foreground-secondary"
                />
                <Text
                  numberOfLines={2}
                  className="min-w-0 flex-1 font-t3-medium text-sm leading-snug text-foreground"
                >
                  {worker.workerName && !worker.title.startsWith(`@${worker.workerName}`)
                    ? `@${worker.workerName} · ${worker.title}`
                    : worker.title}
                </Text>
                <SymbolView name="chevron.right" size={13} tintColorClassName="accent-chevron" />
              </Pressable>
            ))}
          </ListSection>
        ) : null}
        {details?.result ? (
          <ListSection title={copy.report}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {details.result}
            </Text>
          </ListSection>
        ) : null}
        {showDeliveries && details?.deliveries ? (
          <AssistantDeliveriesSection
            key={`files:${threadRef.environmentId}:${threadRef.threadId}:${snapshot.taskId}`}
            threadRef={threadRef}
            taskId={snapshot.taskId}
            machineId={resolvedMachine.machineId}
            machineIdMismatch={!resolvedMachine.ok}
            crossChatTask={Boolean(originChatId)}
            deliveries={details.deliveries}
          />
        ) : null}
        <ListSection title={copy.request}>
          <View className="gap-3 px-4 py-3">
            {details?.text || task?.title || fallbackTitle ? (
              <Text selectable textRole="body" className="text-foreground">
                {details?.text ?? task?.title ?? fallbackTitle}
              </Text>
            ) : null}
            {result._tag === "Initial" || result.waiting ? (
              <AppActivityIndicator />
            ) : !details ? (
              <>
                <Text
                  accessibilityRole="alert"
                  textRole="footnote"
                  className="text-danger-foreground"
                >
                  {copy.loadError}
                </Text>
                <Button size="compact" tone="secondary" label={copy.retry} onPress={retry} />
              </>
            ) : null}
          </View>
        </ListSection>
        {followUp ? (
          <AssistantTaskFollowUp
            key={`follow-up:${threadRef.environmentId}:${threadRef.threadId}:${snapshot.taskId}`}
            followUp={followUp}
            onClose={onClose}
          />
        ) : null}
        {snapshot.history.length > 0 ? (
          <ListSection title={activityCopy.history}>
            <View className="px-4 py-2">
              {snapshot.history.map((entry, index) => {
                const tone = pavraTaskStatusTone(entry.status);
                const statusLabel = pavraTaskStatusLabel(entry.status, m);
                const entryTime = entry.at ? formatTime(entry.at) : null;
                return (
                  <View
                    key={entry.key}
                    className={cn(
                      "flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <View className="min-w-0 shrink flex-row items-center gap-2">
                      <View
                        className={cn("h-2 w-2 shrink-0 rounded-full", STATUS_DOT_CLASS[tone])}
                      />
                      <Text className="min-w-0 shrink text-sm text-foreground">{statusLabel}</Text>
                    </View>
                    {entryTime ? (
                      <Text className="text-xs text-foreground-muted tabular-nums">
                        {entryTime}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </ListSection>
        ) : null}
        {session && (linkedGoals.length > 0 || unlinkedGoals.length > 0) ? (
          <ListSection title={workspaceCopy.goals}>
            <View className="gap-2 px-4 py-3">
              {linkedGoals.map((goal) => (
                <View
                  key={goal.id}
                  className="min-h-11 flex-row items-center gap-2 border-b border-border-subtle py-1.5"
                >
                  <SymbolView
                    name="target"
                    size={16}
                    tintColorClassName="accent-foreground-secondary"
                  />
                  <Text
                    numberOfLines={2}
                    className={cn(
                      "min-w-0 flex-1 text-sm text-foreground",
                      goal.completed && "text-foreground-muted line-through",
                    )}
                  >
                    {goal.title}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${activityCopy.actions.unlinkTask} · ${goal.title}`}
                    accessibilityState={{ disabled: linkBusy }}
                    disabled={linkBusy}
                    hitSlop={4}
                    onPress={() => void toggleGoalLink(goal.id, false)}
                    className={cn(
                      "h-11 w-11 items-center justify-center active:opacity-60",
                      linkBusy && "opacity-40",
                    )}
                  >
                    <SymbolView
                      name="xmark"
                      size={16}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                </View>
              ))}
              {unlinkedGoals.length > 0 ? (
                <Menu
                  accessibilityLabel={activityCopy.chooseGoal}
                  title={activityCopy.chooseGoal}
                  actions={unlinkedGoals.map((goal) => ({
                    id: goal.id,
                    title: goal.title,
                  }))}
                  onPressAction={({ nativeEvent: { event } }) => {
                    if (unlinkedGoals.some((goal) => goal.id === event)) {
                      void toggleGoalLink(event, true);
                    }
                  }}
                >
                  <View
                    className={cn(
                      "min-h-11 flex-row items-center gap-2 py-1 active:opacity-60",
                      linkBusy && "opacity-40",
                    )}
                  >
                    <SymbolView name="link" size={16} tintColorClassName="accent-primary-text" />
                    <Text className="min-w-0 flex-1 font-t3-medium text-sm text-primary-text">
                      {activityCopy.link}
                    </Text>
                    <SymbolView
                      name="chevron.down"
                      size={12}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </View>
                </Menu>
              ) : null}
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {activityCopy.linkHint}
              </Text>
            </View>
          </ListSection>
        ) : null}
        {failed && cancellable ? (
          <Notice
            tone="danger"
            icon="exclamationmark.triangle"
            message={copy.cancelError}
            onDismiss={() => setFailed(false)}
          />
        ) : null}
        {cancellable ? (
          <Button
            fullWidth
            tone="danger"
            icon="xmark.circle"
            label={copy.cancel}
            loading={submitting}
            onPress={requestCancellation}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
