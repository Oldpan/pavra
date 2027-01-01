import { scheduleInDeviceTime } from "@t3tools/client-runtime/pavra/planReview";
import { watchTimeFields, watchTimeInstant } from "@t3tools/client-runtime/pavra/tracking";
import type { AssistantGoal, AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import {
  PAVRA_ROUTINE_LIMITS,
  PAVRA_ROUTINE_TEXT_MAX,
  type PavraRoutine,
  type PavraRoutineProposal,
  type PavraRoutineReportMode,
  type PavraRoutineRun,
  type PavraRoutineSchedule,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTaskCopy } from "@t3tools/shared/pavra/taskProgressCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import {
  PAVRA_ROUTINE_REPORT_MODES,
  pavraWorkCopy,
  routineAutonomyLabel,
  routineReportModeHint,
  routineReportModeLabel,
} from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react";
import {
  CalendarClockIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  HistoryIcon,
  MonitorIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RepeatIcon,
  ServerIcon,
  ShieldAlertIcon,
  WifiOffIcon,
  ZapIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { TimelineRowTimestamp } from "~/components/chat/TimelineRowParts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import {
  NEW_WORK_REPEATS,
  ROUTINE_REPEATS,
  formatRoutineSchedule,
  keyedRoutineRuns,
  resolveValidMachine,
  routineSignature,
  sortRoutineProposals,
  sortRoutines,
  type PavraWorkMachine,
  type RoutineProposalEvaluation,
  type RoutineRepeatChoice,
  type WorkComposeForm,
  type WorkFormValidation,
} from "./AssistantRoutineModel";

const MACHINE_STATE_VARIANT = {
  local: "secondary",
  contacted: "secondary",
  unreachable: "warning",
  unknown: "outline",
} as const;

const RUN_OUTCOME_VARIANT = {
  submitted: "success",
  skipped: "secondary",
  failed: "error",
} as const satisfies Record<PavraRoutineRun["outcome"], "success" | "secondary" | "error">;

function RoutineMachineBadge({
  state,
  lastContactAt,
  timestampFormat = "locale",
}: {
  readonly state: PavraWorkMachine["state"];
  readonly lastContactAt?: string | null;
  readonly timestampFormat?: TimestampFormat;
}) {
  const tcopy = pavraTrackingCopy(useMessages());
  if (state === "contacted" && lastContactAt) {
    return (
      <span className="inline-flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
        {tcopy.lastContact}
        <TimelineRowTimestamp
          alwaysVisible
          className="me-0"
          createdAt={lastContactAt}
          timestampFormat={timestampFormat}
        />
      </span>
    );
  }
  const label =
    state === "local"
      ? tcopy.coordinator
      : state === "contacted"
        ? tcopy.contacted
        : state === "unreachable"
          ? tcopy.unreachable
          : tcopy.unknown;
  return (
    <Badge size="sm" variant={MACHINE_STATE_VARIANT[state]}>
      {label}
    </Badge>
  );
}

function RoutineMachineIcon({ state }: { readonly state?: PavraWorkMachine["state"] | undefined }) {
  if (state === "unreachable") {
    return <WifiOffIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />;
  }
  if (state === "local") {
    return <ServerIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <MonitorIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function RoutineRunOutcomeBadge({
  outcome,
}: {
  readonly outcome: PavraRoutineRun["outcome"];
}) {
  const wcopy = pavraWorkCopy(useMessages());
  return (
    <Badge size="sm" variant={RUN_OUTCOME_VARIANT[outcome]}>
      {wcopy[outcome]}
    </Badge>
  );
}

function RoutineRulesNotice({
  recurring,
  reportMode,
  proactiveOutreachSupported = false,
}: {
  readonly recurring: boolean;
  readonly reportMode?: PavraRoutineReportMode | undefined;
  readonly proactiveOutreachSupported?: boolean;
}) {
  const wcopy = pavraWorkCopy(useMessages());
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/25 p-3 text-xs leading-relaxed text-muted-foreground">
      <div className="flex items-start gap-2 text-foreground">
        <ShieldAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
        <p className="min-w-0 flex-1 wrap-anywhere">
          {recurring ? wcopy.recurringRisk : wcopy.risk}
        </p>
      </div>
      <p className="ps-5.5 wrap-anywhere">{wcopy.scope}</p>
      <p className="ps-5.5 wrap-anywhere">
        {recurring
          ? proactiveOutreachSupported
            ? `${routineReportModeHint(reportMode, wcopy)} ${wcopy.pauseAnyTime}`
            : wcopy.silent
          : wcopy.private}
      </p>
    </div>
  );
}

function RoutineTimeFields({
  schedule,
  label,
  invalid,
  disabled,
  onChange,
}: {
  readonly schedule: PavraRoutineSchedule;
  readonly label: string;
  readonly invalid: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: PavraRoutineSchedule) => void;
}) {
  const copy = pavraWorkspaceCopy(useMessages());
  // Preserve partially cleared fields and DST gaps without wiping the sibling input.
  const [partial, setPartial] = useState<{ date: string; time: string } | null>(null);
  const local = watchTimeFields(schedule);
  const date = local ? local.slice(0, 10) : (partial?.date ?? "");
  const time = local ? local.slice(11) : (partial?.time ?? "");
  const change = (nextDate: string, nextTime: string) => {
    const startAt = watchTimeInstant(`${nextDate}T${nextTime}`, schedule.timeZone);
    setPartial(startAt ? null : { date: nextDate, time: nextTime });
    onChange({ ...schedule, startAt });
  };
  return (
    <div role="group" aria-label={label} className="@container grid min-w-0 grid-cols-1 gap-2">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="grid min-w-0 grid-cols-1 gap-2 @min-[23rem]:grid-cols-2">
        <Input
          type="date"
          aria-label={copy.date}
          aria-invalid={invalid}
          disabled={disabled}
          value={date}
          onChange={(event) => change(event.currentTarget.value, time)}
        />
        <Input
          type="time"
          aria-label={copy.time}
          aria-invalid={invalid}
          disabled={disabled}
          value={time}
          onChange={(event) => change(date, event.currentTarget.value)}
        />
      </div>
    </div>
  );
}

export function RoutineManagementListView({
  snapshot,
  goals = [],
  proactiveOutreachSupported = false,
  machines,
  overviewReady,
  routinesLoading,
  routinesError,
  archived,
  canUpdate,
  canDispatch,
  busy,
  actionError,
  locale,
  timestampFormat,
  onRetryRoutines,
  onNewWork,
  onSelectProposal,
  onSelectRoutine,
  onEditRoutine,
  onPauseResume,
  onRunNow,
  onStopRoutine,
}: {
  readonly snapshot: PavraRoutinesSnapshot | null;
  readonly goals?: readonly AssistantGoal[];
  readonly proactiveOutreachSupported?: boolean;
  readonly machines: readonly PavraWorkMachine[];
  readonly overviewReady: boolean;
  readonly routinesLoading: boolean;
  readonly routinesError: boolean;
  readonly archived: boolean;
  readonly canUpdate: boolean;
  readonly canDispatch: boolean;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly onRetryRoutines: () => void;
  readonly onNewWork: () => void;
  readonly onSelectProposal: (proposalId: string) => void;
  readonly onSelectRoutine: (routineId: string) => void;
  readonly onEditRoutine: (routineId: string) => void;
  readonly onPauseResume: (routine: PavraRoutine) => void;
  readonly onRunNow?: (routine: PavraRoutine) => void;
  readonly onStopRoutine: (routine: PavraRoutine) => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const wcopy = pavraWorkCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const [confirmStop, setConfirmStop] = useState<{
    readonly id: string;
    readonly baseSignature: string;
  } | null>(null);

  const proposals = snapshot ? sortRoutineProposals(snapshot.proposals) : [];
  const routines = snapshot ? sortRoutines(snapshot.items) : [];
  const canCreateAny = !archived && (canDispatch || canUpdate);

  const confirmAndStop = async (routine: PavraRoutine) => {
    const ok = await onStopRoutine(routine);
    if (ok) setConfirmStop(null);
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {!canUpdate && !canDispatch && (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`Permission required to manage machine work.`}
        </p>
      )}
      {archived && (
        <p role="status" className="text-xs text-warning-foreground">
          {wcopy.archived}
        </p>
      )}
      {routinesError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1">{wcopy.error}</span>
          <Button size="xs" variant="outline" onClick={onRetryRoutines}>
            {wcopy.retry}
          </Button>
        </div>
      )}
      {actionError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {wcopy.error}
        </p>
      )}

      {proposals.length > 0 && (
        <section aria-label={wcopy.proposals} className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-xs font-medium text-warning-foreground">{wcopy.proposals}</h3>
            <span className="text-xs tabular-nums text-muted-foreground">{proposals.length}</span>
          </div>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {proposals.map((proposal) => {
              const schedule = formatRoutineSchedule(
                proposal.schedule,
                proposal.schedule.startAt,
                wcopy,
                locale,
              );
              const liveMachine = overviewReady
                ? resolveValidMachine(machines, proposal.machineId)
                : null;
              return (
                <li
                  key={proposal.id}
                  className="rounded-2xl border border-warning/30 bg-warning/6 p-1.5"
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSelectProposal(proposal.id)}
                    className="flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-2 rounded-xl p-2 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
                  >
                    <CalendarClockIcon
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge size="sm" variant="warning">
                          {wcopy.waiting}
                        </Badge>
                        <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                          <RoutineMachineIcon state={liveMachine?.state} />
                          <span dir="auto" className="truncate">
                            {liveMachine?.name ?? proposal.machineName}
                          </span>
                        </span>
                      </span>
                      <span
                        dir="auto"
                        className="mt-1 line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                      >
                        {proposal.text}
                      </span>
                      <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">
                        {schedule.repeatLabel} · {schedule.formattedTime} · {schedule.timeZone}
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="mt-1 size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section aria-label={wcopy.routines} className="flex min-w-0 flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-xs font-medium text-muted-foreground">{wcopy.routines}</h3>
            {routines.length > 0 && (
              <span className="text-xs tabular-nums text-muted-foreground">{routines.length}</span>
            )}
          </div>
          <Button size="xs" variant="outline" disabled={busy || !canCreateAny} onClick={onNewWork}>
            <PlusIcon aria-hidden />
            {wcopy.newWork}
          </Button>
        </div>

        {routinesLoading && !snapshot ? (
          <p role="status" className="py-6 text-center text-sm text-muted-foreground">
            {gt`Loading…`}
          </p>
        ) : routines.length === 0 && !routinesError ? (
          <div className="flex flex-col gap-1.5 rounded-2xl border border-border/70 bg-muted/20 px-4 py-6 text-center">
            <p className="text-sm text-muted-foreground">{wcopy.empty}</p>
            <p className="text-xs leading-relaxed text-muted-foreground">{wcopy.silent}</p>
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
            {routines.map((routine) => {
              const liveMachine = overviewReady
                ? resolveValidMachine(machines, routine.machineId)
                : null;
              const nextSchedule = formatRoutineSchedule(
                routine.schedule,
                routine.nextAt,
                wcopy,
                locale,
              );
              const latestRun = keyedRoutineRuns(routine.runs)[0]?.run ?? null;
              const isConfirmingStop = confirmStop?.id === routine.id;
              const stopConflict =
                isConfirmingStop && confirmStop.baseSignature !== routineSignature(routine);

              return (
                <li
                  key={routine.id}
                  className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/80 bg-muted/20 p-2.5"
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSelectRoutine(routine.id)}
                    className="flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2 rounded-xl p-1 text-start outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
                  >
                    <RepeatIcon
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1">
                      <span
                        dir="auto"
                        className="line-clamp-2 block text-sm/5 font-medium text-foreground wrap-anywhere"
                      >
                        {routine.text}
                      </span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span className="inline-flex min-w-0 items-center gap-1">
                          <RoutineMachineIcon state={liveMachine?.state} />
                          <span dir="auto" className="truncate">
                            {liveMachine?.name ?? routine.machineName}
                          </span>
                        </span>
                        {liveMachine && <RoutineMachineBadge state={liveMachine.state} />}
                        {routine.paused ? (
                          <Badge size="sm" variant="secondary">
                            {wcopy.paused}
                          </Badge>
                        ) : (
                          <span className="wrap-anywhere">
                            {nextSchedule.repeatLabel} · {nextSchedule.formattedTime} ·{" "}
                            {nextSchedule.timeZone}
                          </span>
                        )}
                        {proactiveOutreachSupported && (
                          <Badge size="sm" variant="outline">
                            {routineReportModeLabel(routine.reportMode, wcopy)}
                          </Badge>
                        )}
                        {routineAutonomyLabel(routine.autonomy, wcopy) && (
                          <Badge size="sm" variant="secondary">
                            {routineAutonomyLabel(routine.autonomy, wcopy)}
                          </Badge>
                        )}
                        {routine.goalId &&
                          goals.find((goal) => goal.id === routine.goalId)?.title && (
                            <Badge size="sm" variant="secondary">
                              {goals.find((goal) => goal.id === routine.goalId)?.title}
                            </Badge>
                          )}
                      </span>
                      {latestRun && (
                        <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <RoutineRunOutcomeBadge outcome={latestRun.outcome} />
                          <TimelineRowTimestamp
                            alwaysVisible
                            className="me-0"
                            createdAt={latestRun.at}
                            timestampFormat={timestampFormat}
                          />
                        </span>
                      )}
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="mt-1 size-4 shrink-0 text-muted-foreground"
                    />
                  </button>

                  {isConfirmingStop ? (
                    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-background/70 p-2.5">
                      <p className="text-xs leading-relaxed text-foreground">{wcopy.stopHint}</p>
                      {stopConflict && (
                        <p role="alert" className="text-xs text-warning-foreground">
                          {wcopy.conflict}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => setConfirmStop(null)}
                        >
                          {wcopy.cancel}
                        </Button>
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={busy || archived || !canUpdate || stopConflict}
                          onClick={() => void confirmAndStop(routine)}
                        >
                          {wcopy.stop}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 ps-1">
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={busy}
                        onClick={() => onSelectRoutine(routine.id)}
                      >
                        <HistoryIcon aria-hidden />
                        {wcopy.history}
                      </Button>
                      {canUpdate && !archived && (
                        <>
                          {onRunNow && !routine.paused && (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => onRunNow(routine)}
                            >
                              <ZapIcon aria-hidden />
                              {pcopy.routineRunNow}
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => onEditRoutine(routine.id)}
                          >
                            <PencilIcon aria-hidden />
                            {wcopy.edit}
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => onPauseResume(routine)}
                          >
                            {routine.paused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
                            {routine.paused ? wcopy.resume : wcopy.pause}
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost-destructive"
                            disabled={busy}
                            onClick={() =>
                              setConfirmStop({
                                id: routine.id,
                                baseSignature: routineSignature(routine),
                              })
                            }
                          >
                            {wcopy.stop}
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export function RoutineProposalReviewView({
  proposal,
  goals = [],
  proactiveOutreachSupported = false,
  proposalIndex,
  proposalCount,
  evaluation,
  busy,
  actionError,
  locale,
  timestampFormat,
  onStepProposal,
  onReloadProposal,
  onRetryOverview,
}: {
  readonly proposal: PavraRoutineProposal;
  readonly goals?: readonly AssistantGoal[];
  readonly proactiveOutreachSupported?: boolean;
  readonly proposalIndex: number;
  readonly proposalCount: number;
  readonly evaluation: RoutineProposalEvaluation;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly onStepProposal: (delta: -1 | 1) => void;
  readonly onReloadProposal: () => void;
  readonly onRetryOverview: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const wcopy = pavraWorkCopy(m);
  const acopy = pavraActivityCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const taskCopy = pavraTaskCopy(m);

  const formatted = formatRoutineSchedule(
    proposal.schedule,
    proposal.schedule.startAt,
    wcopy,
    locale,
  );
  const localTime = scheduleInDeviceTime(proposal.schedule, locale);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge size="sm" variant="warning">
            {wcopy.waiting}
          </Badge>
          <TimelineRowTimestamp
            alwaysVisible
            className="me-0 text-xs text-muted-foreground"
            createdAt={proposal.createdAt}
            timestampFormat={timestampFormat}
          />
        </div>
        {proposalCount > 1 && (
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={busy}
              aria-label={gt({ context: "button, previous suggestion" })`Previous suggestion`}
              onClick={() => onStepProposal(-1)}
            >
              <ChevronLeftIcon aria-hidden />
            </Button>
            <span className="text-xs tabular-nums text-muted-foreground">
              {proposalIndex + 1} / {proposalCount}
            </span>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={busy}
              aria-label={gt({ context: "button, next suggestion" })`Next suggestion`}
              onClick={() => onStepProposal(1)}
            >
              <ChevronRightIcon aria-hidden />
            </Button>
          </div>
        )}
      </div>

      {evaluation.blockReason && (
        <div
          role={evaluation.blockReason === "loadingMachines" ? "status" : "alert"}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2.5 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">
            {evaluation.blockReason === "permission"
              ? gt`Permission required to manage machine work.`
              : evaluation.blockReason === "conflict"
                ? wcopy.conflict
                : evaluation.blockReason === "archived"
                  ? wcopy.archived
                  : evaluation.blockReason === "overviewError"
                    ? tcopy.loadError
                    : evaluation.blockReason === "loadingMachines"
                      ? gt`Loading…`
                      : evaluation.blockReason === "expired"
                        ? acopy.stale
                        : evaluation.blockReason === "limit"
                          ? gt`Recurring work limit reached (${{ limit: PAVRA_ROUTINE_LIMITS.items }}).`
                          : wcopy.invalid}
          </span>
          {evaluation.blockReason === "conflict" && (
            <Button size="xs" variant="outline" disabled={busy} onClick={onReloadProposal}>
              {wcopy.reload}
            </Button>
          )}
          {evaluation.blockReason === "overviewError" && (
            <Button size="xs" variant="outline" disabled={busy} onClick={onRetryOverview}>
              {tcopy.retry}
            </Button>
          )}
        </div>
      )}

      <p className="text-xs leading-relaxed text-muted-foreground">{wcopy.reviewHint}</p>

      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-muted/25 p-3.5">
        <dl className="m-0 grid grid-cols-1 gap-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.machine}</dt>
            <dd className="m-0 flex min-w-0 flex-1 basis-32 flex-wrap items-center gap-1.5 text-foreground">
              <RoutineMachineIcon state={evaluation.validMachine?.state} />
              <span dir="auto" className="min-w-0 font-medium wrap-anywhere">
                {evaluation.validMachine?.name ?? proposal.machineName}
              </span>
              {evaluation.validMachine ? (
                <RoutineMachineBadge
                  state={evaluation.validMachine.state}
                  lastContactAt={evaluation.validMachine.lastContactAt}
                  timestampFormat={timestampFormat}
                />
              ) : evaluation.blockReason === "invalidMachine" ? (
                <Badge size="sm" variant="warning">
                  {taskCopy.unknownMachine}
                </Badge>
              ) : null}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.repeat}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 font-medium text-foreground">
              {formatted.repeatLabel}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.starts}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
              {formatted.formattedTime}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.tz}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
              {formatted.timeZone}
            </dd>
          </div>
          {localTime && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{wcopy.deviceTime}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {localTime}
              </dd>
            </div>
          )}
          {proactiveOutreachSupported && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.reportModeLabel}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {routineReportModeLabel(proposal.reportMode, wcopy)}
              </dd>
            </div>
          )}
          {proposal.goalId && goals.find((goal) => goal.id === proposal.goalId) && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.linkedGoalLabel}</dt>
              <dd dir="auto" className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {goals.find((goal) => goal.id === proposal.goalId)?.title}
              </dd>
            </div>
          )}
          {routineAutonomyLabel(proposal.autonomy, wcopy) && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.autonomyLabel}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {routineAutonomyLabel(proposal.autonomy, wcopy)}
              </dd>
            </div>
          )}
        </dl>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{wcopy.task}</span>
          <div className="rounded-xl border border-border/70 bg-background/75 p-2.5">
            <p dir="auto" className="text-sm/6 text-foreground whitespace-pre-wrap wrap-anywhere">
              {proposal.text}
            </p>
          </div>
        </div>
      </div>

      <RoutineRulesNotice
        recurring
        proactiveOutreachSupported={proactiveOutreachSupported}
        reportMode={proposal.reportMode}
      />

      {actionError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {wcopy.error}
        </p>
      )}
    </div>
  );
}

export function RoutineDetailView({
  session,
  routine,
  goals = [],
  liveMachine,
  overviewReady,
  archived,
  canUpdate,
  busy,
  actionError,
  locale,
  timestampFormat,
  onEdit,
  onPauseResume,
  onRunNow,
  onStop,
  onOpenTask,
}: {
  readonly session: AssistantSession;
  readonly routine: PavraRoutine;
  readonly goals?: readonly AssistantGoal[];
  readonly liveMachine: PavraWorkMachine | null;
  readonly overviewReady: boolean;
  readonly archived: boolean;
  readonly canUpdate: boolean;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly onEdit: () => void;
  readonly onPauseResume: () => void;
  readonly onRunNow?: () => void;
  readonly onStop: () => Promise<boolean>;
  readonly onOpenTask: (taskId: string, title: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const wcopy = pavraWorkCopy(m);
  const pcopy = pavraProactiveCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const [confirmStopBase, setConfirmStopBase] = useState<string | null>(null);

  const formattedNext = formatRoutineSchedule(routine.schedule, routine.nextAt, wcopy, locale);
  const runs = keyedRoutineRuns(routine.runs);
  const stopConflict = confirmStopBase !== null && confirmStopBase !== routineSignature(routine);

  const confirmAndStop = async () => {
    const ok = await onStop();
    if (ok) setConfirmStopBase(null);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {!canUpdate && (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`Permission required to manage machine work.`}
        </p>
      )}
      {archived && (
        <p role="status" className="text-xs text-warning-foreground">
          {wcopy.archived}
        </p>
      )}

      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-muted/25 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge size="sm" variant={routine.paused ? "secondary" : "info"}>
            {routine.paused ? wcopy.paused : formattedNext.repeatLabel}
          </Badge>
          {overviewReady && !liveMachine && (
            <Badge size="sm" variant="warning">
              {taskCopy.unknownMachine}
            </Badge>
          )}
        </div>

        <dl className="m-0 grid grid-cols-1 gap-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.machine}</dt>
            <dd className="m-0 flex min-w-0 flex-1 basis-32 flex-wrap items-center gap-1.5 text-foreground">
              <RoutineMachineIcon state={liveMachine?.state} />
              <span dir="auto" className="min-w-0 font-medium wrap-anywhere">
                {liveMachine?.name ?? routine.machineName}
              </span>
              {liveMachine && <RoutineMachineBadge state={liveMachine.state} />}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.repeat}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground">
              {formattedNext.repeatLabel}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.next}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
              {routine.paused ? wcopy.paused : formattedNext.formattedTime}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.tz}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
              {formattedNext.timeZone}
            </dd>
          </div>
          {session.proactiveOutreachSupported === true && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.reportModeLabel}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {routineReportModeLabel(routine.reportMode, wcopy)}
              </dd>
            </div>
          )}
          {routine.goalId && goals.find((goal) => goal.id === routine.goalId) && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.linkedGoalLabel}</dt>
              <dd dir="auto" className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {goals.find((goal) => goal.id === routine.goalId)?.title}
              </dd>
            </div>
          )}
          {routineAutonomyLabel(routine.autonomy, wcopy) && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.autonomyLabel}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {routineAutonomyLabel(routine.autonomy, wcopy)}
              </dd>
            </div>
          )}
        </dl>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{wcopy.task}</span>
          <div className="max-h-56 overflow-y-auto rounded-xl border border-border/70 bg-background/75 p-2.5">
            <p dir="auto" className="text-sm/6 text-foreground whitespace-pre-wrap wrap-anywhere">
              {routine.text}
            </p>
          </div>
        </div>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        {session.proactiveOutreachSupported === true
          ? routineReportModeHint(routine.reportMode, wcopy)
          : wcopy.silent}
      </p>

      {confirmStopBase !== null ? (
        <div className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-muted/25 p-3">
          <p className="text-xs leading-relaxed text-foreground">{wcopy.stopHint}</p>
          {stopConflict && (
            <p role="alert" className="text-xs text-warning-foreground">
              {wcopy.conflict}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmStopBase(null)}
            >
              {wcopy.cancel}
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={busy || archived || !canUpdate || stopConflict}
              onClick={() => void confirmAndStop()}
            >
              {wcopy.stop}
            </Button>
          </div>
        </div>
      ) : (
        canUpdate &&
        !archived && (
          <div className="flex flex-wrap items-center gap-2">
            {onRunNow && !routine.paused && (
              <Button size="sm" variant="default" disabled={busy} onClick={onRunNow}>
                <ZapIcon aria-hidden />
                {pcopy.routineRunNow}
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={busy} onClick={onEdit}>
              <PencilIcon aria-hidden />
              {wcopy.edit}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={onPauseResume}>
              {routine.paused ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
              {routine.paused ? wcopy.resume : wcopy.pause}
            </Button>
            <Button
              size="sm"
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => setConfirmStopBase(routineSignature(routine))}
            >
              {wcopy.stop}
            </Button>
          </div>
        )
      )}

      {actionError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {wcopy.error}
        </p>
      )}

      <section
        aria-label={wcopy.history}
        className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-4"
      >
        <div className="flex items-center gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{wcopy.history}</h3>
          {runs.length > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">{runs.length}</span>
          )}
        </div>
        {runs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{wcopy.noRuns}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-border/60 p-0">
            {runs.map(({ key, run }) => (
              <li
                key={key}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <RoutineRunOutcomeBadge outcome={run.outcome} />
                  <TimelineRowTimestamp
                    alwaysVisible
                    className="me-0 text-xs text-muted-foreground"
                    createdAt={run.at}
                    timestampFormat={timestampFormat}
                  />
                </div>
                {run.taskId && session.tasksSupported && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onOpenTask(run.taskId!, routine.text)}
                  >
                    {wcopy.open}
                    <ChevronRightIcon aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function RoutineComposeStepView({
  form,
  goals = [],
  museSupported = false,
  proactiveOutreachSupported = false,
  isEditing,
  machines,
  overviewLoading,
  overviewError,
  routinesError,
  archived,
  conflict,
  routineRemoved,
  validation,
  busy,
  reloadToken,
  onChange,
  onChangeRepeat,
  onRetryOverview,
  onRetryRoutines,
  onReloadRoutine,
}: {
  readonly form: WorkComposeForm;
  readonly goals?: readonly AssistantGoal[];
  readonly museSupported?: boolean;
  readonly proactiveOutreachSupported?: boolean;
  readonly isEditing: boolean;
  readonly machines: readonly PavraWorkMachine[];
  readonly overviewLoading: boolean;
  readonly overviewError: boolean;
  readonly routinesError: boolean;
  readonly archived: boolean;
  readonly conflict: boolean;
  readonly routineRemoved: boolean;
  readonly validation: WorkFormValidation;
  readonly busy: boolean;
  readonly reloadToken: number;
  readonly onChange: (next: WorkComposeForm) => void;
  readonly onChangeRepeat: (repeat: RoutineRepeatChoice) => void;
  readonly onRetryOverview: () => void;
  readonly onRetryRoutines: () => void;
  readonly onReloadRoutine: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const wcopy = pavraWorkCopy(m);
  const tcopy = pavraTrackingCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const taskInputId = useId();

  const repeatChoices: readonly RoutineRepeatChoice[] = isEditing
    ? ROUTINE_REPEATS
    : NEW_WORK_REPEATS;
  const recurring = form.repeat !== "once";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {validation.noPermission && (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`Permission required to manage machine work.`}
        </p>
      )}
      {archived && (
        <p role="status" className="text-xs text-warning-foreground">
          {wcopy.archived}
        </p>
      )}
      {conflict && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            {routineRemoved ? copy.unavailable : wcopy.conflict}
          </span>
          {!routineRemoved && (
            <Button size="xs" variant="outline" disabled={busy} onClick={onReloadRoutine}>
              {wcopy.reload}
            </Button>
          )}
        </div>
      )}
      {overviewError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1">{tcopy.loadError}</span>
          <Button size="xs" variant="outline" onClick={onRetryOverview}>
            {tcopy.retry}
          </Button>
        </div>
      )}
      {recurring && routinesError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1">{wcopy.error}</span>
          <Button size="xs" variant="outline" onClick={onRetryRoutines}>
            {wcopy.retry}
          </Button>
        </div>
      )}
      {validation.atLimit && (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`Recurring work limit reached (${{ limit: PAVRA_ROUTINE_LIMITS.items }}).`}
        </p>
      )}

      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">{wcopy.machine}</span>
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={overviewLoading || busy}
            onClick={onRetryOverview}
          >
            <RefreshCwIcon aria-hidden />
            {tcopy.refresh}
          </Button>
        </div>
        {overviewLoading && machines.length === 0 ? (
          <p role="status" className="py-2 text-xs text-muted-foreground">
            {gt`Loading…`}
          </p>
        ) : !overviewError && machines.length === 0 ? (
          <p role="status" className="py-2 text-xs text-muted-foreground">
            {gt`No machines are available for this chat.`}
          </p>
        ) : (
          <Select
            value={validation.validMachine ? form.machineId : ""}
            disabled={busy || archived || machines.length === 0}
            onValueChange={(value) => {
              const selected = resolveValidMachine(machines, value ?? "");
              onChange({ ...form, machineId: selected?.id ?? "" });
            }}
          >
            <SelectTrigger
              aria-label={wcopy.machine}
              aria-invalid={validation.unknownMachine || undefined}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
                {validation.validMachine ? (
                  <>
                    <RoutineMachineIcon state={validation.validMachine.state} />
                    <span dir="auto" className="min-w-0 truncate">
                      {validation.validMachine.name}
                    </span>
                  </>
                ) : (
                  <span className="truncate text-muted-foreground">
                    {validation.unknownMachine ? taskCopy.unknownMachine : wcopy.select}
                  </span>
                )}
              </span>
            </SelectTrigger>
            <SelectPopup>
              {machines.map((machine) => (
                <SelectItem key={machine.id} value={machine.id}>
                  <span className="flex min-w-0 items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <RoutineMachineIcon state={machine.state} />
                      <span dir="auto" className="truncate">
                        {machine.name}
                      </span>
                    </span>
                    <RoutineMachineBadge state={machine.state} />
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        {validation.unknownMachine && (
          <p role="alert" className="text-xs text-warning-foreground">
            {wcopy.invalid}
          </p>
        )}
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <label htmlFor={taskInputId} className="font-medium text-muted-foreground">
            {wcopy.task}
          </label>
          <span
            className={
              validation.textTooLong
                ? "tabular-nums text-destructive-foreground"
                : "tabular-nums text-muted-foreground"
            }
          >
            {validation.trimmedText.length} / {PAVRA_ROUTINE_TEXT_MAX}
          </span>
        </div>
        <Textarea
          id={taskInputId}
          rows={4}
          dir="auto"
          maxLength={PAVRA_ROUTINE_TEXT_MAX}
          disabled={busy || archived}
          aria-invalid={validation.textTooLong || undefined}
          value={form.text}
          onChange={(event) => onChange({ ...form, text: event.currentTarget.value })}
        />
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{wcopy.repeat}</span>
        <div role="group" aria-label={wcopy.repeat} className="flex flex-wrap gap-1.5">
          {repeatChoices.map((choice) => (
            <Button
              key={choice}
              size="sm-touch"
              variant={form.repeat === choice ? "outline" : "ghost-muted"}
              aria-pressed={form.repeat === choice}
              disabled={busy || archived}
              onClick={() => onChangeRepeat(choice)}
            >
              {wcopy[choice]}
            </Button>
          ))}
        </div>
      </div>

      {recurring && (
        <div className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-border/70 bg-muted/20 p-3">
          <RoutineTimeFields
            key={`${form.schedule.timeZone}:${reloadToken}`}
            schedule={{ ...form.schedule, repeat: form.repeat }}
            label={wcopy.starts}
            invalid={validation.invalidTime}
            disabled={busy || archived}
            onChange={(nextSchedule) => onChange({ ...form, schedule: nextSchedule })}
          />
          {validation.invalidTime && (
            <p role="alert" className="text-xs text-destructive-foreground">
              {copy.futureTime}
            </p>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground wrap-anywhere">
            {wcopy.tz}: {form.schedule.timeZone}
          </p>

          {proactiveOutreachSupported && (
            <div className="grid min-w-0 grid-cols-1 gap-1.5 border-t border-border/60 pt-2.5">
              <span className="text-xs font-medium text-muted-foreground">
                {wcopy.reportModeLabel}
              </span>
              <div
                role="group"
                aria-label={wcopy.reportModeLabel}
                className="flex flex-wrap gap-1.5"
              >
                {PAVRA_ROUTINE_REPORT_MODES.map((mode) => (
                  <Button
                    key={mode}
                    size="xs"
                    variant={form.reportMode === mode ? "outline" : "ghost-muted"}
                    aria-pressed={form.reportMode === mode}
                    disabled={busy || archived}
                    onClick={() => onChange({ ...form, reportMode: mode })}
                  >
                    {routineReportModeLabel(mode, wcopy)}
                  </Button>
                ))}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {routineReportModeHint(form.reportMode, wcopy)}
              </p>
            </div>
          )}

          {museSupported && goals.length > 0 && (
            <div className="grid min-w-0 grid-cols-1 gap-1.5 border-t border-border/60 pt-2.5">
              <span className="text-xs font-medium text-muted-foreground">
                {wcopy.linkedGoalLabel}
              </span>
              <Select
                value={form.goalId ?? "__none__"}
                disabled={busy || archived}
                onValueChange={(value) => {
                  onChange({
                    ...form,
                    goalId: !value || value === "__none__" ? null : value,
                  });
                }}
              >
                <SelectTrigger aria-label={wcopy.linkedGoalLabel}>
                  <span dir="auto" className="min-w-0 flex-1 truncate text-start">
                    {form.goalId
                      ? (goals.find((goal) => goal.id === form.goalId)?.title ??
                        wcopy.linkedGoalNone)
                      : wcopy.linkedGoalNone}
                  </span>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="__none__">{wcopy.linkedGoalNone}</SelectItem>
                  {goals
                    .filter((goal) => !goal.completed || goal.id === form.goalId)
                    .map((goal) => (
                      <SelectItem key={goal.id} value={goal.id}>
                        <span dir="auto" className="truncate">
                          {goal.title}
                        </span>
                      </SelectItem>
                    ))}
                </SelectPopup>
              </Select>
            </div>
          )}
        </div>
      )}

      <p className="text-xs leading-relaxed text-muted-foreground">
        {wcopy.cost} · {wcopy.private}
      </p>
    </div>
  );
}

export function RoutineReviewStepView({
  form,
  goals = [],
  museSupported = false,
  proactiveOutreachSupported = false,
  validation,
  archived,
  conflict,
  routineRemoved,
  busy,
  actionError,
  locale,
  timestampFormat = "locale",
  onReloadRoutine,
}: {
  readonly form: WorkComposeForm;
  readonly goals?: readonly AssistantGoal[];
  readonly museSupported?: boolean;
  readonly proactiveOutreachSupported?: boolean;
  readonly validation: WorkFormValidation;
  readonly archived: boolean;
  readonly conflict: boolean;
  readonly routineRemoved: boolean;
  readonly busy: boolean;
  readonly actionError: boolean;
  readonly locale: string | undefined;
  readonly timestampFormat?: TimestampFormat;
  readonly onReloadRoutine: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const copy = pavraWorkspaceCopy(m);
  const wcopy = pavraWorkCopy(m);
  const taskCopy = pavraTaskCopy(m);
  const recurring = form.repeat !== "once";
  const localTime = recurring
    ? scheduleInDeviceTime({ ...form.schedule, repeat: form.repeat }, locale)
    : null;
  const formatted = recurring
    ? formatRoutineSchedule(
        { ...form.schedule, repeat: form.repeat },
        form.schedule.startAt,
        wcopy,
        locale,
      )
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-xs leading-relaxed text-muted-foreground">{wcopy.reviewHint}</p>

      {validation.noPermission && (
        <p role="alert" className="text-xs text-warning-foreground">
          {gt`Permission required to manage machine work.`}
        </p>
      )}
      {archived && (
        <p role="status" className="text-xs text-warning-foreground">
          {wcopy.archived}
        </p>
      )}
      {conflict && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            {routineRemoved ? copy.unavailable : wcopy.conflict}
          </span>
          {!routineRemoved && (
            <Button size="xs" variant="outline" disabled={busy} onClick={onReloadRoutine}>
              {wcopy.reload}
            </Button>
          )}
        </div>
      )}
      {!conflict &&
        !archived &&
        !validation.noPermission &&
        (validation.invalidTime ||
          validation.unknownMachine ||
          validation.invalidText ||
          validation.atLimit) && (
          <p role="alert" className="text-xs text-warning-foreground">
            {validation.invalidTime
              ? copy.futureTime
              : validation.atLimit
                ? gt`Recurring work limit reached (${{ limit: PAVRA_ROUTINE_LIMITS.items }}).`
                : wcopy.invalid}
          </p>
        )}

      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-muted/25 p-3.5">
        <dl className="m-0 grid grid-cols-1 gap-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.machine}</dt>
            <dd className="m-0 flex min-w-0 flex-1 basis-32 flex-wrap items-center gap-1.5 text-foreground">
              <RoutineMachineIcon state={validation.validMachine?.state} />
              <span dir="auto" className="min-w-0 font-medium wrap-anywhere">
                {validation.validMachine?.name ?? taskCopy.unknownMachine}
              </span>
              {validation.validMachine && (
                <RoutineMachineBadge
                  state={validation.validMachine.state}
                  lastContactAt={validation.validMachine.lastContactAt}
                  timestampFormat={timestampFormat}
                />
              )}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <dt className="shrink-0 text-muted-foreground">{wcopy.repeat}</dt>
            <dd className="m-0 min-w-0 flex-1 basis-32 font-medium text-foreground">
              {wcopy[form.repeat]}
            </dd>
          </div>
          {formatted && (
            <>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <dt className="shrink-0 text-muted-foreground">{wcopy.starts}</dt>
                <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                  {formatted.formattedTime}
                </dd>
              </div>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <dt className="shrink-0 text-muted-foreground">{wcopy.tz}</dt>
                <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                  {formatted.timeZone}
                </dd>
              </div>
            </>
          )}
          {localTime && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{wcopy.deviceTime}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {localTime}
              </dd>
            </div>
          )}
          {recurring && proactiveOutreachSupported && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <dt className="shrink-0 text-muted-foreground">{wcopy.reportModeLabel}</dt>
              <dd className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere">
                {routineReportModeLabel(form.reportMode, wcopy)}
              </dd>
            </div>
          )}
          {recurring &&
            museSupported &&
            form.goalId &&
            goals.find((goal) => goal.id === form.goalId) && (
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <dt className="shrink-0 text-muted-foreground">{wcopy.linkedGoalLabel}</dt>
                <dd
                  dir="auto"
                  className="m-0 min-w-0 flex-1 basis-32 text-foreground wrap-anywhere"
                >
                  {goals.find((goal) => goal.id === form.goalId)?.title}
                </dd>
              </div>
            )}
        </dl>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{wcopy.task}</span>
          <div className="rounded-xl border border-border/70 bg-background/75 p-2.5">
            <p dir="auto" className="text-sm/6 text-foreground whitespace-pre-wrap wrap-anywhere">
              {validation.trimmedText}
            </p>
          </div>
        </div>
      </div>

      <RoutineRulesNotice
        recurring={recurring}
        proactiveOutreachSupported={proactiveOutreachSupported}
        {...(recurring ? { reportMode: form.reportMode } : {})}
      />

      {actionError && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {wcopy.error}
        </p>
      )}
    </div>
  );
}
