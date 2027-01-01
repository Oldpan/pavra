import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  buildPendingRequestAnswers,
  canCancelPavraTask,
  canConfirmPavraTaskCancellation,
  canSubmitPendingInputInline,
  createTaskWorkerLinksAtom,
  isPavraTaskApprovalsSupported,
  isPavraTaskProgressSupported,
  pavraTaskStatusTone,
  selectPrimaryPavraTask,
  setPendingQuestionText,
  togglePendingQuestionOption,
  type PavraPendingInputDraft,
  type PavraTaskTone,
  type PavraTaskWorkerLink,
} from "@t3tools/client-runtime/pavra/taskProgress";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isPavraAgentThread,
  isPavraTaskSettled,
  type PavraTaskPendingRequest,
  type PavraTaskRespondDecision,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  type TextInputRef,
  View,
} from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";

const taskWorkerLinks = createTaskWorkerLinksAtom({
  presentations: environmentPresentations.presentationsAtom,
  canRead: (id) => projectEnvironment.pavraTaskDetails.permissionAtom(id),
  details: projectEnvironment.pavraTaskDetailsAtom,
});

function statusToneColors(theme: Theme, tone: PavraTaskTone) {
  switch (tone) {
    case "working":
      return { background: theme.workingHalo, dot: theme.working, text: theme.working };
    case "pending":
      return { background: theme.subtle, dot: theme.primary, text: theme.secondary };
    case "warning":
      return {
        background: theme.warningBackground,
        dot: theme.warningForeground,
        text: theme.warningForeground,
      };
    case "completed":
      return { background: theme.subtle, dot: theme.done, text: theme.done };
    case "failed":
      return {
        background: theme.dangerBackground,
        dot: theme.danger,
        text: theme.danger,
      };
    case "cancelled":
      return { background: theme.subtle, dot: theme.muted, text: theme.muted };
  }
}

function PavraTaskStatusBadge(props: {
  readonly status: PavraTaskSummary["status"];
  readonly label: string;
}) {
  const theme = useTheme();
  const colors = statusToneColors(theme, pavraTaskStatusTone(props.status));
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 3,
        paddingBottom: 3,
        flexShrink: 0,
      }}
      style={{ background: colors.background, cornerRadius: 999 }}
    >
      <View
        layout={{ width: 6, height: 6, flexShrink: 0 }}
        style={{ background: colors.dot, cornerRadius: 3 }}
      />
      <Text fontSize={11} fontWeight="bold" color={colors.text} numberOfLines={1}>
        {props.label}
      </Text>
    </View>
  );
}

function usePavraTimeFormatter() {
  const formattingLocale = useFormattingLocale();
  return useMemo(() => createMessageTimeFormatter(undefined, formattingLocale), [formattingLocale]);
}

function useSupportsProgress(threadRef: ScopedThreadRef) {
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const canRead = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
  );
  return (
    canRead && isPavraTaskProgressSupported({ threadId: threadRef.threadId, serverConfig: config })
  );
}

export function PavraTaskProgressCard(threadRef: ScopedThreadRef) {
  if (!isPavraAgentThread(threadRef.threadId)) return null;
  return <PermissionGate threadRef={threadRef} />;
}

function PermissionGate({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const allowed = useSupportsProgress(threadRef);
  const focused = useIsFocused();
  return allowed && focused ? (
    <TaskList
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId])}
      threadRef={threadRef}
    />
  ) : null;
}

function TaskMetadata({ task }: { readonly task: PavraTaskSummary }) {
  const theme = useTheme();
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const formatTime = usePavraTimeFormatter();
  const statusLabel =
    task.status === "waiting" && task.pendingAttention === "approval"
      ? copy.waitingApproval
      : task.status === "waiting" && task.pendingAttention === "input"
        ? copy.waitingInput
        : pavraTaskStatusLabel(task.status, m);
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {task.originChatId ? (
        <Text fontSize={11} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
          {task.originChatTitle ?? copy.fromSideChat}
        </Text>
      ) : null}
      {task.workerName ? (
        <Text fontSize={11} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
          @{task.workerName}
        </Text>
      ) : null}
      <Icon name="server.rack" size={12} color={theme.iconMuted} />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.secondary}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {task.machineName ?? copy.unknownMachine}
      </Text>
      <PavraTaskStatusBadge status={task.status} label={statusLabel} />
      {task.updatedAt ? (
        <Text fontSize={11} color={theme.muted} numberOfLines={1}>
          {formatTime(task.updatedAt)}
        </Text>
      ) : null}
    </View>
  );
}

function ProgressError({ retry }: { readonly retry: () => void }) {
  const theme = useTheme();
  const copy = pavraTaskCopy(useMessages());
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", padding: 12, gap: 8 }}>
      <Text fontSize={13} color={theme.danger} numberOfLines={0} layout={{ flex: 1, minWidth: 0 }}>
        {copy.progressError}
      </Text>
      <Button label={copy.retry} tone="secondary" compact onPress={retry} />
    </View>
  );
}

function useSupportsApprovals(threadRef: ScopedThreadRef) {
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const canRespond = useAtomValue(
    projectEnvironment.pavraRespondTaskRequest.permissionAtom(threadRef.environmentId),
  );
  return canRespond && isPavraTaskApprovalsSupported(config);
}

function ControlledNitroTextInput({
  value,
  placeholder,
  disabled,
  onChangeText,
}: {
  readonly value: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onChangeText: (text: string) => void;
}) {
  const theme = useTheme();
  const inputRef = useRef<TextInputRef>(null);
  const lastTextRef = useRef(value);
  useLayoutEffect(() => {
    if (value !== lastTextRef.current) {
      lastTextRef.current = value;
      inputRef.current?.setText(value);
    }
  }, [value]);
  return (
    <TextInput
      ref={inputRef}
      placeholder={placeholder}
      defaultValue={value}
      onTextChanged={(change) => {
        if (change.text === lastTextRef.current) return;
        lastTextRef.current = change.text;
        onChangeText(change.text);
      }}
      onBeforeTextChange={(edit) => (disabled ? edit.text : edit.proposedText)}
      layout={{ height: 40, paddingLeft: 10, paddingRight: 10, borderWidth: 1 }}
      style={{
        background: theme.inputBackground,
        borderColor: theme.inputBorder,
        cornerRadius: 10,
      }}
    />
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
  const theme = useTheme();
  const copy = pavraTaskCopy(useMessages());
  const registry = useContext(RegistryContext);
  const refreshTasks = useAtomRefresh(projectEnvironment.pavraTasksAtom(threadRef));
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<PavraPendingInputDraft>({});
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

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
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraRespondTaskRequest,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          taskId,
          requestId: request.requestId,
          decision,
          assistantThreadId: threadRef.threadId,
        },
      },
      { reportFailure: false },
    );
    if (!mounted.current) return;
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
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraRespondTaskRequest,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          taskId,
          requestId: request.requestId,
          answers,
          assistantThreadId: threadRef.threadId,
        },
      },
      { reportFailure: false },
    );
    if (!mounted.current) return;
    setSubmitting(false);
    if (outcome._tag === "Failure") {
      setErrorMessage(copy.inputFailed);
      refreshTaskState();
    }
  };

  const allowForTask = !isInput && request.kind !== "mcp-elicitation";

  return (
    <View
      layout={{
        gap: 8,
        padding: 10,
        borderWidth: 1,
        ...(inline ? { marginLeft: 10, marginRight: 10, marginBottom: 10 } : {}),
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.borderSubtle,
        cornerRadius: 12,
      }}
    >
      <View layout={{ gap: 2 }}>
        <Text fontSize={11} fontWeight="bold" color={theme.warningForeground}>
          {isInput ? copy.inputNeeded : copy.approvalNeeded}
        </Text>
        <Text fontSize={13} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {request.title}
        </Text>
        {request.summary ? (
          <Text fontSize={12} lineHeight={17} color={theme.secondary} numberOfLines={0}>
            {request.summary}
          </Text>
        ) : null}
      </View>
      {request.command ? (
        <View layout={{ gap: 2 }}>
          <Text fontSize={11} fontWeight="medium" color={theme.muted}>
            {copy.commandLabel}
          </Text>
          <View layout={{ padding: 8 }} style={{ background: theme.card, cornerRadius: 8 }}>
            <Text fontSize={11} color={theme.foreground} numberOfLines={0}>
              {request.command}
            </Text>
          </View>
        </View>
      ) : null}
      {request.filePaths && request.filePaths.length > 0 ? (
        <View layout={{ gap: 2 }}>
          <Text fontSize={11} fontWeight="medium" color={theme.muted}>
            {copy.filesLabel}
          </Text>
          {request.filePaths.map((filePath) => (
            <Text key={filePath} fontSize={11} color={theme.foreground} numberOfLines={1}>
              {filePath}
            </Text>
          ))}
        </View>
      ) : null}
      {isInput ? (
        <View layout={{ gap: 8 }}>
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
                <View key={question.id} layout={{ gap: 6 }}>
                  {question.header ? (
                    <Text fontSize={11} fontWeight="medium" color={theme.muted} numberOfLines={0}>
                      {question.header}
                    </Text>
                  ) : null}
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={0}
                  >
                    {question.question}
                  </Text>
                  {question.options && question.options.length > 0 ? (
                    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {question.options.map((option) => {
                        const isSelected = selectedValues.includes(option.label);
                        return (
                          <Button
                            key={option.label}
                            label={option.label}
                            tone={isSelected ? "primary" : "secondary"}
                            compact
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
                          />
                        );
                      })}
                    </View>
                  ) : null}
                  {!question.options || question.options.length === 0 || !multi ? (
                    <ControlledNitroTextInput
                      placeholder={copy.answerPlaceholder}
                      disabled={submitting}
                      value={
                        question.options && question.options.length > 0
                          ? customValue
                          : (selectedValues[0] ?? "")
                      }
                      onChangeText={(text) =>
                        setDraft((current) => setPendingQuestionText(current, question.id, text))
                      }
                    />
                  ) : null}
                </View>
              );
            })
          ) : (
            <Text fontSize={12} lineHeight={17} color={theme.secondary} numberOfLines={0}>
              {copy.answerInWorkerThread}
            </Text>
          )}
          {errorMessage ? (
            <Text fontSize={12} color={theme.danger} numberOfLines={0}>
              {errorMessage}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {inlineInputSupported ? (
              <Button
                label={submitting ? copy.sendingDecision : copy.submitAnswer}
                tone="primary"
                compact
                disabled={submitting || !answers}
                onPress={() => void sendAnswers()}
              />
            ) : null}
            <Button
              label={copy.deny}
              tone="danger"
              compact
              disabled={submitting}
              onPress={() => void sendDecision("deny")}
            />
          </View>
        </View>
      ) : (
        <>
          {errorMessage ? (
            <Text fontSize={12} color={theme.danger} numberOfLines={0}>
              {errorMessage}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              label={submitting ? copy.sendingDecision : copy.approveOnce}
              tone="primary"
              compact
              disabled={submitting}
              onPress={() => void sendDecision("approve")}
            />
            {allowForTask ? (
              <Button
                label={copy.allowForTask}
                tone="secondary"
                compact
                disabled={submitting}
                onPress={() => void sendDecision("approve_for_task")}
              />
            ) : null}
            <Button
              label={copy.deny}
              tone="danger"
              compact
              disabled={submitting}
              onPress={() => void sendDecision("deny")}
            />
          </View>
        </>
      )}
    </View>
  );
}

function TaskList({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const formatTime = usePavraTimeFormatter();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const approvalsEnabled = useSupportsApprovals(threadRef);
  const tasksAtom = projectEnvironment.pavraTasksAtom(threadRef);
  const progress = useAtomValue(tasksAtom);
  const retry = useAtomRefresh(tasksAtom);
  const [expanded, setExpanded] = useState(false);
  if (progress._tag === "Failure") return <ProgressError retry={retry} />;
  if (progress._tag !== "Success" || progress.value.length === 0) return null;
  const tasks = progress.value;
  const allFinished = tasks.every((task) => isPavraTaskSettled(task.status));
  const latest = tasks[0]!;
  const openTask = (taskId: string) => {
    dismissKeyboard();
    navigation.push("PavraTaskDetail", {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      taskId,
    });
  };

  if (allFinished && !expanded) {
    const colors = statusToneColors(theme, pavraTaskStatusTone(latest.status));
    const latestTime = latest.updatedAt ? formatTime(latest.updatedAt) : null;
    return (
      <View
        layout={{ flexDirection: "row", alignItems: "center", borderWidth: 1, overflow: "hidden" }}
        style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 16 }}
      >
        <Pressable
          onPress={() => setExpanded(true)}
          layout={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <View
            layout={{ width: 6, height: 6, flexShrink: 0 }}
            style={{ background: colors.dot, cornerRadius: 3 }}
          />
          {latest.originChatId ? (
            <Text
              fontSize={11}
              fontWeight="medium"
              color={theme.primaryText}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {latest.originChatTitle ?? copy.fromSideChat}
            </Text>
          ) : null}
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.secondary}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {latest.machineName ?? copy.unknownMachine}
          </Text>
          <Text
            fontSize={12}
            fontWeight="medium"
            color={colors.text}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {pavraTaskStatusLabel(latest.status, m)}
          </Text>
          {latestTime ? (
            <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 0 }}>
              {latestTime}
            </Text>
          ) : null}
          {tasks.length > 1 ? (
            <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 0 }}>
              · {String(tasks.length)}
            </Text>
          ) : null}
          <Icon name="chevron.down" size={11} color={theme.iconMuted} />
        </Pressable>
        <View
          layout={{ width: 1, alignSelf: "stretch" }}
          style={{ background: theme.borderSubtle }}
        />
        <Pressable
          onPress={() => openTask(latest.id)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 10,
            paddingRight: 12,
            paddingTop: 10,
            paddingBottom: 10,
            flexShrink: 0,
          }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {copy.view}
          </Text>
          <Icon name="chevron.right" size={11} color={theme.primaryText} />
        </Pressable>
      </View>
    );
  }

  const showHeader = tasks.length > 1 || (allFinished && expanded);
  const primaryTask = selectPrimaryPavraTask(tasks)!;
  const rows = (expanded ? tasks : [primaryTask]).map((task, index) => (
    <View key={task.id}>
      {index > 0 ? (
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      ) : null}
      <Pressable onPress={() => openTask(task.id)} layout={{ gap: 4, padding: 10 }}>
        <TaskMetadata task={task} />
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={14}
            lineHeight={19}
            color={theme.foreground}
            numberOfLines={expanded ? 2 : 1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {task.title}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {copy.view}
          </Text>
          <Icon name="chevron.right" size={11} color={theme.primaryText} />
        </View>
        {task.unreachable ? (
          <Text fontSize={12} lineHeight={16} color={theme.warningForeground} numberOfLines={0}>
            {copy.unreachable}
          </Text>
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
  ));
  return (
    <View
      layout={{ borderWidth: 1, overflow: "hidden" }}
      style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 16 }}
    >
      {showHeader ? (
        <Pressable
          onPress={() => setExpanded((current) => !current)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 7,
            paddingBottom: 7,
          }}
          style={{ background: theme.subtle }}
        >
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.secondary}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {tasks.length > 1 ? `${copy.tasks} · ${String(tasks.length)}` : copy.tasks}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} numberOfLines={1}>
            {expanded ? copy.less : copy.more}
          </Text>
          <Icon
            name={expanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.primaryText}
          />
        </Pressable>
      ) : null}
      {expanded && tasks.length > 1 ? (
        <ScrollView layout={{ flex: undefined, maxHeight: 196 }}>
          <ScrollViewContent layout={{ flexDirection: "column" }}>{rows}</ScrollViewContent>
        </ScrollView>
      ) : (
        rows
      )}
    </View>
  );
}

export function PavraTaskDetailScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PavraTaskDetail"];
  const supported = useSupportsProgress(params);
  const focused = useIsFocused();
  useEffect(() => {
    if (!supported && focused) navigation.goBack();
  }, [supported, focused, navigation]);
  if (!supported || !focused) return null;
  return (
    <PavraTaskDetailContent
      key={JSON.stringify([params.environmentId, params.threadId, params.taskId])}
      {...params}
    />
  );
}

function PavraTaskDetailContent(props: DetailRoutes["PavraTaskDetail"]) {
  const theme = useTheme();
  const copy = pavraTaskCopy(useMessages());
  const registry = useContext(RegistryContext);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const tasksAtom = projectEnvironment.pavraTasksAtom(props);
  const progress = useAtomValue(tasksAtom);
  const refreshTasks = useAtomRefresh(tasksAtom);
  const task =
    progress._tag === "Success"
      ? (progress.value.find((item) => item.id === props.taskId) ?? null)
      : null;
  const detailsAtom = projectEnvironment.pavraTaskDetailsAtom(props, task);
  const workerLinksAtom = taskWorkerLinks(props, task);
  const result = useAtomValue(detailsAtom);
  const retry = useAtomRefresh(detailsAtom);
  const workers = useAtomValue(workerLinksAtom);
  const details = result._tag === "Success" ? result.value : null;
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(props.environmentId),
  );
  const approvalsEnabled = useSupportsApprovals(props);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const openingWorker = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (progress._tag === "Success" && !task && !openingWorker.current) navigation.goBack();
  }, [navigation, task, progress]);
  if (progress._tag === "Failure") return <ProgressError retry={refreshTasks} />;
  if (!task) return <ActivityIndicator layout={{ width: 20, height: 20 }} />;

  const originChatId = task.originChatId ?? details?.originChatId;
  const originChatTitle = task.originChatTitle ?? details?.originChatTitle;
  const pendingRequest =
    task.status === "waiting" ? (task.pendingRequest ?? details?.pendingRequest) : undefined;
  const cancellable = !originChatId && canCancel && canCancelPavraTask(task.status);
  const requestCancel = async () => {
    if (busy || !cancellable) return;
    setBusy(true);
    setFailed(false);
    const action = await showAlert(copy.confirmCancel, task.title + "\n\n" + copy.cancelWarning, [
      { title: copy.keepRunning, style: "cancel" },
      { title: copy.cancel, style: "destructive" },
    ]);
    if (!mounted.current) return;
    if (action !== 1 || !canConfirmPavraTaskCancellation(appAtomRegistry.get(tasksAtom), task.id)) {
      setBusy(false);
      return;
    }
    const outcome = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.pavraCancelTask,
      {
        environmentId: props.environmentId,
        input: { threadId: props.threadId, taskId: task.id },
      },
      { reportFailure: false },
    );
    if (outcome._tag === "Failure") {
      setBusy(false);
      setFailed(true);
    }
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
    navigation.replace("Thread", {
      environmentId: worker.environmentId,
      threadId: worker.threadId,
      title: worker.title,
      subtitle: "",
    });
  };
  const openOriginChat = () => {
    if (!originChatId || openingWorker.current || !mounted.current) return;
    openingWorker.current = true;
    navigation.replace("Thread", {
      environmentId: props.environmentId,
      threadId: originChatId,
      title: originChatTitle ?? copy.fromSideChat,
      subtitle: "",
    });
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={28}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        <TaskMetadata key="meta" task={task} />
        {approvalsEnabled && pendingRequest ? (
          <PavraTaskPendingRequestCard
            key={`pending:${pendingRequest.requestId}`}
            threadRef={props}
            taskId={task.id}
            request={pendingRequest}
            onRefreshDetails={retry}
          />
        ) : null}
        {originChatId ? (
          <View key="origin-chat" layout={{ gap: 10 }}>
            <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
              {copy.manageInSideChat}
            </Text>
            <Button
              label={copy.openSideChat}
              tone="secondary"
              icon="bubble.left"
              fullWidth
              onPress={openOriginChat}
            />
          </View>
        ) : null}
        {task.unreachable ? (
          <Text
            key="unreachable"
            fontSize={13}
            lineHeight={18}
            color={theme.warningForeground}
            numberOfLines={0}
          >
            {copy.unreachable}
          </Text>
        ) : null}
        {workers.length > 0 ? (
          <GroupedSection key="workers" title={copy.workers}>
            {workers.map((worker) => (
              <GroupedRow
                key={`${worker.environmentId}:${worker.threadId}`}
                icon="bubble.left"
                title={worker.title}
                chevron
                onPress={() => openWorker(worker)}
              />
            ))}
          </GroupedSection>
        ) : null}
        {details?.result ? (
          <GroupedSection key="report" title={copy.report}>
            <View layout={{ padding: 16 }}>
              <Text fontSize={15} lineHeight={22} color={theme.foreground} numberOfLines={0}>
                {details.result}
              </Text>
            </View>
          </GroupedSection>
        ) : null}
        <GroupedSection key="request" title={copy.request}>
          <View layout={{ padding: 16, gap: 10 }}>
            <Text fontSize={15} lineHeight={22} color={theme.foreground} numberOfLines={0}>
              {details?.text ?? task.title}
            </Text>
            {result._tag === "Initial" || result.waiting ? (
              <ActivityIndicator layout={{ width: 20, height: 20 }} />
            ) : !details ? (
              <>
                <Text fontSize={13} lineHeight={18} color={theme.danger} numberOfLines={0}>
                  {copy.loadError}
                </Text>
                <Button label={copy.retry} tone="secondary" compact onPress={retry} />
              </>
            ) : null}
          </View>
        </GroupedSection>
        {failed && cancellable ? (
          <Text key="error" fontSize={13} color={theme.danger} numberOfLines={0}>
            {copy.cancelError}
          </Text>
        ) : null}
        {cancellable ? (
          <Button
            key="cancel"
            label={copy.cancel}
            tone="danger"
            icon="xmark.circle"
            fullWidth
            disabled={busy}
            onPress={() => void requestCancel()}
          />
        ) : null}
      </ScrollPage>
    </View>
  );
}
