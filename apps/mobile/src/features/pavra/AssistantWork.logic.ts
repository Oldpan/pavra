import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import { watchTimeFields, watchTimeInstant } from "@t3tools/client-runtime/pavra/tracking";
import {
  defaultGoalSchedule,
  localGoalTime,
  parseLocalGoalTime,
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import type { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkOverview } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ROUTINE_LIMITS,
  PAVRA_ROUTINE_TEXT_MAX,
  type PavraRoutine,
  type PavraRoutineChange,
  type PavraRoutineProposal,
  type PavraRoutineReportMode,
  type PavraRoutineRun,
  type PavraRoutineSchedule,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type { PavraDispatchTask } from "@t3tools/contracts/pavraWork";

export type WorkRepeatMode = "once" | "daily" | "weekly";
export type WorkMachine = PavraWorkOverview["machines"][number];

export const WORK_REPEAT_OPTIONS = [
  "once",
  "daily",
  "weekly",
] as const satisfies readonly WorkRepeatMode[];

export const ROUTINE_REPEAT_OPTIONS = [
  "daily",
  "weekly",
] as const satisfies readonly PavraRoutineSchedule["repeat"][];

const ISO_UTC_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function matchingRoutinesSnapshot(
  snapshot: PavraRoutinesSnapshot | null | undefined,
  threadId: ThreadId,
): PavraRoutinesSnapshot | null {
  return snapshot && snapshot.threadId === threadId ? snapshot : null;
}

export function latestRoutinesSnapshot(
  streamed: PavraRoutinesSnapshot | null | undefined,
  returned: PavraRoutinesSnapshot | null | undefined,
  threadId: ThreadId,
): PavraRoutinesSnapshot | null {
  const live = matchingRoutinesSnapshot(streamed, threadId);
  const local = matchingRoutinesSnapshot(returned, threadId);
  if (!live) return local;
  if (!local) return live;
  return local.revision > live.revision ? local : live;
}

export function sortRoutines(items: readonly PavraRoutine[]): readonly PavraRoutine[] {
  return [...items].sort(
    (left, right) =>
      Number(left.paused) - Number(right.paused) ||
      Date.parse(left.nextAt) - Date.parse(right.nextAt) ||
      left.id.localeCompare(right.id),
  );
}

export function routineSignature(routine: PavraRoutine | null): string {
  if (!routine) return "none";
  return JSON.stringify([
    routine.id,
    routine.machineId,
    routine.machineName,
    routine.text,
    routine.schedule.startAt,
    routine.schedule.timeZone,
    routine.schedule.repeat,
    routine.nextAt,
    routine.paused,
    routine.goalId ?? null,
    routine.reportMode ?? "notify_changes",
  ]);
}

export function proposalSignature(proposal: PavraRoutineProposal | null): string {
  if (!proposal) return "none";
  return JSON.stringify([
    proposal.id,
    proposal.machineId,
    proposal.machineName,
    proposal.text,
    proposal.schedule.startAt,
    proposal.schedule.timeZone,
    proposal.schedule.repeat,
    proposal.createdAt,
    proposal.goalId ?? null,
    proposal.reportMode ?? "notify_changes",
  ]);
}

export function hasRoutineConflict(
  baseSignature: string,
  liveRoutine: PavraRoutine | null,
): boolean {
  return routineSignature(liveRoutine) !== baseSignature;
}

export function hasProposalConflict(
  baseSignature: string,
  liveProposal: PavraRoutineProposal | null,
): boolean {
  return proposalSignature(liveProposal) !== baseSignature;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false;
  try {
    return Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

export function normalizeIsoUtcMs(iso: string): IsoDateTime | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const normalized = new Date(ms).toISOString();
  return ISO_UTC_MS_Z.test(normalized) ? (normalized as IsoDateTime) : null;
}

export function isValidFutureRoutineSchedule(
  schedule: PavraRoutineSchedule,
  nowMs: number,
): boolean {
  if (schedule.repeat !== "daily" && schedule.repeat !== "weekly") return false;
  if (!ISO_UTC_MS_Z.test(schedule.startAt)) return false;
  const startMs = Date.parse(schedule.startAt);
  if (!Number.isFinite(startMs) || startMs <= nowMs) return false;
  return isValidTimeZone(schedule.timeZone);
}

export function createDefaultRoutineSchedule(
  nowMs: number,
  previous?: Pick<PavraRoutine, "schedule" | "nextAt"> | null,
  repeatOverride?: PavraRoutineSchedule["repeat"],
): PavraRoutineSchedule {
  const fallback = defaultGoalSchedule(nowMs);
  const timeZone =
    previous && isValidTimeZone(previous.schedule.timeZone)
      ? previous.schedule.timeZone
      : isValidTimeZone(fallback.timeZone)
        ? fallback.timeZone
        : "UTC";
  const repeat: PavraRoutineSchedule["repeat"] =
    repeatOverride ?? (previous?.schedule.repeat === "weekly" ? "weekly" : "daily");
  const prevNextMs = previous ? Date.parse(previous.nextAt) : Number.NaN;
  const rawStartAt =
    previous && Number.isFinite(prevNextMs) && prevNextMs > nowMs
      ? previous.nextAt
      : fallback.startAt;
  const startAt =
    normalizeIsoUtcMs(rawStartAt) ?? (new Date(nowMs + 3_600_000).toISOString() as IsoDateTime);
  return { repeat, startAt, timeZone };
}

// Android's native picker operates in device local time, so represent the schedule's
// configured timeZone wall clock as local date fields before handing it to the picker.
export function routinePickerDate(schedule: PavraRoutineSchedule): Date {
  const fields = watchTimeFields(schedule) || localGoalTime(schedule.startAt);
  if (fields) {
    const parsed = new Date(fields);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  const fallback = new Date(schedule.startAt);
  return Number.isFinite(fallback.getTime()) ? fallback : new Date();
}

export function applyRoutinePickerSelection(
  schedule: PavraRoutineSchedule,
  part: "date" | "time",
  selection: Date,
): PavraRoutineSchedule | null {
  const zonedFields = watchTimeFields(schedule);
  const current = zonedFields || localGoalTime(schedule.startAt);
  const selected = localGoalTime(selection.toISOString());
  if (!current || !selected) return null;
  const fields =
    part === "date"
      ? selected.slice(0, 10) + current.slice(10)
      : current.slice(0, 10) + selected.slice(10);
  const rawStartAt = zonedFields
    ? watchTimeInstant(fields, schedule.timeZone)
    : parseLocalGoalTime(fields);
  if (!rawStartAt) return null;
  const startAt = normalizeIsoUtcMs(rawStartAt);
  return startAt ? { ...schedule, startAt } : null;
}

export function formatRoutineSchedule(
  schedule: PavraRoutineSchedule,
  repeatLabel: string,
  locale: string | undefined,
  atOverride?: IsoDateTime,
) {
  return formatProposalSchedule(
    atOverride ? { ...schedule, startAt: atOverride } : schedule,
    repeatLabel,
    locale,
  );
}

export interface WorkFormState {
  readonly editingRoutineId: string | null;
  readonly draftRoutineId: string;
  readonly baseSignature: string | null;
  readonly machineId: string | null;
  readonly text: string;
  readonly repeat: WorkRepeatMode;
  readonly schedule: PavraRoutineSchedule;
  readonly goalId: string | null;
  readonly reportMode: PavraRoutineReportMode;
}

export function createFormFromDraft(
  draft: WorkDraft | null,
  nowMs: number,
  newRoutineId: string,
): WorkFormState {
  const repeat: WorkRepeatMode = draft?.repeat ?? "once";
  const machineId = draft?.machineId?.trim() ? draft.machineId.trim() : null;
  return {
    editingRoutineId: null,
    draftRoutineId: newRoutineId,
    baseSignature: null,
    machineId,
    text: draft?.text ?? "",
    repeat,
    schedule: createDefaultRoutineSchedule(nowMs, null, draft?.repeat ?? "daily"),
    goalId: draft?.goalId ?? null,
    reportMode: draft?.reportMode ?? "notify_changes",
  };
}

export function createFormFromRoutine(routine: PavraRoutine, nowMs: number): WorkFormState {
  return {
    editingRoutineId: routine.id,
    draftRoutineId: routine.id,
    baseSignature: routineSignature(routine),
    machineId: routine.machineId,
    text: routine.text,
    repeat: routine.schedule.repeat,
    schedule: createDefaultRoutineSchedule(nowMs, routine),
    goalId: routine.goalId ?? null,
    reportMode: routine.reportMode ?? "notify_changes",
  };
}

export type WorkSheetView =
  | { readonly kind: "list" }
  | { readonly kind: "proposal"; readonly proposalId: string; readonly openedDirectly: boolean }
  | { readonly kind: "detail"; readonly routineId: string; readonly openedDirectly: boolean }
  | {
      readonly kind: "compose";
      readonly form: WorkFormState;
      readonly openedDirectly: boolean;
      readonly returnToRoutineId: string | null;
    }
  | {
      readonly kind: "confirm";
      readonly form: WorkFormState;
      readonly openedDirectly: boolean;
      readonly returnToRoutineId: string | null;
    };

export function workDraftKey(draft: WorkDraft | null): string {
  if (!draft) return "list";
  return JSON.stringify([
    draft.text,
    draft.machineId ?? null,
    draft.repeat ?? null,
    draft.proposalId ?? null,
    draft.routineId ?? null,
    draft.goalId ?? null,
    draft.reportMode ?? null,
  ]);
}

export function initialWorkView(
  draft: WorkDraft | null,
  nowMs: number,
  newRoutineId: string,
): WorkSheetView {
  if (!draft) return { kind: "list" };
  if (draft.proposalId) {
    return { kind: "proposal", proposalId: draft.proposalId, openedDirectly: true };
  }
  if (draft.routineId) {
    return { kind: "detail", routineId: draft.routineId, openedDirectly: true };
  }
  return {
    kind: "compose",
    form: createFormFromDraft(draft, nowMs, newRoutineId),
    openedDirectly: true,
    returnToRoutineId: null,
  };
}

export type WorkFormBlockReason =
  | "archived"
  | "noPermission"
  | "routinesFailed"
  | "routinesLoading"
  | "removed"
  | "conflict"
  | "limitReached"
  | "machinesFailed"
  | "machinesLoading"
  | "noMachines"
  | "machineMissing"
  | "machineInvalid"
  | "textEmpty"
  | "textTooLong"
  | "invalidSchedule";

export interface WorkFormEvaluationContext {
  readonly archived: boolean;
  readonly canDispatchTask: boolean;
  readonly canUpdateRoutine: boolean;
  readonly canReadOverview: boolean;
  readonly overviewLoaded: boolean;
  readonly overviewFailed: boolean;
  readonly routinesLoaded: boolean;
  readonly routinesFailed: boolean;
  readonly machines: readonly WorkMachine[];
  readonly routines: readonly PavraRoutine[];
  readonly nowMs: number;
}

export interface WorkFormEvaluation {
  readonly valid: boolean;
  readonly blockReason: WorkFormBlockReason | null;
  readonly isRecurring: boolean;
  readonly selectedMachine: WorkMachine | null;
  readonly trimmedText: string;
  readonly schedule: PavraRoutineSchedule | null;
  readonly liveRoutine: PavraRoutine | null;
}

export function evaluateWorkForm(
  form: WorkFormState,
  context: WorkFormEvaluationContext,
): WorkFormEvaluation {
  const isRecurring = form.repeat === "daily" || form.repeat === "weekly";
  const trimmedText = form.text.trim();
  const schedule: PavraRoutineSchedule | null = isRecurring
    ? { ...form.schedule, repeat: form.repeat }
    : null;
  const liveRoutine =
    form.editingRoutineId !== null
      ? (context.routines.find((item) => item.id === form.editingRoutineId) ?? null)
      : null;
  // Both the bound local coordinator host ("local") and remote members can execute routines.
  const selectedMachine =
    context.overviewLoaded && form.machineId !== null
      ? (context.machines.find((machine) => machine.id === form.machineId) ?? null)
      : null;

  let blockReason: WorkFormBlockReason | null = null;
  if (context.archived) {
    blockReason = "archived";
  } else if (
    !context.canReadOverview ||
    (isRecurring ? !context.canUpdateRoutine : !context.canDispatchTask)
  ) {
    blockReason = "noPermission";
  } else if (isRecurring && context.routinesFailed) {
    blockReason = "routinesFailed";
  } else if (isRecurring && !context.routinesLoaded) {
    blockReason = "routinesLoading";
  } else if (form.editingRoutineId !== null && liveRoutine === null) {
    blockReason = "removed";
  } else if (
    form.editingRoutineId !== null &&
    form.baseSignature !== null &&
    hasRoutineConflict(form.baseSignature, liveRoutine)
  ) {
    blockReason = "conflict";
  } else if (
    isRecurring &&
    form.editingRoutineId === null &&
    context.routines.length >= PAVRA_ROUTINE_LIMITS.items
  ) {
    blockReason = "limitReached";
  } else if (context.overviewFailed) {
    blockReason = "machinesFailed";
  } else if (!context.overviewLoaded) {
    blockReason = "machinesLoading";
  } else if (context.machines.length === 0) {
    blockReason = "noMachines";
  } else if (form.machineId === null) {
    blockReason = "machineMissing";
  } else if (selectedMachine === null) {
    blockReason = "machineInvalid";
  } else if (trimmedText.length === 0) {
    blockReason = "textEmpty";
  } else if (trimmedText.length > PAVRA_ROUTINE_TEXT_MAX) {
    blockReason = "textTooLong";
  } else if (schedule !== null && !isValidFutureRoutineSchedule(schedule, context.nowMs)) {
    blockReason = "invalidSchedule";
  }

  return {
    valid: blockReason === null,
    blockReason,
    isRecurring,
    selectedMachine,
    trimmedText,
    schedule,
    liveRoutine,
  };
}

export type RoutineProposalBlockReason =
  | "noPermission"
  | "archived"
  | "conflict"
  | "expired"
  | "machinesFailed"
  | "machinesLoading"
  | "machineUnavailable"
  | "limitReached";

export interface RoutineProposalEvaluationContext {
  readonly archived: boolean;
  readonly canUpdateRoutine: boolean;
  readonly canReadOverview: boolean;
  readonly overviewLoaded: boolean;
  readonly overviewFailed: boolean;
  readonly machines: readonly WorkMachine[];
  readonly routinesCount: number;
  readonly nowMs: number;
  readonly baseSignature?: string | null;
}

export interface RoutineProposalEvaluation {
  readonly canAccept: boolean;
  readonly canDismiss: boolean;
  readonly blockReason: RoutineProposalBlockReason | null;
  readonly liveMachine: WorkMachine | null;
}

export function evaluateRoutineProposal(
  proposal: PavraRoutineProposal,
  context: RoutineProposalEvaluationContext,
): RoutineProposalEvaluation {
  const liveMachine = context.overviewLoaded
    ? (context.machines.find((machine) => machine.id === proposal.machineId) ?? null)
    : null;

  let blockReason: RoutineProposalBlockReason | null = null;
  if (!context.canUpdateRoutine || !context.canReadOverview) {
    blockReason = "noPermission";
  } else if (context.archived) {
    blockReason = "archived";
  } else if (
    context.baseSignature !== undefined &&
    context.baseSignature !== null &&
    hasProposalConflict(context.baseSignature, proposal)
  ) {
    blockReason = "conflict";
  } else if (!isValidFutureRoutineSchedule(proposal.schedule, context.nowMs)) {
    blockReason = "expired";
  } else if (context.overviewFailed) {
    blockReason = "machinesFailed";
  } else if (!context.overviewLoaded) {
    blockReason = "machinesLoading";
  } else if (liveMachine === null) {
    blockReason = "machineUnavailable";
  } else if (context.routinesCount >= PAVRA_ROUTINE_LIMITS.items) {
    blockReason = "limitReached";
  }

  return {
    canAccept: blockReason === null,
    canDismiss: context.canUpdateRoutine,
    blockReason,
    liveMachine,
  };
}

export function canResumeRoutine(
  routine: PavraRoutine,
  context: {
    readonly archived: boolean;
    readonly canUpdateRoutine: boolean;
    readonly overviewLoaded: boolean;
    readonly machines: readonly WorkMachine[];
  },
): boolean {
  return (
    routine.paused &&
    !context.archived &&
    context.canUpdateRoutine &&
    context.overviewLoaded &&
    context.machines.some((machine) => machine.id === routine.machineId)
  );
}

export function canEditRoutine(context: {
  readonly archived: boolean;
  readonly canUpdateRoutine: boolean;
  readonly canReadOverview: boolean;
}): boolean {
  return !context.archived && context.canUpdateRoutine && context.canReadOverview;
}

export function isRoutineMachineUnavailable(
  machineId: string,
  overviewLoaded: boolean,
  machines: readonly WorkMachine[],
): boolean {
  return overviewLoaded && !machines.some((machine) => machine.id === machineId);
}

export interface PendingDispatchKey {
  readonly signature: string;
  readonly requestId: string;
}

export function dispatchSignature(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  machineId: string,
  trimmedText: string,
): string {
  return JSON.stringify([environmentId, threadId, machineId, trimmedText]);
}

export function resolveDispatchRequestId(
  current: PendingDispatchKey | null,
  signature: string,
  createId: () => string,
): PendingDispatchKey {
  if (current !== null && current.signature === signature) return current;
  return { signature, requestId: createId() };
}

export function buildSaveRoutineChange(
  form: WorkFormState,
  evaluation: WorkFormEvaluation,
  options?: {
    readonly museSupported?: boolean;
    readonly proactiveOutreachSupported?: boolean;
  },
): Extract<PavraRoutineChange, { readonly action: "save" }> | null {
  if (
    !evaluation.valid ||
    !evaluation.isRecurring ||
    !evaluation.selectedMachine ||
    !evaluation.schedule
  ) {
    return null;
  }
  const startAt = normalizeIsoUtcMs(evaluation.schedule.startAt);
  if (!startAt) return null;
  const museSupported = options?.museSupported ?? true;
  const proactiveOutreachSupported = options?.proactiveOutreachSupported ?? true;
  const includeGoalId =
    museSupported && (form.goalId !== null || evaluation.liveRoutine?.goalId !== undefined);
  const includeReportMode =
    proactiveOutreachSupported &&
    (form.reportMode !== "notify_changes" || evaluation.liveRoutine?.reportMode !== undefined);
  return {
    action: "save",
    id: form.editingRoutineId ?? form.draftRoutineId,
    machineId: evaluation.selectedMachine.id,
    text: evaluation.trimmedText,
    schedule: {
      repeat: evaluation.schedule.repeat,
      startAt,
      timeZone: evaluation.schedule.timeZone,
    },
    ...(includeGoalId ? { goalId: form.goalId } : {}),
    ...(includeReportMode ? { reportMode: form.reportMode } : {}),
    confirmed: true,
  };
}

export function buildDispatchTaskInput(
  threadId: ThreadId,
  requestId: string,
  evaluation: WorkFormEvaluation,
): PavraDispatchTask | null {
  if (!evaluation.valid || evaluation.isRecurring || !evaluation.selectedMachine) {
    return null;
  }
  return {
    threadId,
    requestId,
    machineId: evaluation.selectedMachine.id,
    text: evaluation.trimmedText,
    confirmed: true,
  };
}

export function keyedRoutineRuns(
  runs: readonly PavraRoutineRun[],
): readonly { readonly key: string; readonly run: PavraRoutineRun }[] {
  const seen = new Map<string, number>();
  return runs.map((run) => {
    const base = `${run.at}:${run.outcome}:${run.taskId ?? "none"}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: count === 0 ? base : `${base}#${count}`, run };
  });
}
