import { scheduleInDeviceTime } from "@t3tools/client-runtime/pavra/planReview";
import type { AssistantGoal } from "@t3tools/client-runtime/pavra/workspace";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import {
  PAVRA_ROUTINE_TEXT_MAX,
  type PavraRoutine,
  type PavraRoutineProposal,
  type PavraRoutineReportMode,
  type PavraRoutineRun,
} from "@t3tools/contracts/pavraRoutines";
import { pavraActivityCopy } from "@t3tools/shared/pavra/activityCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { pavraTrackingCopy } from "@t3tools/shared/pavra/trackingCopy";
import {
  PAVRA_ROUTINE_REPORT_MODES,
  pavraWorkCopy,
  routineAutonomyLabel,
  routineReportModeHint,
  routineReportModeLabel,
} from "@t3tools/shared/pavra/workCopy";
import { pavraWorkspaceCopy } from "@t3tools/shared/pavra/workspaceCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import {
  ROUTINE_REPEAT_OPTIONS,
  WORK_REPEAT_OPTIONS,
  applyRoutinePickerSelection,
  canEditRoutine,
  canResumeRoutine,
  evaluateRoutineProposal,
  formatRoutineSchedule,
  hasRoutineConflict,
  isRoutineMachineUnavailable,
  isValidFutureRoutineSchedule,
  keyedRoutineRuns,
  routinePickerDate,
  sortRoutines,
  type RoutineProposalBlockReason,
  type RoutineProposalEvaluation,
  type WorkFormEvaluation,
  type WorkFormState,
  type WorkMachine,
  type WorkRepeatMode,
} from "./AssistantWork.logic";
import { usePersonalChatTheme } from "./PersonalChatTheme";

const OUTCOME_PILL_CLASS = {
  submitted: "bg-subtle",
  skipped: "bg-warning",
  failed: "bg-danger",
} as const satisfies Record<PavraRoutineRun["outcome"], string>;

const OUTCOME_DOT_CLASS = {
  submitted: "bg-adaptive-emerald-600-400",
  skipped: "bg-warning-foreground",
  failed: "bg-danger-foreground",
} as const satisfies Record<PavraRoutineRun["outcome"], string>;

const OUTCOME_TEXT_CLASS = {
  submitted: "text-adaptive-emerald-600-400",
  skipped: "text-warning-foreground",
  failed: "text-danger-foreground",
} as const satisfies Record<PavraRoutineRun["outcome"], string>;

const MACHINE_BADGE_BG = {
  local: "bg-subtle",
  contacted: "bg-subtle",
  unreachable: "bg-warning",
  unknown: "bg-subtle",
} as const satisfies Record<WorkMachine["state"], string>;

const MACHINE_BADGE_DOT = {
  local: "bg-foreground-secondary",
  contacted: "bg-foreground-muted",
  unreachable: "bg-warning-foreground",
  unknown: "bg-foreground-muted",
} as const satisfies Record<WorkMachine["state"], string>;

const MACHINE_BADGE_TEXT = {
  local: "text-foreground-secondary",
  contacted: "text-foreground-muted",
  unreachable: "text-warning-foreground",
  unknown: "text-foreground-muted",
} as const satisfies Record<WorkMachine["state"], string>;

function useWorkExtraCopy() {
  const gt = useGT();
  return {
    noPermission: gt`You do not have permission to manage machine work.`,
    machineUnavailable: gt`This machine is no longer bound to this assistant.`,
    noMachines: gt`No bound machines are available in this chat.`,
    limitReached: gt`Recurring work limit reached for this chat.`,
  };
}

function useMachineStateLabels() {
  const trackCopy = pavraTrackingCopy(useMessages());
  return {
    local: trackCopy.coordinator,
    contacted: trackCopy.contacted,
    unreachable: trackCopy.unreachable,
    unknown: trackCopy.unknown,
  } as const satisfies Record<WorkMachine["state"], string>;
}

export function RoutineOutcomeBadge({ outcome }: { readonly outcome: PavraRoutineRun["outcome"] }) {
  const workCopy = pavraWorkCopy(useMessages());
  return (
    <View
      className={cn(
        "shrink-0 flex-row items-center gap-1.5 rounded-full px-2 py-0.5",
        OUTCOME_PILL_CLASS[outcome],
      )}
    >
      <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", OUTCOME_DOT_CLASS[outcome])} />
      <Text className={cn("font-t3-bold text-2xs", OUTCOME_TEXT_CLASS[outcome])}>
        {workCopy[outcome]}
      </Text>
    </View>
  );
}

export function WorkMachineStateBadge({
  state,
  lastContactAt,
}: {
  readonly state: WorkMachine["state"];
  readonly lastContactAt?: string | null;
}) {
  const labels = useMachineStateLabels();
  const format = useMessageTimeFormatter();
  const tracking = pavraTrackingCopy(useMessages());
  if (state === "contacted" && lastContactAt) {
    return (
      <Text className="min-w-0 shrink text-xs text-foreground-muted">
        {tracking.lastContact} · {format(lastContactAt)}
      </Text>
    );
  }
  return (
    <View
      className={cn(
        "shrink-0 flex-row items-center gap-1.5 rounded-full px-2 py-0.5",
        MACHINE_BADGE_BG[state],
      )}
    >
      <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", MACHINE_BADGE_DOT[state])} />
      <Text className={cn("font-t3-bold text-2xs", MACHINE_BADGE_TEXT[state])}>
        {labels[state]}
      </Text>
    </View>
  );
}

export function WorkAlertBanner({
  tone = "warning",
  icon = "exclamationmark.triangle",
  message,
  actionLabel,
  onAction,
  disabled = false,
}: {
  readonly tone?: "warning" | "danger" | "subtle";
  readonly icon?: AppSymbolName;
  readonly message: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly disabled?: boolean;
}) {
  const bgClass = tone === "danger" ? "bg-danger" : tone === "subtle" ? "bg-subtle" : "bg-warning";
  const textClass =
    tone === "danger"
      ? "text-danger-foreground"
      : tone === "subtle"
        ? "text-foreground-secondary"
        : "text-warning-foreground";
  const iconClass =
    tone === "danger"
      ? "accent-danger-foreground"
      : tone === "subtle"
        ? "accent-foreground-secondary"
        : "accent-warning-foreground";

  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className={cn("gap-2.5 rounded-2xl px-3.5 py-3", bgClass)}
    >
      <View className="flex-row items-start gap-2.5">
        <View className="pt-0.5">
          <SymbolView name={icon} size={16} tintColorClassName={iconClass} />
        </View>
        <Text className={cn("min-w-0 flex-1 text-sm leading-relaxed font-t3-medium", textClass)}>
          {message}
        </Text>
      </View>
      {actionLabel && onAction ? (
        <View className="flex-row flex-wrap justify-end">
          <Button size="compact" label={actionLabel} disabled={disabled} onPress={onAction} />
        </View>
      ) : null}
    </View>
  );
}

function SectionHeading({ title, count }: { readonly title: string; readonly count?: number }) {
  return (
    <View className="flex-row items-center gap-2 pb-1">
      <Text
        accessibilityRole="header"
        className="font-t3-semibold text-sm text-foreground-secondary"
      >
        {title}
      </Text>
      {count !== undefined ? (
        <Text className="text-xs text-foreground-muted tabular-nums">{count}</Text>
      ) : null}
    </View>
  );
}

function PreviewMetaRow({
  icon,
  label,
  value,
  badge,
}: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly value: string;
  readonly badge?: ReactNode;
}) {
  return (
    <View className="flex-row items-start gap-2.5">
      <View className="pt-0.5">
        <SymbolView name={icon} size={15} tintColorClassName="accent-foreground-muted" />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-xs text-foreground-muted">{label}</Text>
        <View className="flex-row flex-wrap items-center gap-1.5">
          <Text className="min-w-0 shrink text-sm leading-snug font-t3-medium text-foreground">
            {value}
          </Text>
          {badge}
        </View>
      </View>
    </View>
  );
}

function WorkRulesCard({
  isRecurring,
  reportMode,
  proactiveOutreachSupported = false,
}: {
  readonly isRecurring: boolean;
  readonly reportMode?: PavraRoutineReportMode | undefined;
  readonly proactiveOutreachSupported?: boolean;
}) {
  const workCopy = pavraWorkCopy(useMessages());
  const theme = usePersonalChatTheme();
  return (
    <View
      className="gap-2 rounded-2xl border px-3.5 py-3"
      style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
    >
      <View className="flex-row items-start gap-2">
        <View className="pt-0.5">
          <SymbolView
            name="exclamationmark.shield"
            size={15}
            tintColorClassName="accent-warning-foreground"
          />
        </View>
        <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
          {isRecurring ? workCopy.recurringRisk : workCopy.risk}
        </Text>
      </View>
      <View className="flex-row items-start gap-2">
        <View className="pt-0.5">
          <SymbolView name="info.circle" size={15} tintColorClassName="accent-foreground-muted" />
        </View>
        <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
          {workCopy.scope}
        </Text>
      </View>
      {isRecurring ? (
        <View className="flex-row items-start gap-2">
          <View className="pt-0.5">
            <SymbolView
              name="calendar.badge.clock"
              size={15}
              tintColorClassName="accent-foreground-muted"
            />
          </View>
          <Text className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-secondary">
            {proactiveOutreachSupported
              ? `${routineReportModeHint(reportMode, workCopy)} ${workCopy.pauseAnyTime}`
              : workCopy.silent}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function proposalBlockMessage(
  reason: RoutineProposalBlockReason,
  copy: {
    readonly workCopy: ReturnType<typeof pavraWorkCopy>;
    readonly aCopy: ReturnType<typeof pavraActivityCopy>;
    readonly wCopy: ReturnType<typeof pavraWorkspaceCopy>;
    readonly trackCopy: ReturnType<typeof pavraTrackingCopy>;
    readonly extra: ReturnType<typeof useWorkExtraCopy>;
  },
): { readonly text: string; readonly icon: AppSymbolName; readonly tone: "warning" | "subtle" } {
  switch (reason) {
    case "archived":
      return { text: copy.workCopy.archived, icon: "archivebox", tone: "warning" };
    case "noPermission":
      return { text: copy.extra.noPermission, icon: "exclamationmark.shield", tone: "warning" };
    case "conflict":
      return { text: copy.workCopy.conflict, icon: "exclamationmark.triangle", tone: "warning" };
    case "expired":
      return {
        text: `${copy.wCopy.futureTime} ${copy.aCopy.stale}`,
        icon: "clock",
        tone: "warning",
      };
    case "machinesFailed":
      return { text: copy.trackCopy.loadError, icon: "exclamationmark.triangle", tone: "warning" };
    case "machinesLoading":
      return { text: copy.workCopy.select, icon: "clock", tone: "subtle" };
    case "machineUnavailable":
      return {
        text: copy.extra.machineUnavailable,
        icon: "wifi.slash",
        tone: "warning",
      };
    case "limitReached":
      return { text: copy.extra.limitReached, icon: "exclamationmark.triangle", tone: "warning" };
  }
}

export function RoutineListView({
  routines,
  proposals,
  goals = [],
  proactiveOutreachSupported = false,
  machines,
  overviewLoaded,
  routinesLoading,
  routinesFailed,
  archived,
  canCreateAny,
  canUpdateRoutine,
  canReadOverview,
  overviewFailed,
  nowMs,
  onRetryRoutines,
  onNewWork,
  onSelectProposal,
  onSelectRoutine,
}: {
  readonly routines: readonly PavraRoutine[];
  readonly proposals: readonly PavraRoutineProposal[];
  readonly goals?: readonly AssistantGoal[];
  readonly proactiveOutreachSupported?: boolean;
  readonly machines: readonly WorkMachine[];
  readonly overviewLoaded: boolean;
  readonly routinesLoading: boolean;
  readonly routinesFailed: boolean;
  readonly archived: boolean;
  readonly canCreateAny: boolean;
  readonly canUpdateRoutine: boolean;
  readonly canReadOverview: boolean;
  readonly overviewFailed: boolean;
  readonly nowMs: number;
  readonly onRetryRoutines: () => void;
  readonly onNewWork: () => void;
  readonly onSelectProposal: (proposalId: string) => void;
  readonly onSelectRoutine: (routineId: string) => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const aCopy = pavraActivityCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const extra = useWorkExtraCopy();
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();
  const sortedRoutines = sortRoutines(routines);

  return (
    <View className="gap-5">
      <View className="gap-3">
        <Text className="text-xs leading-relaxed text-foreground-muted">
          {`${workCopy.private} · ${workCopy.quiet}`}
        </Text>
        {archived ? (
          <WorkAlertBanner icon="archivebox" message={workCopy.archived} />
        ) : !canCreateAny ? (
          <WorkAlertBanner icon="exclamationmark.shield" message={extra.noPermission} />
        ) : null}
        <Button
          tone="contrast"
          icon="plus"
          label={workCopy.newWork}
          disabled={archived || !canCreateAny}
          onPress={onNewWork}
        />
      </View>

      {routinesFailed ? (
        <WorkAlertBanner
          tone="danger"
          icon="exclamationmark.triangle"
          message={workCopy.error}
          actionLabel={workCopy.retry}
          onAction={onRetryRoutines}
        />
      ) : null}

      {routinesLoading && routines.length === 0 && proposals.length === 0 ? (
        <View className="items-center py-6">
          <AppActivityIndicator />
        </View>
      ) : null}

      {proposals.length > 0 ? (
        <View className="gap-2">
          <SectionHeading title={workCopy.proposals} count={proposals.length} />
          {proposals.map((proposal) => {
            const evaluation = evaluateRoutineProposal(proposal, {
              archived,
              canUpdateRoutine,
              canReadOverview,
              overviewLoaded,
              overviewFailed,
              machines,
              routinesCount: routines.length,
              nowMs,
            });
            const scheduleInfo = formatRoutineSchedule(
              proposal.schedule,
              workCopy[proposal.schedule.repeat],
              locale,
            );
            const blocked =
              evaluation.blockReason !== null && evaluation.blockReason !== "machinesLoading";
            const machineName = evaluation.liveMachine?.name ?? proposal.machineName;
            const createdAt = format(proposal.createdAt);
            const scheduleSummary = `${scheduleInfo.repeatLabel} · ${scheduleInfo.formattedTime} · ${scheduleInfo.timeZone}`;
            const blockCopy =
              blocked && evaluation.blockReason
                ? proposalBlockMessage(evaluation.blockReason, {
                    workCopy,
                    aCopy,
                    wCopy,
                    trackCopy,
                    extra,
                  })
                : null;

            return (
              <Pressable
                key={proposal.id}
                accessibilityRole="button"
                accessibilityLabel={[
                  workCopy.waiting,
                  machineName,
                  scheduleSummary,
                  proposal.text,
                  createdAt,
                ]
                  .filter(Boolean)
                  .join(", ")}
                accessibilityHint={workCopy.reviewSchedule}
                onPress={() => onSelectProposal(proposal.id)}
                className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
              >
                <SymbolView
                  name={blocked ? "exclamationmark.triangle" : "calendar.badge.clock"}
                  size={19}
                  tintColorClassName={blocked ? "accent-warning-foreground" : "accent-primary-text"}
                />
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                    <Text
                      className={cn(
                        "min-w-0 shrink font-t3-medium text-xs",
                        blocked ? "text-warning-foreground" : "text-primary-text",
                      )}
                    >
                      {workCopy.waiting}
                    </Text>
                    <Text className="text-2xs text-foreground-muted tabular-nums">{createdAt}</Text>
                  </View>
                  <Text numberOfLines={2} className="font-t3-medium text-base text-foreground">
                    {proposal.text}
                  </Text>
                  <Text numberOfLines={2} className="text-xs text-foreground-secondary">
                    {`${machineName} · ${scheduleSummary}`}
                  </Text>
                  {blockCopy ? (
                    <Text numberOfLines={2} className="text-xs text-warning-foreground">
                      {blockCopy.text}
                    </Text>
                  ) : null}
                </View>
                <SymbolView
                  name="chevron.right"
                  size={13}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View className="gap-2">
        <SectionHeading title={workCopy.routines} count={sortedRoutines.length} />
        {sortedRoutines.length === 0 ? (
          <View
            className="gap-1.5 rounded-2xl border px-4 py-4"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <Text className="text-sm font-t3-medium text-foreground-secondary">
              {workCopy.empty}
            </Text>
            <Text className="text-xs leading-relaxed text-foreground-muted">{workCopy.silent}</Text>
          </View>
        ) : (
          sortedRoutines.map((routine) => {
            const scheduleInfo = formatRoutineSchedule(
              routine.schedule,
              workCopy[routine.schedule.repeat],
              locale,
              routine.nextAt,
            );
            const liveMachine = overviewLoaded
              ? (machines.find((item) => item.id === routine.machineId) ?? null)
              : null;
            const machineMissing = isRoutineMachineUnavailable(
              routine.machineId,
              overviewLoaded,
              machines,
            );
            const machineName = liveMachine?.name ?? routine.machineName;
            const latestRun = routine.runs[0] ?? null;
            const scheduleLine = routine.paused
              ? `${workCopy.paused} · ${scheduleInfo.repeatLabel} · ${routine.schedule.timeZone}`
              : `${workCopy.next} · ${scheduleInfo.formattedTime} · ${routine.schedule.timeZone}`;
            const hasWarning = machineMissing || latestRun?.outcome === "failed";

            return (
              <Pressable
                key={routine.id}
                accessibilityRole="button"
                accessibilityLabel={[
                  machineName,
                  routine.paused ? workCopy.paused : scheduleInfo.repeatLabel,
                  routine.text,
                  scheduleLine,
                  latestRun ? workCopy[latestRun.outcome] : null,
                ]
                  .filter(Boolean)
                  .join(", ")}
                onPress={() => onSelectRoutine(routine.id)}
                className="min-h-14 flex-row items-center gap-3 rounded-2xl border px-3.5 py-3 active:opacity-70"
                style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
              >
                <SymbolView
                  name={
                    routine.paused
                      ? "pause"
                      : hasWarning
                        ? "exclamationmark.triangle"
                        : "calendar.badge.clock"
                  }
                  size={19}
                  tintColorClassName={
                    routine.paused
                      ? "accent-foreground-muted"
                      : hasWarning
                        ? "accent-warning-foreground"
                        : "accent-foreground-secondary"
                  }
                />
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink font-t3-medium text-xs text-foreground-secondary"
                    >
                      {machineName}
                    </Text>
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text
                        className={cn(
                          "font-t3-bold text-2xs",
                          routine.paused ? "text-foreground-muted" : "text-foreground-secondary",
                        )}
                      >
                        {routine.paused ? workCopy.paused : scheduleInfo.repeatLabel}
                      </Text>
                    </View>
                    {proactiveOutreachSupported ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text className="font-t3-medium text-2xs text-foreground-secondary">
                          {routineReportModeLabel(routine.reportMode, workCopy)}
                        </Text>
                      </View>
                    ) : null}
                    {routineAutonomyLabel(routine.autonomy, workCopy) ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text className="font-t3-medium text-2xs text-foreground-secondary">
                          {routineAutonomyLabel(routine.autonomy, workCopy)}
                        </Text>
                      </View>
                    ) : null}
                    {routine.goalId && goals.find((goal) => goal.id === routine.goalId)?.title ? (
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text
                          numberOfLines={1}
                          className="max-w-36 font-t3-medium text-2xs text-foreground-secondary"
                        >
                          {goals.find((goal) => goal.id === routine.goalId)?.title}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={2}
                    className={cn(
                      "font-t3-medium text-base",
                      routine.paused ? "text-foreground-secondary" : "text-foreground",
                    )}
                  >
                    {routine.text}
                  </Text>
                  <Text numberOfLines={2} className="text-xs text-foreground-muted">
                    {scheduleLine}
                  </Text>
                  {machineMissing ? (
                    <Text numberOfLines={2} className="text-xs text-warning-foreground">
                      {extra.machineUnavailable}
                    </Text>
                  ) : null}
                  {latestRun ? (
                    <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                      <RoutineOutcomeBadge outcome={latestRun.outcome} />
                      <Text className="text-2xs text-foreground-muted tabular-nums">
                        {format(latestRun.at)}
                      </Text>
                      {routine.runs.length > 1 ? (
                        <Text className="text-2xs text-foreground-muted tabular-nums">
                          {`${workCopy.history} · ${routine.runs.length}`}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
                <SymbolView
                  name="chevron.right"
                  size={13}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            );
          })
        )}
      </View>
    </View>
  );
}

export function WorkComposeView({
  form,
  goals = [],
  museSupported = false,
  proactiveOutreachSupported = false,
  evaluation,
  machines,
  overviewLoading,
  overviewFailed,
  canReadOverview,
  nowMs,
  busy,
  showBack,
  onBack,
  onChangeForm,
  onRefreshMachines,
  onRetryRoutines,
  onReloadConflict,
  onCancel,
  onReview,
}: {
  readonly form: WorkFormState;
  readonly goals?: readonly AssistantGoal[];
  readonly museSupported?: boolean;
  readonly proactiveOutreachSupported?: boolean;
  readonly evaluation: WorkFormEvaluation;
  readonly machines: readonly WorkMachine[];
  readonly overviewLoading: boolean;
  readonly overviewFailed: boolean;
  readonly canReadOverview: boolean;
  readonly nowMs: number;
  readonly busy: boolean;
  readonly showBack: boolean;
  readonly onBack: () => void;
  readonly onChangeForm: (next: WorkFormState) => void;
  readonly onRefreshMachines: () => void;
  readonly onRetryRoutines: () => void;
  readonly onReloadConflict: () => void;
  readonly onCancel: () => void;
  readonly onReview: () => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const extra = useWorkExtraCopy();
  const stateLabels = useMachineStateLabels();
  const locale = useFormattingLocale();
  const theme = usePersonalChatTheme();
  const [picker, setPicker] = useState<"date" | "time" | null>(null);

  const isEditing = form.editingRoutineId !== null;
  const repeats: readonly WorkRepeatMode[] = isEditing
    ? ROUTINE_REPEAT_OPTIONS
    : WORK_REPEAT_OPTIONS;
  const trimmedLength = evaluation.trimmedText.length;
  const textTooLong = trimmedLength > PAVRA_ROUTINE_TEXT_MAX;
  const pickerDate = routinePickerDate(form.schedule);
  const scheduleInvalid =
    evaluation.isRecurring &&
    evaluation.schedule !== null &&
    !isValidFutureRoutineSchedule(evaluation.schedule, nowMs);
  const machineUnavailable =
    form.machineId !== null && !overviewLoading && !overviewFailed && !evaluation.selectedMachine;

  return (
    <View className="gap-4">
      {showBack ? (
        <Button
          size="compact"
          tone="text"
          icon="arrow.left"
          label={workCopy.back}
          disabled={busy}
          onPress={onBack}
        />
      ) : null}

      {evaluation.blockReason === "archived" ? (
        <WorkAlertBanner icon="archivebox" message={workCopy.archived} />
      ) : evaluation.blockReason === "noPermission" ? (
        <WorkAlertBanner icon="exclamationmark.shield" message={extra.noPermission} />
      ) : evaluation.blockReason === "routinesFailed" ? (
        <WorkAlertBanner
          tone="danger"
          icon="exclamationmark.triangle"
          message={workCopy.error}
          actionLabel={workCopy.retry}
          disabled={busy}
          onAction={onRetryRoutines}
        />
      ) : evaluation.blockReason === "routinesLoading" ? (
        <View className="items-center py-2">
          <AppActivityIndicator />
        </View>
      ) : evaluation.blockReason === "removed" ? (
        <WorkAlertBanner icon="exclamationmark.triangle" message={wCopy.unavailable} />
      ) : evaluation.blockReason === "conflict" ? (
        <WorkAlertBanner
          icon="exclamationmark.triangle"
          message={workCopy.conflict}
          actionLabel={workCopy.reload}
          disabled={busy}
          onAction={onReloadConflict}
        />
      ) : evaluation.blockReason === "limitReached" ? (
        <WorkAlertBanner icon="exclamationmark.triangle" message={extra.limitReached} />
      ) : null}

      <View className="gap-2">
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
            {workCopy.machine}
          </Text>
          {canReadOverview ? (
            <Button
              size="compact"
              tone="text"
              icon="arrow.clockwise"
              label={trackCopy.refresh}
              disabled={busy || overviewLoading}
              onPress={onRefreshMachines}
            />
          ) : null}
        </View>

        {!canReadOverview ? (
          <WorkAlertBanner icon="exclamationmark.shield" message={extra.noPermission} />
        ) : overviewFailed ? (
          <WorkAlertBanner
            tone="danger"
            icon="exclamationmark.triangle"
            message={trackCopy.loadError}
            actionLabel={workCopy.retry}
            disabled={busy}
            onAction={onRefreshMachines}
          />
        ) : overviewLoading && machines.length === 0 ? (
          <View
            className="min-h-12 flex-row items-center gap-2.5 rounded-2xl border px-3.5 py-2.5"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            <AppActivityIndicator />
            <Text className="min-w-0 flex-1 text-sm text-foreground-secondary">
              {workCopy.select}
            </Text>
          </View>
        ) : machines.length === 0 ? (
          <WorkAlertBanner icon="server.rack" message={extra.noMachines} />
        ) : (
          <Menu
            accessibilityLabel={
              evaluation.selectedMachine
                ? `${workCopy.machine}: ${evaluation.selectedMachine.name}`
                : `${workCopy.machine}: ${workCopy.select}`
            }
            title={workCopy.machine}
            actions={machines.map((machine) => ({
              id: machine.id,
              title: machine.name,
              subtitle: stateLabels[machine.state],
              state:
                evaluation.selectedMachine?.id === machine.id ? ("on" as const) : ("off" as const),
              image:
                machine.state === "local"
                  ? "desktopcomputer"
                  : machine.state === "unreachable"
                    ? "wifi.slash"
                    : "server.rack",
            }))}
            onPressAction={({ nativeEvent: { event } }) => {
              if (busy) return;
              const picked = machines.find((item) => item.id === event);
              if (picked) onChangeForm({ ...form, machineId: picked.id });
            }}
          >
            <View
              className="min-h-12 flex-row items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-2.5"
              style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
            >
              <SymbolView
                name={
                  evaluation.selectedMachine?.state === "local"
                    ? "desktopcomputer"
                    : evaluation.selectedMachine?.state === "unreachable"
                      ? "wifi.slash"
                      : "server.rack"
                }
                size={17}
                tintColorClassName={
                  evaluation.selectedMachine?.state === "unreachable"
                    ? "accent-warning-foreground"
                    : "accent-foreground-secondary"
                }
              />
              <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                <Text
                  numberOfLines={1}
                  className={cn(
                    "min-w-0 shrink text-base",
                    evaluation.selectedMachine
                      ? "font-t3-medium text-foreground"
                      : "text-foreground-muted",
                  )}
                >
                  {evaluation.selectedMachine ? evaluation.selectedMachine.name : workCopy.select}
                </Text>
                {evaluation.selectedMachine ? (
                  <WorkMachineStateBadge state={evaluation.selectedMachine.state} />
                ) : null}
              </View>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-foreground-muted"
              />
            </View>
          </Menu>
        )}

        {machineUnavailable ? (
          <Text
            accessibilityRole="alert"
            className="text-xs leading-relaxed text-warning-foreground"
          >
            {extra.machineUnavailable}
          </Text>
        ) : null}
      </View>

      <View className="gap-2">
        <View className="flex-row flex-wrap items-baseline justify-between gap-2">
          <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
            {workCopy.task}
          </Text>
          <Text
            className={cn(
              "text-xs tabular-nums",
              textTooLong ? "font-t3-medium text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {`${trimmedLength} / ${PAVRA_ROUTINE_TEXT_MAX}`}
          </Text>
        </View>
        <AppTextInput
          accessibilityLabel={workCopy.task}
          placeholder={workCopy.task}
          value={form.text}
          onChangeText={(text) => onChangeForm({ ...form, text })}
          multiline
          textAlignVertical="top"
          className="min-h-28"
          editable={!busy}
        />
        <Text className="text-xs leading-relaxed text-foreground-muted">{workCopy.scope}</Text>
      </View>

      <View className="gap-2">
        <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
          {workCopy.repeat}
        </Text>
        <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
          {repeats.map((mode) => {
            const selected = form.repeat === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: busy }}
                disabled={busy}
                onPress={() => {
                  Keyboard.dismiss();
                  onChangeForm({
                    ...form,
                    repeat: mode,
                    schedule:
                      mode === "daily" || mode === "weekly"
                        ? { ...form.schedule, repeat: mode }
                        : form.schedule,
                  });
                }}
                className={cn(
                  "min-h-11 items-center justify-center rounded-full px-3.5 active:opacity-70",
                  selected ? "bg-foreground" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "text-sm",
                    selected ? "font-t3-medium text-screen" : "text-foreground",
                  )}
                >
                  {workCopy[mode]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {evaluation.isRecurring ? (
        <View className="gap-2">
          <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
            {workCopy.starts}
          </Text>
          {(["date", "time"] as const).map((part) => {
            const formattedValue = new Intl.DateTimeFormat(
              locale,
              part === "date" ? { dateStyle: "medium" } : { hour: "numeric", minute: "2-digit" },
            ).format(pickerDate);
            return (
              <Pressable
                key={part}
                accessibilityRole="button"
                accessibilityLabel={`${wCopy[part]}: ${formattedValue}`}
                accessibilityState={{ disabled: busy }}
                disabled={busy}
                className="min-h-12 flex-row items-center justify-between gap-3 rounded-2xl bg-subtle px-4 active:opacity-70"
                onPress={() => {
                  Keyboard.dismiss();
                  setPicker(part);
                }}
              >
                <Text className="text-sm text-foreground">{wCopy[part]}</Text>
                <Text className="min-w-0 flex-1 text-right text-sm text-foreground-secondary tabular-nums">
                  {formattedValue}
                </Text>
              </Pressable>
            );
          })}
          {picker ? (
            <DateTimePicker
              value={pickerDate}
              mode={picker}
              display="default"
              onDismiss={() => setPicker(null)}
              onValueChange={(_, selection) => {
                setPicker(null);
                const updated = applyRoutinePickerSelection(form.schedule, picker, selection);
                if (updated) onChangeForm({ ...form, schedule: updated });
                else Dialog.alert(wCopy.futureTime);
              }}
            />
          ) : null}
          {scheduleInvalid ? (
            <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
              {wCopy.futureTime}
            </Text>
          ) : null}
          <Text className="text-xs text-foreground-secondary">
            {`${workCopy.tz}: ${form.schedule.timeZone}`}
          </Text>

          {proactiveOutreachSupported ? (
            <View className="gap-2 pt-2">
              <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
                {workCopy.reportModeLabel}
              </Text>
              <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                {PAVRA_ROUTINE_REPORT_MODES.map((mode) => {
                  const selected = form.reportMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, disabled: busy }}
                      disabled={busy}
                      onPress={() => {
                        Keyboard.dismiss();
                        onChangeForm({ ...form, reportMode: mode });
                      }}
                      className={cn(
                        "min-h-10 items-center justify-center rounded-full px-3 active:opacity-70",
                        selected ? "bg-foreground" : "bg-subtle",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-xs",
                          selected ? "font-t3-medium text-screen" : "text-foreground",
                        )}
                      >
                        {routineReportModeLabel(mode, workCopy)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {routineReportModeHint(form.reportMode, workCopy)}
              </Text>
            </View>
          ) : null}

          {museSupported && goals.length > 0 ? (
            <View className="gap-2 pt-2">
              <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
                {workCopy.linkedGoalLabel}
              </Text>
              <Menu
                accessibilityLabel={workCopy.linkedGoalLabel}
                title={workCopy.linkedGoalLabel}
                actions={[
                  {
                    id: "__none__",
                    title: workCopy.linkedGoalNone,
                    state: form.goalId === null ? ("on" as const) : ("off" as const),
                  },
                  ...goals
                    .filter((goal) => !goal.completed || goal.id === form.goalId)
                    .map((goal) => ({
                      id: goal.id,
                      title: goal.title,
                      state: form.goalId === goal.id ? ("on" as const) : ("off" as const),
                    })),
                ]}
                onPressAction={({ nativeEvent: { event } }) => {
                  if (busy) return;
                  onChangeForm({
                    ...form,
                    goalId: event === "__none__" ? null : event,
                  });
                }}
              >
                <View
                  className="min-h-12 flex-row items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-2.5"
                  style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
                >
                  <SymbolView
                    name="target"
                    size={16}
                    tintColorClassName="accent-foreground-secondary"
                  />
                  <Text
                    numberOfLines={1}
                    className={cn(
                      "min-w-0 flex-1 text-sm",
                      form.goalId ? "font-t3-medium text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {form.goalId
                      ? (goals.find((goal) => goal.id === form.goalId)?.title ??
                        workCopy.linkedGoalNone)
                      : workCopy.linkedGoalNone}
                  </Text>
                  <SymbolView
                    name="chevron.down"
                    size={14}
                    tintColorClassName="accent-foreground-muted"
                  />
                </View>
              </Menu>
            </View>
          ) : null}
        </View>
      ) : null}

      {!evaluation.valid &&
      (evaluation.blockReason === "machineMissing" ||
        evaluation.blockReason === "textEmpty" ||
        evaluation.blockReason === "textTooLong" ||
        evaluation.blockReason === "invalidSchedule") ? (
        <Text className="text-xs leading-relaxed text-foreground-muted">{workCopy.invalid}</Text>
      ) : null}

      <View className="flex-row flex-wrap justify-end gap-2 pt-1">
        <Button tone="secondary" label={workCopy.cancel} disabled={busy} onPress={onCancel} />
        <Button
          tone="contrast"
          label={evaluation.isRecurring ? workCopy.reviewSchedule : workCopy.review}
          disabled={busy || !evaluation.valid}
          onPress={() => {
            Keyboard.dismiss();
            onReview();
          }}
        />
      </View>
    </View>
  );
}

export function WorkConfirmView({
  form,
  goals = [],
  museSupported = false,
  proactiveOutreachSupported = false,
  evaluation,
  busy,
  submitError,
  onBack,
  onRetryRoutines,
  onReloadConflict,
  onConfirm,
}: {
  readonly form?: WorkFormState;
  readonly goals?: readonly AssistantGoal[];
  readonly museSupported?: boolean;
  readonly proactiveOutreachSupported?: boolean;
  readonly evaluation: WorkFormEvaluation;
  readonly busy: boolean;
  readonly submitError: string | null;
  readonly onBack: () => void;
  readonly onRetryRoutines: () => void;
  readonly onReloadConflict: () => void;
  readonly onConfirm: () => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const extra = useWorkExtraCopy();
  const locale = useFormattingLocale();
  const theme = usePersonalChatTheme();

  const localTime = evaluation.schedule ? scheduleInDeviceTime(evaluation.schedule, locale) : null;
  const scheduleInfo = evaluation.schedule
    ? formatRoutineSchedule(evaluation.schedule, workCopy[evaluation.schedule.repeat], locale)
    : null;

  return (
    <View className="gap-4">
      <Button
        size="compact"
        tone="text"
        icon="arrow.left"
        label={workCopy.back}
        disabled={busy}
        onPress={onBack}
      />

      <Text className="text-sm leading-relaxed text-foreground-secondary">
        {workCopy.reviewHint}
      </Text>

      {evaluation.blockReason === "archived" ? (
        <WorkAlertBanner icon="archivebox" message={workCopy.archived} />
      ) : evaluation.blockReason === "noPermission" ? (
        <WorkAlertBanner icon="exclamationmark.shield" message={extra.noPermission} />
      ) : evaluation.blockReason === "routinesFailed" ? (
        <WorkAlertBanner
          tone="danger"
          icon="exclamationmark.triangle"
          message={workCopy.error}
          actionLabel={workCopy.retry}
          disabled={busy}
          onAction={onRetryRoutines}
        />
      ) : evaluation.blockReason === "routinesLoading" ? (
        <View className="items-center py-2">
          <AppActivityIndicator />
        </View>
      ) : evaluation.blockReason === "removed" ? (
        <WorkAlertBanner icon="exclamationmark.triangle" message={wCopy.unavailable} />
      ) : evaluation.blockReason === "conflict" ? (
        <WorkAlertBanner
          icon="exclamationmark.triangle"
          message={workCopy.conflict}
          actionLabel={workCopy.reload}
          disabled={busy}
          onAction={onReloadConflict}
        />
      ) : evaluation.blockReason === "limitReached" ? (
        <WorkAlertBanner icon="exclamationmark.triangle" message={extra.limitReached} />
      ) : evaluation.blockReason === "machineInvalid" ? (
        <WorkAlertBanner icon="wifi.slash" message={extra.machineUnavailable} />
      ) : evaluation.blockReason === "invalidSchedule" ? (
        <WorkAlertBanner icon="clock" message={wCopy.futureTime} />
      ) : !evaluation.valid ? (
        <WorkAlertBanner icon="exclamationmark.triangle" message={workCopy.invalid} />
      ) : null}

      {submitError ? (
        <WorkAlertBanner tone="danger" icon="exclamationmark.triangle" message={submitError} />
      ) : null}

      <View
        className="gap-3.5 rounded-2xl border p-4"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      >
        <PreviewMetaRow
          icon={
            evaluation.selectedMachine?.state === "local"
              ? "desktopcomputer"
              : evaluation.selectedMachine?.state === "unreachable"
                ? "wifi.slash"
                : "server.rack"
          }
          label={workCopy.machine}
          value={evaluation.selectedMachine?.name ?? workCopy.select}
          badge={
            evaluation.selectedMachine ? (
              <WorkMachineStateBadge
                state={evaluation.selectedMachine.state}
                lastContactAt={evaluation.selectedMachine.lastContactAt}
              />
            ) : undefined
          }
        />

        <PreviewMetaRow
          icon="calendar.badge.clock"
          label={workCopy.repeat}
          value={evaluation.isRecurring && scheduleInfo ? scheduleInfo.repeatLabel : workCopy.once}
        />

        {scheduleInfo ? (
          <>
            <PreviewMetaRow
              icon="clock"
              label={workCopy.starts}
              value={scheduleInfo.formattedTime}
            />
            <PreviewMetaRow icon="globe" label={workCopy.tz} value={scheduleInfo.timeZone} />
            {localTime ? (
              <PreviewMetaRow icon="clock" label={workCopy.deviceTime} value={localTime} />
            ) : null}
            {proactiveOutreachSupported ? (
              <PreviewMetaRow
                icon="bell.badge"
                label={workCopy.reportModeLabel}
                value={routineReportModeLabel(form?.reportMode, workCopy)}
              />
            ) : null}
            {museSupported && form?.goalId && goals.find((goal) => goal.id === form.goalId) ? (
              <PreviewMetaRow
                icon="target"
                label={workCopy.linkedGoalLabel}
                value={goals.find((goal) => goal.id === form.goalId)?.title ?? ""}
              />
            ) : null}
          </>
        ) : null}

        <View className="gap-1.5 border-t border-border-subtle pt-3">
          <Text className="font-t3-medium text-xs text-foreground-muted">{workCopy.task}</Text>
          <View className="rounded-xl border border-border-subtle p-3">
            <Text selectable className="text-sm leading-relaxed text-foreground">
              {evaluation.trimmedText}
            </Text>
          </View>
        </View>
      </View>

      <WorkRulesCard
        isRecurring={evaluation.isRecurring}
        proactiveOutreachSupported={proactiveOutreachSupported}
        {...(evaluation.isRecurring && form ? { reportMode: form.reportMode } : {})}
      />

      <View className="flex-row flex-wrap justify-end gap-2 pt-1">
        <Button tone="secondary" label={workCopy.back} disabled={busy} onPress={onBack} />
        <Button
          tone="contrast"
          label={evaluation.isRecurring ? workCopy.confirm : workCopy.dispatch}
          loading={busy}
          disabled={busy || !evaluation.valid}
          onPress={onConfirm}
        />
      </View>
    </View>
  );
}

export function RoutineProposalReviewView({
  proposal,
  allProposals,
  goals = [],
  proactiveOutreachSupported = false,
  evaluation,
  busyDecision,
  submitError,
  onBackToList,
  onSelectProposal,
  onRetryMachines,
  onDecide,
}: {
  readonly proposal: PavraRoutineProposal;
  readonly allProposals: readonly PavraRoutineProposal[];
  readonly goals?: readonly AssistantGoal[];
  readonly proactiveOutreachSupported?: boolean;
  readonly evaluation: RoutineProposalEvaluation;
  readonly busyDecision: "accept" | "dismiss" | null;
  readonly submitError: string | null;
  readonly onBackToList: () => void;
  readonly onSelectProposal: (proposalId: string) => void;
  readonly onRetryMachines: () => void;
  readonly onDecide: (decision: "accept" | "dismiss") => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const aCopy = pavraActivityCopy(m);
  const wCopy = pavraWorkspaceCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const extra = useWorkExtraCopy();
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();
  const busy = busyDecision !== null;

  const scheduleInfo = formatRoutineSchedule(
    proposal.schedule,
    workCopy[proposal.schedule.repeat],
    locale,
  );
  const localTime = scheduleInDeviceTime(proposal.schedule, locale);
  const machineName = evaluation.liveMachine?.name ?? proposal.machineName;
  const blockDisplay = evaluation.blockReason
    ? proposalBlockMessage(evaluation.blockReason, { workCopy, aCopy, wCopy, trackCopy, extra })
    : null;

  return (
    <View className="gap-4">
      <Button
        size="compact"
        tone="text"
        icon="arrow.left"
        label={workCopy.work}
        disabled={busy}
        onPress={onBackToList}
      />

      {allProposals.length > 1 ? (
        <View accessibilityRole="tablist" className="flex-row flex-wrap gap-2">
          {allProposals.map((item, index) => {
            const selected = item.id === proposal.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                disabled={busy}
                onPress={() => onSelectProposal(item.id)}
                className="min-h-10 max-w-full flex-row items-center gap-1.5 rounded-full border px-3 py-1.5 active:opacity-70"
                style={{
                  backgroundColor: selected ? theme.userBubble : theme.controlFill,
                  borderColor: theme.controlBorder,
                }}
              >
                <Text
                  numberOfLines={1}
                  className={cn(
                    "shrink text-xs",
                    selected ? "font-t3-semibold text-foreground" : "text-foreground-secondary",
                  )}
                >
                  {`${index + 1}. ${item.machineName}`}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <Text className="text-sm leading-relaxed text-foreground-secondary">
        {workCopy.reviewHint}
      </Text>

      {blockDisplay ? (
        <WorkAlertBanner
          tone={blockDisplay.tone}
          icon={blockDisplay.icon}
          message={blockDisplay.text}
          actionLabel={evaluation.blockReason === "machinesFailed" ? workCopy.retry : undefined}
          onAction={evaluation.blockReason === "machinesFailed" ? onRetryMachines : undefined}
          disabled={busy}
        />
      ) : null}

      {submitError ? (
        <WorkAlertBanner tone="danger" icon="exclamationmark.triangle" message={submitError} />
      ) : null}

      <View
        className="gap-3.5 rounded-2xl border p-4"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      >
        <View className="flex-row flex-wrap items-baseline justify-between gap-2">
          <Text accessibilityRole="header" className="font-t3-medium text-xs text-primary-text">
            {workCopy.waiting}
          </Text>
          <Text className="text-xs text-foreground-muted tabular-nums">
            {format(proposal.createdAt)}
          </Text>
        </View>

        <PreviewMetaRow
          icon={
            evaluation.liveMachine?.state === "local"
              ? "desktopcomputer"
              : evaluation.liveMachine?.state === "unreachable" || !evaluation.liveMachine
                ? "wifi.slash"
                : "server.rack"
          }
          label={workCopy.machine}
          value={machineName}
          badge={
            evaluation.liveMachine ? (
              <WorkMachineStateBadge
                state={evaluation.liveMachine.state}
                lastContactAt={evaluation.liveMachine.lastContactAt}
              />
            ) : undefined
          }
        />

        <PreviewMetaRow
          icon="calendar.badge.clock"
          label={workCopy.repeat}
          value={scheduleInfo.repeatLabel}
        />
        <PreviewMetaRow icon="clock" label={workCopy.starts} value={scheduleInfo.formattedTime} />
        <PreviewMetaRow icon="globe" label={workCopy.tz} value={scheduleInfo.timeZone} />
        {localTime ? (
          <PreviewMetaRow icon="clock" label={workCopy.deviceTime} value={localTime} />
        ) : null}
        {proactiveOutreachSupported ? (
          <PreviewMetaRow
            icon="bell.badge"
            label={workCopy.reportModeLabel}
            value={routineReportModeLabel(proposal.reportMode, workCopy)}
          />
        ) : null}
        {proposal.goalId && goals.find((goal) => goal.id === proposal.goalId) ? (
          <PreviewMetaRow
            icon="target"
            label={workCopy.linkedGoalLabel}
            value={goals.find((goal) => goal.id === proposal.goalId)?.title ?? ""}
          />
        ) : null}
        {routineAutonomyLabel(proposal.autonomy, workCopy) ? (
          <PreviewMetaRow
            icon="exclamationmark.shield"
            label={workCopy.autonomyLabel}
            value={routineAutonomyLabel(proposal.autonomy, workCopy) ?? ""}
          />
        ) : null}

        <View className="gap-1.5 border-t border-border-subtle pt-3">
          <Text className="font-t3-medium text-xs text-foreground-muted">{workCopy.task}</Text>
          <View className="rounded-xl border border-border-subtle p-3">
            <Text selectable className="text-sm leading-relaxed text-foreground">
              {proposal.text}
            </Text>
          </View>
        </View>
      </View>

      <WorkRulesCard
        isRecurring
        proactiveOutreachSupported={proactiveOutreachSupported}
        reportMode={proposal.reportMode}
      />

      <View className="flex-row flex-wrap justify-end gap-2 pt-1">
        <Button
          tone="secondary"
          label={workCopy.dismiss}
          disabled={busy || !evaluation.canDismiss}
          loading={busyDecision === "dismiss"}
          onPress={() => onDecide("dismiss")}
        />
        {evaluation.canAccept && (
          <Button
            tone="contrast"
            label={workCopy.confirm}
            disabled={busy}
            loading={busyDecision === "accept"}
            onPress={() => onDecide("accept")}
          />
        )}
      </View>
    </View>
  );
}

export function RoutineDetailView({
  routine,
  goals = [],
  proactiveOutreachSupported = false,
  machines,
  overviewLoaded,
  archived,
  canUpdateRoutine,
  canReadOverview,
  tasksSupported,
  busyAction,
  stopConfirmBase,
  actionError,
  onBackToList,
  onEdit,
  onPause,
  onResume,
  onRunNow,
  onRequestStop,
  onCancelStop,
  onReloadStopConflict,
  onConfirmStop,
  onOpenTask,
}: {
  readonly routine: PavraRoutine;
  readonly goals?: readonly AssistantGoal[];
  readonly proactiveOutreachSupported?: boolean;
  readonly machines: readonly WorkMachine[];
  readonly overviewLoaded: boolean;
  readonly archived: boolean;
  readonly canUpdateRoutine: boolean;
  readonly canReadOverview: boolean;
  readonly tasksSupported: boolean;
  readonly busyAction: "pause" | "resume" | "remove" | "runNow" | null;
  readonly stopConfirmBase: string | null;
  readonly actionError: string | null;
  readonly onBackToList: () => void;
  readonly onEdit: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onRunNow?: () => void;
  readonly onRequestStop: () => void;
  readonly onCancelStop: () => void;
  readonly onReloadStopConflict: () => void;
  readonly onConfirmStop: () => void;
  readonly onOpenTask: (taskId: string) => void;
}) {
  const m = useMessages();
  const workCopy = pavraWorkCopy(m);
  const pCopy = pavraProactiveCopy(m);
  const trackCopy = pavraTrackingCopy(m);
  const extra = useWorkExtraCopy();
  const locale = useFormattingLocale();
  const format = useMessageTimeFormatter();
  const theme = usePersonalChatTheme();

  const busy = busyAction !== null;
  const liveMachine = overviewLoaded
    ? (machines.find((item) => item.id === routine.machineId) ?? null)
    : null;
  const machineUnavailable = isRoutineMachineUnavailable(
    routine.machineId,
    overviewLoaded,
    machines,
  );
  const machineName = liveMachine?.name ?? routine.machineName;
  const nextSchedule = formatRoutineSchedule(
    routine.schedule,
    workCopy[routine.schedule.repeat],
    locale,
    routine.nextAt,
  );
  const canEdit = canEditRoutine({ archived, canUpdateRoutine, canReadOverview });
  const canResume = canResumeRoutine(routine, {
    archived,
    canUpdateRoutine,
    overviewLoaded,
    machines,
  });
  const stopConflict = stopConfirmBase !== null && hasRoutineConflict(stopConfirmBase, routine);
  const keyedRuns = keyedRoutineRuns(routine.runs);

  return (
    <View className="gap-4">
      <Button
        size="compact"
        tone="text"
        icon="arrow.left"
        label={workCopy.work}
        disabled={busy}
        onPress={onBackToList}
      />

      {archived ? (
        <WorkAlertBanner icon="archivebox" message={workCopy.archived} />
      ) : !canUpdateRoutine ? (
        <WorkAlertBanner icon="exclamationmark.shield" message={extra.noPermission} />
      ) : null}

      {machineUnavailable ? (
        <WorkAlertBanner icon="wifi.slash" message={extra.machineUnavailable} />
      ) : null}

      {actionError ? (
        <WorkAlertBanner tone="danger" icon="exclamationmark.triangle" message={actionError} />
      ) : null}

      <View
        className="gap-3.5 rounded-2xl border p-4"
        style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
      >
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
            <SymbolView
              name={
                liveMachine?.state === "local"
                  ? "desktopcomputer"
                  : machineUnavailable || liveMachine?.state === "unreachable"
                    ? "wifi.slash"
                    : "server.rack"
              }
              size={16}
              tintColorClassName={
                machineUnavailable || liveMachine?.state === "unreachable"
                  ? "accent-warning-foreground"
                  : "accent-foreground-secondary"
              }
            />
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-t3-semibold text-base text-foreground"
            >
              {machineName}
            </Text>
            {liveMachine ? <WorkMachineStateBadge state={liveMachine.state} /> : null}
          </View>
          <View className="rounded-full bg-subtle px-2.5 py-1">
            <Text
              className={cn(
                "font-t3-bold text-2xs",
                routine.paused ? "text-foreground-muted" : "text-foreground-secondary",
              )}
            >
              {routine.paused ? workCopy.paused : nextSchedule.repeatLabel}
            </Text>
          </View>
        </View>

        <View className="gap-1.5">
          <Text className="font-t3-medium text-xs text-foreground-muted">{workCopy.task}</Text>
          <View className="rounded-xl border border-border-subtle p-3">
            <Text selectable className="text-sm leading-relaxed text-foreground">
              {routine.text}
            </Text>
          </View>
        </View>

        <View className="gap-2 border-t border-border-subtle pt-3">
          <PreviewMetaRow
            icon={routine.paused ? "pause" : "clock"}
            label={workCopy.next}
            value={routine.paused ? workCopy.paused : nextSchedule.formattedTime}
          />
          <PreviewMetaRow
            icon="calendar.badge.clock"
            label={workCopy.repeat}
            value={`${nextSchedule.repeatLabel} · ${routine.schedule.timeZone}`}
          />
          {proactiveOutreachSupported ? (
            <PreviewMetaRow
              icon="bell.badge"
              label={workCopy.reportModeLabel}
              value={routineReportModeLabel(routine.reportMode, workCopy)}
            />
          ) : null}
          {routine.goalId && goals.find((goal) => goal.id === routine.goalId) ? (
            <PreviewMetaRow
              icon="target"
              label={workCopy.linkedGoalLabel}
              value={goals.find((goal) => goal.id === routine.goalId)?.title ?? ""}
            />
          ) : null}
          {routineAutonomyLabel(routine.autonomy, workCopy) ? (
            <PreviewMetaRow
              icon="exclamationmark.shield"
              label={workCopy.autonomyLabel}
              value={routineAutonomyLabel(routine.autonomy, workCopy) ?? ""}
            />
          ) : null}
          {routine.paused ? (
            <Text className="text-xs leading-relaxed text-foreground-secondary">
              {trackCopy.pauseHint}
            </Text>
          ) : null}
        </View>

        {stopConfirmBase !== null ? (
          <View className="gap-3 border-t border-border-subtle pt-3">
            <Text className="text-sm leading-relaxed text-foreground">{workCopy.stopHint}</Text>
            {stopConflict ? (
              <WorkAlertBanner
                icon="exclamationmark.triangle"
                message={workCopy.conflict}
                actionLabel={workCopy.reload}
                disabled={busy}
                onAction={onReloadStopConflict}
              />
            ) : null}
            <View className="flex-row flex-wrap justify-end gap-2">
              <Button
                size="compact"
                tone="secondary"
                label={workCopy.cancel}
                disabled={busy}
                onPress={onCancelStop}
              />
              <Button
                size="compact"
                tone="danger"
                label={workCopy.stop}
                loading={busyAction === "remove"}
                disabled={busy || !canUpdateRoutine || stopConflict}
                onPress={onConfirmStop}
              />
            </View>
          </View>
        ) : (
          <View className="flex-row flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
            {onRunNow && !routine.paused && !archived ? (
              <Button
                size="compact"
                tone="contrast"
                icon="play.fill"
                label={pCopy.routineRunNow}
                loading={busyAction === "runNow"}
                disabled={busy || !canUpdateRoutine || machineUnavailable}
                onPress={onRunNow}
              />
            ) : null}
            <Button
              size="compact"
              tone="secondary"
              icon="pencil"
              label={workCopy.edit}
              disabled={busy || !canEdit}
              onPress={onEdit}
            />
            {routine.paused ? (
              <Button
                size="compact"
                tone="contrast"
                icon="play"
                label={workCopy.resume}
                loading={busyAction === "resume"}
                disabled={busy || !canResume}
                onPress={onResume}
              />
            ) : (
              <Button
                size="compact"
                tone="secondary"
                icon="pause"
                label={workCopy.pause}
                loading={busyAction === "pause"}
                disabled={busy || !canUpdateRoutine}
                onPress={onPause}
              />
            )}
            <Button
              size="compact"
              tone="danger"
              icon="stop.fill"
              label={workCopy.stop}
              disabled={busy || !canUpdateRoutine}
              onPress={onRequestStop}
            />
          </View>
        )}
      </View>

      <WorkRulesCard
        isRecurring
        proactiveOutreachSupported={proactiveOutreachSupported}
        reportMode={routine.reportMode}
      />

      <View className="gap-2">
        <SectionHeading title={workCopy.history} count={routine.runs.length} />
        {keyedRuns.length === 0 ? (
          <Text className="text-sm text-foreground-muted">{workCopy.noRuns}</Text>
        ) : (
          <View
            className="overflow-hidden rounded-2xl border"
            style={{ backgroundColor: theme.controlFill, borderColor: theme.controlBorder }}
          >
            {keyedRuns.map(({ key, run }, index) => {
              const formattedTime = format(run.at);
              const canOpenTask = run.taskId !== null && tasksSupported;
              const isLast = index === keyedRuns.length - 1;
              const content = (
                <View
                  className={cn(
                    "min-h-12 flex-row items-center justify-between gap-2.5 px-3.5 py-2.5",
                    !isLast && "border-b border-border-subtle",
                  )}
                >
                  <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
                    <RoutineOutcomeBadge outcome={run.outcome} />
                    <Text className="text-xs text-foreground-secondary tabular-nums">
                      {formattedTime}
                    </Text>
                  </View>
                  {canOpenTask ? (
                    <View className="shrink-0 flex-row items-center gap-1">
                      <Text className="font-t3-medium text-xs text-primary-text">
                        {workCopy.open}
                      </Text>
                      <SymbolView
                        name="chevron.right"
                        size={11}
                        tintColorClassName="accent-primary-text"
                      />
                    </View>
                  ) : null}
                </View>
              );

              if (!canOpenTask || !run.taskId) {
                return <View key={key}>{content}</View>;
              }
              const taskId = run.taskId;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityLabel={`${workCopy[run.outcome]}, ${formattedTime}, ${workCopy.open}`}
                  onPress={() => onOpenTask(taskId)}
                  className="active:opacity-70"
                >
                  {content}
                </Pressable>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );
}
