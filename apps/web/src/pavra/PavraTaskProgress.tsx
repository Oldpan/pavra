import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  canCancelPavraTask,
  pavraTaskStatusTone,
  type PavraTaskTone,
} from "@t3tools/client-runtime/pavra/taskProgress";
import {
  isPavraTaskSettled as isSettledTask,
  type PavraTaskStatus,
  type PavraTaskSummary,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  MonitorIcon,
  WifiOffIcon,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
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
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

type Props = {
  readonly threadRef: ScopedThreadRef;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId) => void;
};

const STATUS_TONE_CLASS = {
  working: "text-info-foreground",
  pending: "text-muted-foreground",
  warning: "text-warning-foreground",
  completed: "text-success-foreground",
  failed: "text-destructive-foreground",
  cancelled: "text-muted-foreground",
} as const satisfies Record<PavraTaskTone, string>;

function TaskStatus({ status }: { readonly status: PavraTaskStatus }) {
  const m = useMessages();
  const tone = pavraTaskStatusTone(status);
  return (
    <span
      aria-live="polite"
      className={cn("inline-flex shrink-0 items-center gap-1 font-medium", STATUS_TONE_CLASS[tone])}
    >
      <ComposerBanner.Dot aria-hidden />
      <span>{pavraTaskStatusLabel(status, m)}</span>
    </span>
  );
}

function TaskIcon({ unreachable }: { readonly unreachable: boolean }) {
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-3.5"
    >
      {unreachable ? <WifiOffIcon className="text-warning-foreground" /> : <MonitorIcon />}
    </span>
  );
}

function TaskMetadata({
  task,
  timestampFormat,
  className,
  truncateMachine = true,
}: {
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly className?: string;
  readonly truncateMachine?: boolean;
}) {
  const m = useMessages();
  const machineName = task.machineName ?? pavraTaskCopy(m).unknownMachine;
  return (
    <span
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground *:data-[slot=composer-banner-separator]:mx-0",
        className,
      )}
    >
      {truncateMachine ? (
        <SharedTooltipTrigger
          render={<span className="min-w-0 max-w-[min(10.5rem,46%)] truncate" />}
          label={machineName}
        >
          {machineName}
        </SharedTooltipTrigger>
      ) : (
        <span className="min-w-0 wrap-anywhere">{machineName}</span>
      )}
      <ComposerBanner.Separator />
      <TaskStatus status={task.status} />
      {task.updatedAt && (
        <>
          <ComposerBanner.Separator />
          <TimelineRowTimestamp
            alwaysVisible
            className="me-0"
            createdAt={task.updatedAt}
            timestampFormat={timestampFormat}
          />
        </>
      )}
    </span>
  );
}

function TaskRow({
  task,
  timestampFormat,
  onView,
  toggle,
}: {
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly onView: () => void;
  readonly toggle?: ReactNode;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const settled = isSettledTask(task.status);
  return (
    <li className="px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <TaskIcon unreachable={task.unreachable} />
        <span dir="auto" className="min-w-0 flex-1 truncate text-xs/5 font-medium text-foreground">
          {task.title}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="compact" variant={settled ? "ghost" : "outline"} onClick={onView}>
            {copy.view}
          </Button>
          {toggle}
        </div>
      </div>
      <TaskMetadata task={task} timestampFormat={timestampFormat} className="mt-1 ps-6" />
      {task.unreachable && (
        <p className="mt-1 ps-6 text-xs text-warning-foreground">{copy.unreachable}</p>
      )}
    </li>
  );
}

function SettledSummaryRow({
  task,
  timestampFormat,
  onView,
  toggle,
}: {
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly onView: () => void;
  readonly toggle?: ReactNode;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const machineName = task.machineName ?? copy.unknownMachine;
  return (
    <li className="px-2.5 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <TaskIcon unreachable={task.unreachable} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground *:data-[slot=composer-banner-separator]:mx-0 @min-[28rem]:flex-nowrap">
          <SharedTooltipTrigger
            render={
              <span className="min-w-0 max-w-[min(10rem,45%)] truncate font-medium text-foreground/85" />
            }
            label={machineName}
          >
            {machineName}
          </SharedTooltipTrigger>
          <ComposerBanner.Separator />
          <TaskStatus status={task.status} />
          {task.updatedAt && (
            <>
              <ComposerBanner.Separator />
              <TimelineRowTimestamp
                alwaysVisible
                className="me-0"
                createdAt={task.updatedAt}
                timestampFormat={timestampFormat}
              />
            </>
          )}
          <span
            aria-hidden
            className="hidden flex-none text-muted-foreground/40 @min-[28rem]:inline-block"
          >
            ·
          </span>
          <span
            dir="auto"
            className="hidden min-w-0 flex-1 truncate text-muted-foreground @min-[28rem]:inline"
          >
            {task.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="compact" variant="ghost" onClick={onView}>
            {copy.view}
          </Button>
          {toggle}
        </div>
      </div>
      {task.unreachable && (
        <p className="mt-1 ps-6 text-xs text-warning-foreground">{copy.unreachable}</p>
      )}
    </li>
  );
}

export function PavraTaskBody({
  threadRef,
  task,
  onOpenThread,
}: Pick<Props, "threadRef" | "onOpenThread"> & {
  readonly task: PavraTaskSummary | string;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraTaskCopy(m);
  const detailsAtom = projectEnvironment.pavraTaskDetailsAtom(threadRef, task);
  const result = useAtomValue(detailsAtom);
  const retry = useAtomRefresh(detailsAtom);
  if (result._tag === "Initial" || result.waiting) return <p role="status">{gt`Loading…`}</p>;
  const details = result._tag === "Success" ? result.value : null;
  if (!details)
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert">{copy.loadError}</p>
        <Button size="sm" variant="outline" onClick={retry}>
          {copy.retry}
        </Button>
      </div>
    );
  return (
    <>
      {details.result && (
        <section>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.report}</h3>
          <p dir="auto" className="text-sm/6 whitespace-pre-wrap wrap-anywhere">
            {details.result}
          </p>
        </section>
      )}
      <section>
        <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.request}</h3>
        <p dir="auto" className="text-sm/6 whitespace-pre-wrap wrap-anywhere">
          {details.text}
        </p>
      </section>
      {details.workers.length > 0 && (
        <section>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.workers}</h3>
          {details.workers.map((worker) => (
            <div className="flex min-w-0 *:max-w-full" key={worker.threadId}>
              <Button
                size="sm-multiline"
                variant="link"
                onClick={() => onOpenThread(worker.threadId)}
              >
                <ExternalLinkIcon aria-hidden />
                <span className="text-start wrap-anywhere">{worker.title}</span>
              </Button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

type Selection = { readonly id: string; readonly confirm: boolean };

export function PavraTaskDialog({
  threadRef,
  timestampFormat,
  onOpenThread,
  task,
  selection,
  select,
  canCancel,
}: Props & {
  readonly task: PavraTaskSummary;
  readonly selection: Selection;
  readonly select: (selection: Selection | null) => void;
  readonly canCancel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const cancel = useAtomCommand(projectEnvironment.pavraCancelTask, { reportFailure: false });
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const allowed = canCancel && canCancelPavraTask(task.status);
  const confirming = allowed && selection.confirm;
  const requestCancellation = async () => {
    if (submitting || !confirming) return;
    setSubmitting(true);
    setFailed(false);
    const result = await cancel({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, taskId: task.id },
    });
    if (result._tag === "Failure") {
      setSubmitting(false);
      setFailed(true);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) select(null);
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{confirming ? copy.confirmCancel : copy.tasks}</DialogTitle>
          <DialogDescription>
            <TaskMetadata task={task} timestampFormat={timestampFormat} truncateMachine={false} />
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {task.unreachable && (
            <p className="text-sm text-warning-foreground">{copy.unreachable}</p>
          )}
          {confirming ? (
            <>
              <p dir="auto" className="text-sm font-medium wrap-anywhere">
                {task.title}
              </p>
              <p className="text-sm text-muted-foreground">{copy.cancelWarning}</p>
              {failed && (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {copy.cancelError}
                </p>
              )}
            </>
          ) : (
            <PavraTaskBody
              threadRef={threadRef}
              task={task}
              onOpenThread={(id) => {
                select(null);
                onOpenThread(id);
              }}
            />
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={() => select(null)}>
            {confirming && !submitting ? copy.keepRunning : gt`Close`}
          </Button>
          {allowed && (
            <Button
              variant={confirming ? "destructive" : "destructive-outline"}
              disabled={submitting}
              onClick={() => {
                if (confirming) void requestCancellation();
                else select({ id: task.id, confirm: true });
              }}
            >
              {copy.cancel}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ProgressList(props: Props) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const listId = useId();
  const tasksAtom = projectEnvironment.pavraTasksAtom(props.threadRef);
  const progress = useAtomValue(tasksAtom);
  const retry = useAtomRefresh(tasksAtom);
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(props.threadRef.environmentId),
  );
  const [expanded, setExpanded] = useState(false);
  const [selection, select] = useState<Selection | null>(null);
  if (progress._tag === "Failure")
    return (
      <ComposerBanner.Root detached className="mb-1.5">
        <ComposerBanner.Row>
          <ComposerBanner.Content role="status">{copy.progressError}</ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button size="xs" variant="ghost" onClick={retry}>
              {copy.retry}
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    );
  if (progress._tag !== "Success" || progress.value.length === 0) return null;
  const tasks = progress.value;
  const isExpanded = expanded && tasks.length > 1;
  const allSettled = tasks.every((task) => isSettledTask(task.status));
  const selected = selection && tasks.find((task) => task.id === selection.id);
  const primary = tasks.find((task) => !isSettledTask(task.status)) ?? tasks[0]!;
  const toggleLabel = isExpanded ? copy.less : copy.more;
  const toggle =
    tasks.length > 1 ? (
      <SharedTooltipTrigger
        render={
          <Button
            size="compact"
            variant="ghost-muted"
            aria-expanded={isExpanded}
            aria-controls={listId}
            aria-label={toggleLabel}
            onClick={() => setExpanded(!isExpanded)}
          />
        }
        label={toggleLabel}
      >
        <span aria-hidden className="tabular-nums">
          {tasks.length}
        </span>
        {isExpanded ? <ChevronDownIcon aria-hidden /> : <ChevronUpIcon aria-hidden />}
      </SharedTooltipTrigger>
    ) : null;
  return (
    <section aria-label={copy.tasks} className="mb-1.5">
      <ComposerBanner.Root detached density={allSettled && !isExpanded ? "default" : "comfortable"}>
        <ul
          id={listId}
          className="m-0 max-h-[clamp(4rem,calc(100dvh-18.5rem),min(16rem,28dvh))] list-none divide-y divide-border/60 overflow-y-auto overscroll-contain p-0"
        >
          {allSettled && !isExpanded ? (
            <SettledSummaryRow
              task={primary}
              timestampFormat={props.timestampFormat}
              onView={() => select({ id: primary.id, confirm: false })}
              toggle={toggle}
            />
          ) : (
            (isExpanded ? tasks : [primary]).map((task, index) => (
              <TaskRow
                key={task.id}
                task={task}
                timestampFormat={props.timestampFormat}
                onView={() => select({ id: task.id, confirm: false })}
                toggle={index === 0 ? toggle : undefined}
              />
            ))
          )}
        </ul>
      </ComposerBanner.Root>
      {selection && selected && (
        <PavraTaskDialog
          key={selected.id}
          {...props}
          selection={selection}
          task={selected}
          select={select}
          canCancel={canCancel}
        />
      )}
    </section>
  );
}

export function PavraTaskProgress(props: Props) {
  const allowed = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(props.threadRef.environmentId),
  );
  return allowed ? <ProgressList {...props} /> : null;
}
