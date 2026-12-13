import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  canCancelPavraTask,
  canConfirmPavraTaskCancellation,
  isPavraTaskProgressSupported,
  pavraTaskStatusTone,
  type PavraTaskTone,
} from "@t3tools/client-runtime/pavra/taskProgress";
import {
  isPavraTaskSettled,
  type PavraTaskSummary,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";

import { cn } from "../../lib/cn";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";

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

function PavraTaskStatusBadge(props: {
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
      <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[tone])} />
      <Text className={cn("font-t3-bold text-2xs", STATUS_TEXT_CLASS[tone])}>{props.label}</Text>
    </View>
  );
}

export function PavraTaskProgressCard(
  props: ScopedThreadRef & {
    readonly serverConfig: Pick<ServerConfig, "pavraMachine" | "pavraAssistant"> | null;
  },
) {
  if (!isPavraTaskProgressSupported(props)) return null;
  return <TaskPermissionGate environmentId={props.environmentId} threadId={props.threadId} />;
}

function TaskPermissionGate(threadRef: ScopedThreadRef) {
  const focused = useIsFocused();
  const canRead = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(threadRef.environmentId),
  );
  if (!focused || !canRead) return null;
  return (
    <TaskList
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId])}
      threadRef={threadRef}
    />
  );
}

function TaskList({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const tasksAtom = projectEnvironment.pavraTasksAtom(threadRef);
  const progress = useAtomValue(tasksAtom);
  const retry = useAtomRefresh(tasksAtom);
  const [expanded, setExpanded] = useState(false);
  const [selectedId, select] = useState<string | null>(null);
  const formatTime = useMessageTimeFormatter();

  if (progress._tag === "Failure") {
    return (
      <View className="mx-3 mb-2 flex-row items-center gap-2 rounded-2xl border border-border-subtle bg-card px-3 py-2">
        <Text accessibilityRole="alert" className="min-w-0 flex-1 text-xs text-danger-foreground">
          {copy.progressError}
        </Text>
        <Button label={copy.retry} size="compact" onPress={retry} />
      </View>
    );
  }
  if (progress._tag !== "Success" || progress.value.length === 0) return null;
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
    const latestStatus = pavraTaskStatusLabel(latest.status, m);
    const latestTone = pavraTaskStatusTone(latest.status);
    const latestTime = latest.updatedAt ? formatTime(latest.updatedAt) : null;
    return (
      <>
        <View className="mx-3 mb-2 flex-row items-center overflow-hidden rounded-2xl border border-border-subtle bg-card">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[
              copy.more,
              latestMachine,
              latestStatus,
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
            {latestTime ? (
              <Text
                numberOfLines={1}
                className="shrink-0 text-2xs text-foreground-muted tabular-nums"
              >
                {latestTime}
              </Text>
            ) : null}
            {tasks.length > 1 ? (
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
            accessibilityLabel={[copy.view, latestMachine, latestStatus, latestTime, latest.title]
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

  const showHeader = tasks.length > 1 || (allFinished && expanded);
  const rows = (expanded ? tasks : tasks.slice(0, 1)).map((task, index) => {
    const machineName = task.machineName ?? copy.unknownMachine;
    const status = pavraTaskStatusLabel(task.status, m);
    const time = task.updatedAt ? formatTime(task.updatedAt) : null;
    return (
      <Pressable
        key={task.id}
        accessibilityRole="button"
        accessibilityLabel={[
          copy.view,
          machineName,
          status,
          time,
          task.title,
          task.unreachable ? copy.unreachable : null,
        ]
          .filter(Boolean)
          .join(", ")}
        onPress={() => openTask(task.id)}
        className={cn(
          "gap-1 px-3 py-2 active:opacity-75",
          index > 0 && "border-t border-border-subtle",
        )}
      >
        <View className="flex-row flex-wrap items-center gap-1.5">
          <SymbolView name="server.rack" size={12} tintColorClassName="accent-icon-muted" />
          <Text
            numberOfLines={1}
            className="max-w-[46%] shrink font-t3-medium text-xs text-foreground-secondary"
          >
            {machineName}
          </Text>
          <PavraTaskStatusBadge status={task.status} label={status} />
          {time ? (
            <Text className="text-2xs text-foreground-muted tabular-nums">{time}</Text>
          ) : null}
        </View>
        <View className="flex-row items-center gap-1.5">
          <Text
            numberOfLines={expanded ? 2 : 1}
            className="min-w-0 flex-1 text-sm leading-snug text-foreground"
          >
            {task.title}
          </Text>
          <Text numberOfLines={1} className="max-w-[40%] font-t3-medium text-xs text-primary-text">
            {copy.view}
          </Text>
          <SymbolView name="chevron.right" size={11} tintColorClassName="accent-primary-text" />
        </View>
        {task.unreachable ? (
          <Text className="text-xs text-warning-foreground">{copy.unreachable}</Text>
        ) : null}
      </Pressable>
    );
  });

  return (
    <>
      <View className="mx-3 mb-2 overflow-hidden rounded-2xl border border-border-subtle bg-card">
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
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={11}
              tintColorClassName="accent-primary-text"
            />
          </Pressable>
        ) : null}
        {expanded && tasks.length > 1 ? (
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
      </View>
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
  onClose,
}: {
  readonly task: PavraTaskSummary | string;
  readonly threadRef: ScopedThreadRef;
  readonly time: string | null;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const registry = useContext(RegistryContext);
  const openThread = useOpenLinkedThread();
  const task = typeof source === "string" ? null : source;
  const detailsAtom = projectEnvironment.pavraTaskDetailsAtom(threadRef, source);
  const result = useAtomValue(detailsAtom);
  const retry = useAtomRefresh(detailsAtom);
  const details = result._tag === "Success" ? result.value : null;
  const cancel = useAtomCommand(projectEnvironment.pavraCancelTask, { reportFailure: false });
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(threadRef.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android can deliver a native confirmation after the task sheet was closed.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const cancellable = task !== null && canCancel && canCancelPavraTask(task.status);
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
          !canConfirmPavraTaskCancellation(
            registry.get(projectEnvironment.pavraTasksAtom(threadRef)),
            task.id,
          )
        )
          return;
        setSubmitting(true);
        setFailed(false);
        void cancel({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, taskId: task.id },
        }).then((outcome) => {
          if (outcome._tag === "Failure") {
            setSubmitting(false);
            setFailed(true);
          }
        });
      },
    });
  };
  return (
    <Sheet title={task ? (task.machineName ?? copy.unknownMachine) : copy.report} onClose={onClose}>
      <SheetScrollView
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: 24,
          gap: 16,
        }}
      >
        {task ? (
          <View className="flex-row flex-wrap items-center gap-2">
            <PavraTaskStatusBadge
              status={task.status}
              label={pavraTaskStatusLabel(task.status, m)}
            />
            {time ? (
              <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                {time}
              </Text>
            ) : null}
          </View>
        ) : null}
        {task?.unreachable ? (
          <Text textRole="footnote" className="text-warning-foreground">
            {copy.unreachable}
          </Text>
        ) : null}
        {details?.result ? (
          <ListSection title={copy.report}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {details.result}
            </Text>
          </ListSection>
        ) : null}
        <ListSection title={copy.request}>
          <View className="gap-3 px-4 py-3">
            <Text selectable textRole="body" className="text-foreground">
              {details?.text ?? task?.title}
            </Text>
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
        {details && details.workers.length > 0 ? (
          <ListSection title={copy.workers}>
            {details.workers.map((worker) => (
              <ListRow
                key={worker.threadId}
                icon="bubble.left"
                label={worker.title}
                onPress={() => {
                  onClose();
                  openThread({ environmentId: threadRef.environmentId, threadId: worker.threadId });
                }}
              />
            ))}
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
