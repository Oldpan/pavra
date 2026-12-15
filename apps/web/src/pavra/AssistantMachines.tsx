import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { isPavraTaskSettled, type PavraTaskSummary } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  MonitorIcon,
  RefreshCwIcon,
  ServerIcon,
  WifiOffIcon,
} from "lucide-react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { projectEnvironment } from "~/state/projects";
import { PavraTaskIcon, PavraTaskMetadata } from "./PavraTaskProgress";

const MACHINE_STATE_VARIANT = {
  local: "secondary",
  contacted: "secondary",
  unreachable: "warning",
  unknown: "outline",
} as const;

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
  const taskCopy = pavraTaskCopy(m);
  const tcopy = pavraTrackingCopy(m);

  const overviewAtom = projectEnvironment.pavraWorkOverviewAtom(session.threadRef);
  const progress = useAtomValue(overviewAtom);
  const refresh = useAtomRefresh(overviewAtom);

  const overview =
    progress._tag === "Success" && progress.value.threadId === session.threadRef.threadId
      ? progress.value
      : null;
  const members = overview?.machines.filter((machine) => machine.state !== "local") ?? [];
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

  return (
    <div className="flex min-w-0 flex-col gap-3">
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
      ) : members.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {gt`No machines are available for this chat.`}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {members.map((machine) => {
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
                      {machine.state !== "local" && <span>{tcopy.supervisor}</span>}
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
                </div>

                {orderedTasks.length === 0 ? (
                  !tasksError && (
                    <p className="ps-6.5 text-xs text-muted-foreground">{tcopy.idle}</p>
                  )
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 ps-6 p-0">
                    {orderedTasks.map((task) => (
                      <li key={task.id}>
                        <button
                          type="button"
                          onClick={() => onOpenTask(task.id, task.title)}
                          className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
