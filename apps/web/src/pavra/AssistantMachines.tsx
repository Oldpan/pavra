import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isPavraTaskSettled,
  PAVRA_MEMORY_CHARS,
  PAVRA_MEMORY_LINES,
  type PavraMachineNotesSnapshot,
  type PavraTaskSummary,
  type PavraWorkerHandoffMode,
} from "@t3tools/contracts/pavraAssistant";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  MonitorIcon,
  RefreshCwIcon,
  ServerIcon,
  WifiOffIcon,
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
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useEnvironments } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { PavraTaskIcon, PavraTaskMetadata, pavraTaskWorkerLinks } from "./PavraTaskProgress";

const MACHINE_STATE_VARIANT = {
  local: "secondary",
  contacted: "secondary",
  unreachable: "warning",
  unknown: "outline",
} as const;

interface NotesEditorState {
  readonly environmentId: EnvironmentId;
  readonly machineId: string;
  readonly machineName: string;
  readonly snapshot: PavraMachineNotesSnapshot;
}

function MachineNotesDialog({
  editor,
  close,
}: {
  readonly editor: NotesEditorState;
  readonly close: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const tcopy = pavraTrackingCopy(m);
  const runNotes = useAtomCommand(projectEnvironment.pavraMachineNotes, { reportFailure: false });
  const [snapshot, setSnapshot] = useState(editor.snapshot);
  const [content, setContent] = useState(editor.snapshot.content);
  const [changed, setChanged] = useState<PavraMachineNotesSnapshot | null>(null);
  const [saving, setSaving] = useState(false);
  const lockRef = useRef(false);
  const lines = content.trimEnd().split(/\r\n?|\n/).length;

  const save = async () => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSaving(true);
    const result = await runNotes({
      environmentId: editor.environmentId,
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
        toastManager.add({
          type: "error",
          title: tcopy.notesSaveError,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        });
      }
      return;
    }
    if (result.value.conflict) {
      setChanged(result.value);
      return;
    }
    toastManager.add({ type: "success", title: tcopy.notesSaved });
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {tcopy.machineNotes} · {editor.machineName}
          </DialogTitle>
          <DialogDescription>{tcopy.machineNotesHint}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2">
            <Textarea
              rows={9}
              value={content}
              disabled={saving}
              maxLength={PAVRA_MEMORY_CHARS}
              placeholder={tcopy.machineNotesPlaceholder}
              aria-label={`${tcopy.machineNotes} (${editor.machineName})`}
              onChange={(event) => setContent(event.target.value)}
            />
            <div className="flex justify-between gap-2 text-xs text-muted-foreground">
              <span>{gt`Leave out passwords and keys.`}</span>
              <span className="tabular-nums">
                {content.length.toLocaleString()} / {PAVRA_MEMORY_CHARS.toLocaleString()}
              </span>
            </div>
            {lines > PAVRA_MEMORY_LINES ? (
              <p role="alert" className="text-sm text-destructive">
                {tcopy.notesTooLong}
              </p>
            ) : null}
            {changed ? (
              <div role="alert" className="grid gap-2 text-sm">
                <p>{tcopy.notesConflict}</p>
                <pre className="max-h-32 overflow-auto rounded-lg bg-muted p-3 whitespace-pre-wrap">
                  {changed.content || tcopy.notesEmpty}
                </pre>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSnapshot(changed);
                      setContent(changed.content);
                      setChanged(null);
                    }}
                  >
                    {tcopy.loadLatest}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSnapshot(changed);
                      setChanged(null);
                    }}
                  >
                    {tcopy.keepDraft}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={saving}>
            {gt`Cancel`}
          </Button>
          <Button
            disabled={
              saving || !!changed || lines > PAVRA_MEMORY_LINES || content === snapshot.content
            }
            onClick={() => void save()}
          >
            {saving ? tcopy.savingNotes : tcopy.saveNotes}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MachineTaskJumpButton({
  threadRef,
  task,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: PavraTaskSummary;
}) {
  const m = useMessages();
  const taskCopy = pavraTaskCopy(m);
  const navigate = useNavigate();
  const workers = useAtomValue(pavraTaskWorkerLinks(threadRef, task));
  const primary = workers[0];
  if (!primary) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      className="shrink-0"
      title={taskCopy.openWorker}
      aria-label={`${taskCopy.openWorker} · ${primary.title}`}
      onClick={() => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(primary.environmentId, primary.threadId)),
        });
      }}
    >
      <ExternalLinkIcon aria-hidden />
      <span className="hidden sm:inline">{taskCopy.openWorker}</span>
    </Button>
  );
}

export function AssistantMachinesView({
  session,
  tasks,
  tasksError = false,
  onRetryTasks,
  timestampFormat,
  onOpenTask,
}: {
  readonly session: AssistantSession;
  readonly tasks: readonly PavraTaskSummary[];
  readonly tasksError?: boolean;
  readonly onRetryTasks?: () => void;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenTask: (taskId: string, title: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const acopy = pavraActivityCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const workerHandoffMode = session.workspace?.workerHandoffMode;
  const currentHandoffMode: PavraWorkerHandoffMode = workerHandoffMode ?? "immediate";
  const handoffOptions = [
    {
      mode: "immediate" as const,
      label: pcopy.handoffImmediate,
      hint: pcopy.handoffImmediateHint,
    },
    { mode: "batch" as const, label: pcopy.handoffBatch, hint: pcopy.handoffBatchHint },
    { mode: "silent" as const, label: pcopy.handoffSilent, hint: pcopy.handoffSilentHint },
  ];
  const selectHandoffMode = async (mode: PavraWorkerHandoffMode) => {
    if (handoffBusy || mode === currentHandoffMode) return;
    setHandoffBusy(true);
    await session.save({ action: "setWorkerHandoffMode", mode });
    setHandoffBusy(false);
  };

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
  const [notesEditor, setNotesEditor] = useState<NotesEditorState | null>(null);

  const overview =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;
  const machines = (overview?.machines ?? []).filter(
    (machine) => hostSupportsDirectWorkers || machine.state !== "local",
  );
  const threadMismatch =
    progress._tag === "Success" && progress.value.threadId !== session.threadRef.threadId;
  const loading = progress._tag === "Initial" || progress.waiting;
  const failed = progress._tag === "Failure" || threadMismatch;

  const stateLabels = {
    local: tcopy.coordinator,
    contacted: tcopy.contacted,
    unreachable: tcopy.unreachable,
    unknown: tcopy.unknown,
  } as const;

  const openMachineNotes = async (machineId: string, machineName: string) => {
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
        toastManager.add({
          type: "error",
          title: tcopy.notesLoadError,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Check the connection and try again.`,
        });
      }
      return;
    }
    setNotesEditor({
      environmentId: session.threadRef.environmentId,
      machineId,
      machineName,
      snapshot: result.value,
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {session.proactiveSupported !== false && workerHandoffMode !== undefined && (
        <div className="border-b border-border/70 pb-3.5">
          <div className="text-xs font-medium text-foreground">{pcopy.handoffModeTitle}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {pcopy.handoffModeHint}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {handoffOptions.map((option) => (
              <Button
                key={option.mode}
                size="xs"
                variant={currentHandoffMode === option.mode ? "secondary" : "outline"}
                aria-pressed={currentHandoffMode === option.mode}
                disabled={handoffBusy}
                onClick={() => void selectHandoffMode(option.mode)}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {handoffOptions.find((item) => item.mode === currentHandoffMode)?.hint}
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
          {tcopy.machineHint}
        </p>
        <Button size="xs" variant="outline" disabled={loading} onClick={refresh}>
          <RefreshCwIcon aria-hidden />
          {tcopy.refresh}
        </Button>
      </div>

      {tasksError && !failed && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1">{taskCopy.progressError}</span>
          {onRetryTasks && (
            <Button size="xs" variant="outline" onClick={onRetryTasks}>
              {taskCopy.retry}
            </Button>
          )}
        </div>
      )}

      {failed ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2.5 text-xs"
        >
          <span className="min-w-0 flex-1">{tcopy.loadError}</span>
          <Button size="xs" variant="outline" onClick={refresh}>
            {tcopy.retry}
          </Button>
        </div>
      ) : !overview && loading ? (
        <p role="status" className="py-6 text-center text-sm text-muted-foreground">
          {gt`Loading…`}
        </p>
      ) : machines.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {gt`No machines are available for this chat.`}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {machines.map((machine) => {
            const activeTasks = tasks.filter(
              (task) => task.machineId === machine.id && !isPavraTaskSettled(task.status),
            );
            const attentionTasks = activeTasks.filter(
              (task) => task.status === "waiting" || task.unreachable,
            );
            const runningTasks = activeTasks.filter(
              (task) => task.status !== "waiting" && !task.unreachable,
            );
            const orderedTasks = [...attentionTasks, ...runningTasks];

            return (
              <li
                key={machine.id}
                className="flex min-w-0 flex-col gap-2 py-3 first:pt-1 last:pb-1"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span
                    aria-hidden
                    className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                  >
                    {machine.state === "unreachable" ? (
                      <WifiOffIcon className="size-4 text-warning-foreground" />
                    ) : machine.state === "local" ? (
                      <ServerIcon className="size-4" />
                    ) : (
                      <MonitorIcon className="size-4" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span
                        dir="auto"
                        className="min-w-0 truncate text-sm font-medium text-foreground"
                      >
                        {machine.name}
                      </span>
                      <Badge size="sm" variant={MACHINE_STATE_VARIANT[machine.state]}>
                        {stateLabels[machine.state]}
                      </Badge>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span>
                        {machine.state === "local" ? tcopy.localHost : tcopy.directGateway}
                      </span>
                      {machine.lastContactAt && (
                        <span className="inline-flex flex-wrap items-center gap-1">
                          <span>{tcopy.lastContact}</span>
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={machine.lastContactAt}
                            timestampFormat={timestampFormat}
                          />
                        </span>
                      )}
                      {attentionTasks.length > 0 && (
                        <span className="tabular-nums text-warning-foreground">
                          {acopy.attention} {attentionTasks.length}
                        </span>
                      )}
                      {runningTasks.length > 0 && (
                        <span className="tabular-nums text-info-foreground">
                          {acopy.running} {runningTasks.length}
                        </span>
                      )}
                    </div>
                  </div>
                  {machineSupportsNotes(machine.id) && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={loadingNotesFor !== null}
                      onClick={() => void openMachineNotes(machine.id, machine.name)}
                    >
                      <FileTextIcon aria-hidden />
                      {loadingNotesFor === machine.id ? gt`Loading…` : tcopy.machineNotes}
                    </Button>
                  )}
                </div>

                {orderedTasks.length === 0 ? (
                  !tasksError && (
                    <p className="ps-6.5 text-xs text-muted-foreground">{tcopy.idle}</p>
                  )
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 ps-6 p-0">
                    {orderedTasks.map((task) => (
                      <li key={task.id} className="flex min-w-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onOpenTask(task.id, task.title)}
                          className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <span className="mt-0.5 shrink-0">
                            <PavraTaskIcon unreachable={task.unreachable} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span
                              dir="auto"
                              className="block text-sm/5 font-medium text-foreground wrap-anywhere"
                            >
                              {task.title}
                            </span>
                            <PavraTaskMetadata
                              task={task}
                              timestampFormat={timestampFormat}
                              className="mt-0.5"
                            />
                            {task.status === "waiting" && (
                              <span className="mt-0.5 block text-xs text-muted-foreground">
                                {acopy.taskHint}
                              </span>
                            )}
                          </span>
                          <ChevronRightIcon
                            aria-hidden
                            className="mt-1 size-4 shrink-0 text-muted-foreground"
                          />
                        </button>
                        <MachineTaskJumpButton threadRef={session.threadRef} task={task} />
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notesEditor ? (
        <MachineNotesDialog
          key={`${notesEditor.environmentId}:${notesEditor.machineId}:${notesEditor.snapshot.revision}`}
          editor={notesEditor}
          close={() => setNotesEditor(null)}
        />
      ) : null}
    </div>
  );
}
