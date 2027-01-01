import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  readTaskDetailsMachineId,
  resolveTaskMachineId,
} from "@t3tools/client-runtime/pavra/deliveryRoute";
import { pendingReviewsForChat, routineForReview } from "@t3tools/client-runtime/pavra/workspace";
import { useChatRoutines } from "./useAssistantAttention";
import {
  buildPendingRequestAnswers,
  canCancelPavraTask,
  canSubmitPendingInputInline,
  createTaskWorkerLinksAtom,
  isPavraTaskApprovalsSupported,
  pavraTaskStatusTone,
  resolveTaskSnapshot,
  selectPrimaryPavraTask,
  setPendingQuestionText,
  togglePendingQuestionOption,
  type PavraPendingInputDraft,
  type PavraTaskTone,
  type PavraTaskWorkerLink,
} from "@t3tools/client-runtime/pavra/taskProgress";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isPavraTaskSettled as isSettledTask,
  type PavraTaskPendingAttention,
  type PavraTaskPendingRequest,
  type PavraTaskRespondDecision,
  type PavraTaskStatus,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import { DEFAULT_CLIENT_SETTINGS, type TimestampFormat } from "@t3tools/contracts/settings";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy, pavraTaskStatusLabel } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraWorkCopy } from "@t3tools/shared/pavra/workCopy";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  ExternalLinkIcon,
  MonitorIcon,
  PaperclipIcon,
  ShieldAlertIcon,
  WifiOffIcon,
} from "lucide-react";
import { useContext, useId, useState, type ReactNode } from "react";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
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
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAssistantActions, useAssistantSession } from "./AssistantActions";
import { AssistantDeliveriesSection, AssistantTaskFollowUp } from "./AssistantDeliveries";
import {
  canDisplayDeliveries,
  canDisplayDeliveryCount,
  matchesAssistantThread,
  resolveFollowUpWork,
} from "./AssistantDeliveries.logic";
import { GoalTaskLinkMenu, hasSessionActivity } from "./AssistantGoalTasks";

export const pavraTaskWorkerLinks = createTaskWorkerLinksAtom({
  presentations: environmentPresentations.presentationsAtom,
  canRead: (id) => projectEnvironment.pavraTaskDetails.permissionAtom(id),
  details: projectEnvironment.pavraTaskDetailsAtom,
});

type Props = {
  readonly threadRef: ScopedThreadRef;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
};

const STATUS_TONE_CLASS = {
  working: "text-info-foreground",
  pending: "text-muted-foreground",
  warning: "text-warning-foreground",
  completed: "text-success-foreground",
  failed: "text-destructive-foreground",
  cancelled: "text-muted-foreground",
} as const satisfies Record<PavraTaskTone, string>;

function PavraTaskStatusBadge({
  status,
  pendingAttention,
}: {
  readonly status: PavraTaskStatus;
  readonly pendingAttention?: PavraTaskPendingAttention | undefined;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const tone = pavraTaskStatusTone(status);
  const label =
    status === "waiting" && pendingAttention === "approval"
      ? copy.waitingApproval
      : status === "waiting" && pendingAttention === "input"
        ? copy.waitingInput
        : pavraTaskStatusLabel(status, m);
  return (
    <span
      aria-live="polite"
      className={cn("inline-flex shrink-0 items-center gap-1 font-medium", STATUS_TONE_CLASS[tone])}
    >
      <ComposerBanner.Dot
        aria-hidden
        data-pavra-working-dot={tone === "working" ? "" : undefined}
      />
      <span>{label}</span>
    </span>
  );
}

export function PavraTaskIcon({ unreachable }: { readonly unreachable: boolean }) {
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-3.5"
    >
      {unreachable ? <WifiOffIcon className="text-warning-foreground" /> : <MonitorIcon />}
    </span>
  );
}

export function PavraTaskMetadata({
  task,
  timestampFormat,
  className,
  truncateMachine = true,
  compact = false,
}: {
  readonly task: Pick<
    PavraTaskSummary,
    | "machineName"
    | "status"
    | "updatedAt"
    | "workerName"
    | "workerKind"
    | "pendingAttention"
    | "handoffMode"
    | "originChatId"
    | "originChatTitle"
  >;
  readonly timestampFormat: TimestampFormat;
  readonly className?: string;
  readonly truncateMachine?: boolean;
  readonly compact?: boolean;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const machineName = task.machineName ?? copy.unknownMachine;
  const originLabel = task.originChatId ? (task.originChatTitle ?? copy.fromSideChat) : null;
  const handoffLabel =
    task.handoffMode === "batch"
      ? pcopy.handoffBadgeBatch
      : task.handoffMode === "silent"
        ? pcopy.handoffBadgeSilent
        : null;
  return (
    <span
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground",
        className,
      )}
    >
      {originLabel && (
        <SharedTooltipTrigger
          render={
            <span
              dir="auto"
              className="max-w-36 truncate rounded bg-primary/10 px-1.5 py-px text-2xs font-medium text-primary"
            />
          }
          label={`${copy.fromSideChat}: ${originLabel}`}
        >
          {originLabel}
        </SharedTooltipTrigger>
      )}
      {task.workerName && (
        <span
          dir="auto"
          className="max-w-36 truncate rounded bg-muted/70 px-1 py-px font-mono text-2xs font-medium text-foreground/85"
        >
          @{task.workerName}
        </span>
      )}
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
      {task.workerKind === "sandbox" && (
        <span className="shrink-0 text-2xs text-muted-foreground/80">{copy.sandbox}</span>
      )}
      {handoffLabel && (
        <span className="shrink-0 rounded bg-muted/60 px-1 py-px text-2xs text-muted-foreground">
          {handoffLabel}
        </span>
      )}
      <PavraTaskStatusBadge status={task.status} pendingAttention={task.pendingAttention} />
      {task.updatedAt && (
        <TimelineRowTimestamp
          alwaysVisible
          className={compact ? "me-0 @max-[21rem]:hidden" : "me-0"}
          createdAt={task.updatedAt}
          timestampFormat={timestampFormat}
        />
      )}
    </span>
  );
}

function usePavraTaskApprovalsEnabled(environmentId: EnvironmentId): boolean {
  const canRespond = useAtomValue(
    projectEnvironment.pavraRespondTaskRequest.permissionAtom(environmentId),
  );
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (!canRespond) return false;
  return isPavraTaskApprovalsSupported(presentations.get(environmentId)?.serverConfig);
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
    <div
      data-pavra-pending-request={request.requestId}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2.5 text-xs",
        inline && "mx-2 mb-2",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-warning-foreground">
            {isInput ? copy.inputNeeded : copy.approvalNeeded}
          </p>
          <p dir="auto" className="text-sm/5 font-medium text-foreground wrap-anywhere">
            {request.title}
          </p>
          {request.summary && (
            <p
              dir="auto"
              className="text-xs/4.5 text-muted-foreground whitespace-pre-wrap wrap-anywhere"
            >
              {request.summary}
            </p>
          )}
        </div>
      </div>
      {request.command && (
        <div className="space-y-0.5">
          <p className="text-2xs font-medium text-muted-foreground">{copy.commandLabel}</p>
          <pre
            dir="ltr"
            className="m-0 max-h-24 overflow-auto rounded-lg bg-background/80 px-2 py-1.5 font-mono text-2xs/4 text-foreground whitespace-pre-wrap break-all"
          >
            {request.command}
          </pre>
        </div>
      )}
      {request.filePaths && request.filePaths.length > 0 && (
        <div className="space-y-0.5">
          <p className="text-2xs font-medium text-muted-foreground">{copy.filesLabel}</p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-2xs text-foreground/90">
            {request.filePaths.map((filePath) => (
              <li key={filePath} dir="ltr" className="truncate">
                {filePath}
              </li>
            ))}
          </ul>
        </div>
      )}
      {isInput ? (
        <div className="flex flex-col gap-2">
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
                <div key={question.id} className="space-y-1.5">
                  {question.header && (
                    <p dir="auto" className="text-2xs font-medium text-muted-foreground">
                      {question.header}
                    </p>
                  )}
                  <p dir="auto" className="text-xs/4.5 font-medium text-foreground wrap-anywhere">
                    {question.question}
                  </p>
                  {question.options && question.options.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {question.options.map((option) => {
                        const isSelected = selectedValues.includes(option.label);
                        return (
                          <Button
                            key={option.label}
                            size="xs"
                            variant={isSelected ? "default" : "outline"}
                            disabled={submitting}
                            aria-pressed={isSelected}
                            onClick={() =>
                              setDraft((current) =>
                                togglePendingQuestionOption(
                                  current,
                                  question.id,
                                  option.label,
                                  multi,
                                ),
                              )
                            }
                          >
                            {option.label}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                  {(!question.options || question.options.length === 0 || !multi) && (
                    <Input
                      size="compact"
                      disabled={submitting}
                      placeholder={copy.answerPlaceholder}
                      value={
                        question.options && question.options.length > 0
                          ? customValue
                          : (selectedValues[0] ?? "")
                      }
                      onChange={(event) =>
                        setDraft((current) =>
                          setPendingQuestionText(current, question.id, event.target.value),
                        )
                      }
                    />
                  )}
                </div>
              );
            })
          ) : (
            <p className="text-xs/4.5 text-muted-foreground">{copy.answerInWorkerThread}</p>
          )}
          {errorMessage && (
            <p role="alert" className="text-xs text-destructive-foreground">
              {errorMessage}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {inlineInputSupported && (
              <Button
                size="xs"
                variant="default"
                disabled={submitting || !answers}
                onClick={() => void sendAnswers()}
              >
                {submitting ? copy.sendingDecision : copy.submitAnswer}
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={submitting}
              onClick={() => void sendDecision("deny")}
            >
              {copy.deny}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {errorMessage && (
            <p role="alert" className="text-xs text-destructive-foreground">
              {errorMessage}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="default"
              disabled={submitting}
              onClick={() => void sendDecision("approve")}
            >
              {submitting ? copy.sendingDecision : copy.approveOnce}
            </Button>
            {allowForTask && (
              <Button
                size="xs"
                variant="secondary"
                disabled={submitting}
                onClick={() => void sendDecision("approve_for_task")}
              >
                {copy.allowForTask}
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={submitting}
              onClick={() => void sendDecision("deny")}
            >
              {copy.deny}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function TaskRow({
  threadRef,
  task,
  timestampFormat,
  compact,
  showDeliveryCount,
  showPendingRequest,
  onView,
  toggle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly compact: boolean;
  readonly showDeliveryCount?: boolean;
  readonly showPendingRequest?: boolean;
  readonly onView: () => void;
  readonly toggle?: ReactNode;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const wcopy = pavraWorkCopy(m);
  const deliveryCount = showDeliveryCount && task.deliveryCount ? task.deliveryCount : 0;
  return (
    <li className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1 pe-1">
        <button
          type="button"
          onClick={onView}
          aria-label={
            deliveryCount > 0
              ? `${copy.view} · ${task.title} · ${wcopy.fileCount} ${deliveryCount}`
              : copy.view + " · " + task.title
          }
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-xl px-2 py-1.5 text-start hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <PavraTaskIcon unreachable={task.unreachable} />
            <span
              dir="auto"
              className={cn(
                "min-w-0 flex-1 text-sm/5 font-medium text-foreground",
                compact ? "truncate" : "line-clamp-2 wrap-anywhere @min-[22rem]:line-clamp-1",
              )}
            >
              {task.title}
            </span>
            <span className="flex max-w-[42%] items-center gap-0.5 text-xs text-muted-foreground">
              <span className="hidden truncate @min-[22rem]:inline">{copy.view}</span>
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
            </span>
          </span>
          <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 ps-6 text-xs text-muted-foreground">
            <PavraTaskMetadata
              task={task}
              timestampFormat={timestampFormat}
              compact={compact}
              className="w-auto"
            />
            {deliveryCount > 0 && (
              <span aria-hidden className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
                <PaperclipIcon className="size-3 shrink-0" />
                <span>{deliveryCount}</span>
              </span>
            )}
          </span>
          {task.unreachable && (
            <span className="ps-6 text-xs text-warning-foreground">{copy.unreachable}</span>
          )}
        </button>
        {toggle}
      </div>
      {showPendingRequest && task.status === "waiting" && task.pendingRequest && (
        <PavraTaskPendingRequestCard
          key={`${task.id}:${task.pendingRequest.requestId}`}
          threadRef={threadRef}
          taskId={task.id}
          request={task.pendingRequest}
          inline
        />
      )}
    </li>
  );
}

function SettledSummaryRow({
  task,
  timestampFormat,
  showDeliveryCount,
  onView,
  toggle,
}: {
  readonly task: PavraTaskSummary;
  readonly timestampFormat: TimestampFormat;
  readonly showDeliveryCount?: boolean;
  readonly onView: () => void;
  readonly toggle?: ReactNode;
}) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const wcopy = pavraWorkCopy(m);
  const machineName = task.machineName ?? copy.unknownMachine;
  const deliveryCount = showDeliveryCount && task.deliveryCount ? task.deliveryCount : 0;
  return (
    <li className="px-2.5 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <PavraTaskIcon unreachable={task.unreachable} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground *:data-[slot=composer-banner-separator]:mx-0 @min-[28rem]:flex-nowrap">
          {task.originChatId && (
            <>
              <span
                dir="auto"
                className="max-w-32 shrink-0 truncate rounded bg-primary/10 px-1.5 py-px text-2xs font-medium text-primary"
              >
                {task.originChatTitle ?? copy.fromSideChat}
              </span>
              <ComposerBanner.Separator />
            </>
          )}
          {task.workerName && (
            <>
              <span
                dir="auto"
                className="max-w-32 shrink-0 truncate font-mono text-2xs font-medium text-foreground/90"
              >
                @{task.workerName}
              </span>
              <ComposerBanner.Separator />
            </>
          )}
          <SharedTooltipTrigger
            render={
              <span className="min-w-0 max-w-[min(10rem,45%)] truncate font-medium text-foreground/85" />
            }
            label={machineName}
          >
            {machineName}
          </SharedTooltipTrigger>
          <ComposerBanner.Separator />
          <PavraTaskStatusBadge status={task.status} pendingAttention={task.pendingAttention} />
          {deliveryCount > 0 && (
            <>
              <ComposerBanner.Separator />
              <span
                className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
                aria-label={`${wcopy.fileCount}: ${deliveryCount}`}
              >
                <PaperclipIcon aria-hidden className="size-3 shrink-0" />
                <span aria-hidden>{deliveryCount}</span>
              </span>
            </>
          )}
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
  timestampFormat,
  onOpenThread,
  onClose,
}: Pick<Props, "threadRef" | "onOpenThread"> & {
  readonly task: PavraTaskSummary | string;
  readonly timestampFormat?: TimestampFormat;
  readonly onClose?: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraTaskCopy(m);
  const acopy = pavraActivityCopy(m);
  const session = useAssistantSession();
  const matchingSession = matchesAssistantThread(session, threadRef) ? session : null;
  const canFetchDelivery = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(threadRef.environmentId),
  );
  const canAuthorizeDelivery = useAtomValue(
    projectEnvironment.pavraAuthorizeDelivery.permissionAtom(threadRef.environmentId),
  );
  const approvalsEnabled = usePavraTaskApprovalsEnabled(threadRef.environmentId);
  const registry = useContext(RegistryContext);
  const detailsAtom = projectEnvironment.pavraTaskDetailsAtom(threadRef, task);
  const workerLinksAtom = pavraTaskWorkerLinks(threadRef, task);
  const result = useAtomValue(detailsAtom);
  const retry = useAtomRefresh(detailsAtom);
  const workers = useAtomValue(workerLinksAtom);
  const resolvedTimestampFormat = timestampFormat ?? DEFAULT_CLIENT_SETTINGS.timestampFormat;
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
  const snapshot = resolveTaskSnapshot(task, details);
  const taskId = typeof task === "string" ? task : task.id;
  const resolvedMachine = resolveTaskMachineId({
    summaryMachineId: typeof task === "string" ? undefined : task.machineId,
    detailsMachineId: readTaskDetailsMachineId(details),
  });
  const machineId = resolvedMachine.ok ? (resolvedMachine.machineId ?? undefined) : undefined;
  const showDeliveries = canDisplayDeliveries({
    session: matchingSession,
    threadRef,
    hasPermission: canFetchDelivery && canAuthorizeDelivery,
    deliveries: details.deliveries,
  });
  const followUp = resolveFollowUpWork({
    session: matchingSession,
    threadRef,
    status: snapshot.status,
    text: details.text,
    machineId,
  });
  const originChatId =
    typeof task === "string" ? details.originChatId : (task.originChatId ?? details.originChatId);
  const originChatTitle =
    typeof task === "string"
      ? details.originChatTitle
      : (task.originChatTitle ?? details.originChatTitle);
  const showSourceMeta =
    typeof task === "string" && (snapshot.status || snapshot.hasMachineName || snapshot.updatedAt);
  const openWorker = (worker: PavraTaskWorkerLink) => {
    const live = registry.get(workerLinksAtom);
    if (
      !live.some(
        (item) => item.environmentId === worker.environmentId && item.threadId === worker.threadId,
      )
    ) {
      return;
    }
    onOpenThread(worker.threadId, worker.environmentId);
  };
  return (
    <>
      {showSourceMeta &&
        (details.status !== undefined ? (
          <PavraTaskMetadata
            task={{
              machineName: details.machineName ?? null,
              status: details.status,
              updatedAt: details.updatedAt ?? null,
              ...(details.workerName !== undefined ? { workerName: details.workerName } : {}),
              ...(details.workerKind !== undefined ? { workerKind: details.workerKind } : {}),
              ...(details.pendingAttention !== undefined
                ? { pendingAttention: details.pendingAttention }
                : {}),
              ...(originChatId !== undefined ? { originChatId } : {}),
              ...(originChatTitle !== undefined ? { originChatTitle } : {}),
            }}
            timestampFormat={resolvedTimestampFormat}
            truncateMachine={false}
          />
        ) : (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground">
            {details.machineName !== undefined && (
              <span className="min-w-0 wrap-anywhere">
                {details.machineName ?? copy.unknownMachine}
              </span>
            )}
            {details.updatedAt && (
              <>
                {details.machineName !== undefined && <ComposerBanner.Separator />}
                <TimelineRowTimestamp
                  alwaysVisible
                  className="me-0"
                  createdAt={details.updatedAt}
                  timestampFormat={resolvedTimestampFormat}
                />
              </>
            )}
          </span>
        ))}
      {typeof task === "string" && snapshot.waitingForMachine && !snapshot.pendingRequest && (
        <p className="text-sm text-muted-foreground">{acopy.taskHint}</p>
      )}
      {approvalsEnabled && snapshot.waitingForMachine && snapshot.pendingRequest && (
        <PavraTaskPendingRequestCard
          key={`${taskId}:${snapshot.pendingRequest.requestId}`}
          threadRef={threadRef}
          taskId={taskId}
          request={snapshot.pendingRequest}
          onRefreshDetails={retry}
        />
      )}
      {originChatId && (
        <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/35 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-foreground">
              {copy.fromSideChat}: <bdi>{originChatTitle ?? copy.fromSideChat}</bdi>
            </p>
            <p className="text-xs text-muted-foreground">{copy.manageInSideChat}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onOpenThread(originChatId, threadRef.environmentId)}
          >
            <ExternalLinkIcon aria-hidden />
            <span>{copy.openSideChat}</span>
          </Button>
        </section>
      )}
      {workers.length > 0 && (
        <section>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.workers}</h3>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {workers.map((worker) => (
              <li
                className="flex min-w-0 *:min-w-0 *:max-w-full"
                key={`${worker.environmentId}:${worker.threadId}`}
              >
                <Button size="sm-multiline" variant="link" onClick={() => openWorker(worker)}>
                  <ExternalLinkIcon aria-hidden />
                  <span dir="auto" className="min-w-0 line-clamp-2 text-start wrap-anywhere">
                    {worker.workerName && !worker.title.startsWith(`@${worker.workerName}`)
                      ? `@${worker.workerName} · ${worker.title}`
                      : worker.title}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {details.result && (
        <section>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.report}</h3>
          <p dir="auto" className="text-sm/6 whitespace-pre-wrap wrap-anywhere">
            {details.result}
          </p>
        </section>
      )}
      {showDeliveries && details.deliveries && (
        <AssistantDeliveriesSection
          key={`files:${threadRef.environmentId}:${threadRef.threadId}:${taskId}`}
          threadRef={threadRef}
          taskId={taskId}
          machineId={resolvedMachine.machineId}
          machineIdMismatch={!resolvedMachine.ok}
          crossChatTask={Boolean(originChatId)}
          deliveries={details.deliveries}
        />
      )}
      <section>
        <h3 className="mb-1 text-xs font-medium text-muted-foreground">{copy.request}</h3>
        <p dir="auto" className="text-sm/6 whitespace-pre-wrap wrap-anywhere">
          {details.text}
        </p>
      </section>
      {matchingSession && !originChatId && (
        <GoalTaskLinkMenu
          session={matchingSession}
          taskId={taskId}
          taskTitle={typeof task === "string" ? details.text.slice(0, 120) : task.title}
          variant="button"
        />
      )}
      {followUp && (
        <AssistantTaskFollowUp
          key={`follow-up:${threadRef.environmentId}:${threadRef.threadId}:${taskId}`}
          followUp={followUp}
          {...(onClose ? { onClose } : {})}
        />
      )}
      {snapshot.history.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{acopy.history}</h3>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {snapshot.history.map((entry) => (
              <li
                key={entry.key}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs"
              >
                <PavraTaskStatusBadge status={entry.status} />
                <TimelineRowTimestamp
                  alwaysVisible
                  className="me-0 text-muted-foreground"
                  createdAt={entry.at}
                  timestampFormat={resolvedTimestampFormat}
                />
              </li>
            ))}
          </ol>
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
  const acopy = pavraActivityCopy(m);
  const approvalsEnabled = usePavraTaskApprovalsEnabled(threadRef.environmentId);
  const cancel = useAtomCommand(projectEnvironment.pavraCancelTask, { reportFailure: false });
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const allowed = canCancel && canCancelPavraTask(task.status);
  const confirming = allowed && selection.confirm;
  const hasActionableInlineCard =
    approvalsEnabled &&
    task.pendingRequest !== undefined &&
    (task.pendingRequest.attention !== "input" || canSubmitPendingInputInline(task.pendingRequest));
  const requestCancellation = async () => {
    if (submitting || !confirming) return;
    setSubmitting(true);
    setFailed(false);
    try {
      const result = await cancel({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, taskId: task.id },
      });
      if (result._tag === "Failure") {
        setFailed(true);
      }
    } finally {
      setSubmitting(false);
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
          <DialogTitle dir="auto">
            <span className="line-clamp-3 wrap-anywhere">
              {confirming ? copy.confirmCancel : task.title}
            </span>
          </DialogTitle>
          <DialogDescription>
            <PavraTaskMetadata
              task={task}
              timestampFormat={timestampFormat}
              truncateMachine={false}
            />
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {task.unreachable && (
            <p className="text-sm text-warning-foreground">{copy.unreachable}</p>
          )}
          {!confirming && task.status === "waiting" && !hasActionableInlineCard && (
            <p className="text-sm text-muted-foreground">{acopy.taskHint}</p>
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
              timestampFormat={timestampFormat}
              onClose={() => select(null)}
              onOpenThread={(id, environmentId) => {
                select(null);
                onOpenThread(id, environmentId);
              }}
            />
          )}
        </DialogPanel>
        <DialogFooter className="flex-col sm:flex-row">
          <Button variant="outline" onClick={() => select(null)}>
            {confirming && !submitting ? copy.keepRunning : gt`Close`}
          </Button>
          {allowed && (
            <Button
              variant={confirming ? "destructive" : "ghost-destructive"}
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

// The suggestion remains available on a standalone host and when a machine
// subscription fails. Both use the composer's one existing notice area.
function ProgressPanel({
  review,
  children,
}: {
  readonly review: ReactNode;
  readonly children?: ReactNode;
}) {
  if (!review && !children) return null;
  return (
    <ComposerBanner.Root detached className="mb-1.5">
      {review}
      {review && children && <div className="mx-2 border-t border-border/65" />}
      {children}
    </ComposerBanner.Root>
  );
}

function ProgressList({ review, ...props }: Props & { readonly review: ReactNode }) {
  const m = useMessages();
  const copy = pavraTaskCopy(m);
  const listId = useId();
  const tasksAtom = projectEnvironment.pavraTasksAtom(props.threadRef);
  const progress = useAtomValue(tasksAtom);
  const retry = useAtomRefresh(tasksAtom);
  const session = useAssistantSession();
  const canCancel = useAtomValue(
    projectEnvironment.pavraCancelTask.permissionAtom(props.threadRef.environmentId),
  );
  const canFetchDelivery = useAtomValue(
    projectEnvironment.pavraFetchDelivery.permissionAtom(props.threadRef.environmentId),
  );
  const canAuthorizeDelivery = useAtomValue(
    projectEnvironment.pavraAuthorizeDelivery.permissionAtom(props.threadRef.environmentId),
  );
  const approvalsEnabled = usePavraTaskApprovalsEnabled(props.threadRef.environmentId);
  const canReadDeliveries = canFetchDelivery && canAuthorizeDelivery;
  const [expanded, setExpanded] = useState(false);
  const [selection, select] = useState<Selection | null>(null);
  if (progress._tag === "Failure")
    return (
      <ProgressPanel review={review}>
        <ComposerBanner.Row>
          <ComposerBanner.Content role="status">{copy.progressError}</ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button size="xs" variant="ghost" onClick={retry}>
              {copy.retry}
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ProgressPanel>
    );
  if (progress._tag !== "Success" || progress.value.length === 0)
    return <ProgressPanel review={review} />;
  const tasks = progress.value;
  const isExpanded = expanded && tasks.length > 1;
  const allSettled = tasks.every((task) => isSettledTask(task.status));
  const selected = selection && tasks.find((task) => task.id === selection.id);
  const primary = selectPrimaryPavraTask(tasks)!;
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
        {!review && (
          <span aria-hidden className="tabular-nums">
            {tasks.length}
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "motion-safe:transition-transform motion-safe:duration-200",
            isExpanded ? "rotate-0" : "-rotate-90",
          )}
        />
      </SharedTooltipTrigger>
    ) : null;
  return (
    <section aria-label={copy.tasks}>
      <ProgressPanel review={review}>
        <ul
          id={listId}
          className="m-0 max-h-[clamp(4rem,calc(100dvh-18.5rem),min(16rem,28dvh))] list-none divide-y divide-border/60 overflow-y-auto overscroll-contain p-0"
        >
          {allSettled && !isExpanded ? (
            <SettledSummaryRow
              task={primary}
              timestampFormat={props.timestampFormat}
              showDeliveryCount={canDisplayDeliveryCount({
                session,
                threadRef: props.threadRef,
                hasPermission: canReadDeliveries,
                deliveryCount: primary.deliveryCount,
              })}
              onView={() => select({ id: primary.id, confirm: false })}
              toggle={toggle}
            />
          ) : (
            (isExpanded ? tasks : [primary]).map((task, index) => (
              <TaskRow
                key={task.id}
                threadRef={props.threadRef}
                task={task}
                compact={!!review && !isExpanded}
                timestampFormat={props.timestampFormat}
                showDeliveryCount={canDisplayDeliveryCount({
                  session,
                  threadRef: props.threadRef,
                  hasPermission: canReadDeliveries,
                  deliveryCount: task.deliveryCount,
                })}
                showPendingRequest={approvalsEnabled}
                onView={() => select({ id: task.id, confirm: false })}
                toggle={index === 0 ? toggle : undefined}
              />
            ))
          )}
        </ul>
      </ProgressPanel>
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

export function PavraTaskProgress({
  tasksSupported,
  ...props
}: Props & { readonly tasksSupported: boolean }) {
  const allowed = useAtomValue(
    projectEnvironment.pavraTaskDetails.permissionAtom(props.threadRef.environmentId),
  );
  const actions = useAssistantActions();
  const session = useAssistantSession();
  const m = useMessages();
  const acopy = pavraActivityCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const active =
    session &&
    hasSessionActivity(session) &&
    session.threadRef.threadId === props.threadRef.threadId &&
    session.threadRef.environmentId === props.threadRef.environmentId
      ? session
      : null;
  const proposals = active ? pendingReviewsForChat(active) : undefined;
  const routine = routineForReview(active, useChatRoutines(active));
  const work = pavraWorkCopy(m);
  const first = proposals?.[0];
  const review =
    first && proposals && actions?.openActivity ? (
      <ComposerBanner.Row
        className="min-h-11 gap-x-2 px-2"
        render={<button type="button" onClick={actions.openActivity} />}
      >
        <ComposerBanner.Icon>
          <ClipboardCheckIcon
            className={first.stale ? "text-warning-foreground" : "text-primary"}
            aria-hidden
          />
        </ComposerBanner.Icon>
        <ComposerBanner.Content aria-live="polite" className="flex-wrap gap-x-2 py-1">
          <span className="font-medium text-foreground">
            {"staleDays" in first ? tcopy.reviewCheck : acopy.review} · {proposals.length}
          </span>
          <span className="min-w-0 flex-[1_1_10rem] truncate text-muted-foreground">
            {acopy.actions[first.action]} · <bdi>{first.title}</bdi>
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    ) : routine && active?.openWork ? (
      <ComposerBanner.Row
        className="min-h-11 gap-x-2 px-2"
        render={
          <button
            type="button"
            onClick={() => active.openWork?.({ text: "", proposalId: routine.id })}
          />
        }
      >
        <ComposerBanner.Icon>
          <CalendarClockIcon className="text-primary" aria-hidden />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="flex-wrap gap-x-2 py-1">
          <span className="font-medium text-foreground">{work.reviewSchedule}</span>
          <span className="min-w-0 flex-1 basis-28 truncate text-muted-foreground">
            {work[routine.schedule.repeat]} · <bdi>{routine.machineName}</bdi>
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    ) : null;
  return tasksSupported && allowed ? (
    <ProgressList {...props} review={review} />
  ) : (
    <ProgressPanel review={review} />
  );
}
