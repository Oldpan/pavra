import { formatProposalSchedule } from "@t3tools/client-runtime/pavra/planReview";
import { watchTimeFields } from "@t3tools/client-runtime/pavra/tracking";
import {
  defaultGoalSchedule,
  type AssistantSession,
  type WorkDraft,
} from "@t3tools/client-runtime/pavra/workspace";
import { nextLocalHour } from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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

export type PavraWorkMachine = PavraWorkOverview["machines"][number];
export type RoutineRepeatChoice = "once" | "daily" | "weekly";

export const NEW_WORK_REPEATS: readonly RoutineRepeatChoice[] = ["once", "daily", "weekly"];
export const ROUTINE_REPEATS: readonly PavraRoutineSchedule["repeat"][] = ["daily", "weekly"];

const ISO_UTC_MS_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const MAX_TIME_ZONE_LENGTH = 80;

export interface DispatchRequestState {
  readonly key: string;
  readonly requestId: string;
}

export interface WorkComposeForm {
  readonly machineId: string;
  readonly text: string;
  readonly repeat: RoutineRepeatChoice;
  readonly schedule: PavraRoutineSchedule;
  readonly goalId: string | null;
  readonly reportMode: PavraRoutineReportMode;
}

export type WorkRoute =
  | { readonly kind: "list" }
  | { readonly kind: "proposal"; readonly proposalId: string }
  | { readonly kind: "routine"; readonly routineId: string }
  | {
      readonly kind: "compose";
      readonly routineId: string | null;
      readonly seed: WorkDraft | null;
    };

export function workDraftKey(draft: WorkDraft | null): string {
  if (!draft) return "list";
  return JSON.stringify([
    draft.proposalId ?? null,
    draft.routineId ?? null,
    draft.machineId ?? null,
    draft.repeat ?? null,
    draft.goalId ?? null,
    draft.reportMode ?? null,
    draft.text,
  ]);
}

export function resolveInitialWorkRoute(draft: WorkDraft | null): WorkRoute {
  if (!draft) return { kind: "list" };
  if (draft.proposalId) return { kind: "proposal", proposalId: draft.proposalId };
  if (draft.routineId) {
    const hasPrefillEdits =
      draft.text.trim().length > 0 ||
      draft.machineId !== undefined ||
      draft.repeat !== undefined ||
      draft.goalId !== undefined ||
      draft.reportMode !== undefined;
    return hasPrefillEdits
      ? { kind: "compose", routineId: draft.routineId, seed: draft }
      : { kind: "routine", routineId: draft.routineId };
  }
  return { kind: "compose", routineId: null, seed: draft };
}

// Bridge brief delay between RPC response and stream catch-up without leaking across chats.
export function resolveRoutinesSnapshot(
  stream: PavraRoutinesSnapshot | null,
  returned: PavraRoutinesSnapshot | null,
  expectedThreadId: ThreadId,
): PavraRoutinesSnapshot | null {
  const validStream = stream !== null && stream.threadId === expectedThreadId ? stream : null;
  if (
    validStream !== null &&
    returned !== null &&
    returned.threadId === expectedThreadId &&
    returned.revision > validStream.revision
  ) {
    return returned;
  }
  return validStream;
}

export function isSessionChatArchived(session: AssistantSession): boolean {
  return session.workspace.chats.some(
    (chat) => chat.threadId === session.threadRef.threadId && chat.archived,
  );
}

// Never fall back to another machine when a selection is empty, unknown, or revoked.
// Both the bound local coordinator host ("local") and remote members can execute routines.
export function resolveValidMachine(
  machines: readonly PavraWorkMachine[],
  candidateId: string | undefined,
): PavraWorkMachine | null {
  if (!candidateId) return null;
  return machines.find((machine) => machine.id === candidateId) ?? null;
}

export function sortRoutines(items: readonly PavraRoutine[]): readonly PavraRoutine[] {
  return [...items].sort(
    (a, b) =>
      Number(a.paused) - Number(b.paused) ||
      Date.parse(a.nextAt) - Date.parse(b.nextAt) ||
      a.id.localeCompare(b.id),
  );
}

export function sortRoutineProposals(
  proposals: readonly PavraRoutineProposal[],
): readonly PavraRoutineProposal[] {
  return [...proposals].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id),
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

function isValidRoutineText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 && trimmed.length <= PAVRA_ROUTINE_TEXT_MAX && !trimmed.includes("\u0000")
  );
}

function isValidRoutineScheduleFormat(schedule: PavraRoutineSchedule): boolean {
  const timeZone = schedule.timeZone.trim();
  if (
    (schedule.repeat !== "daily" && schedule.repeat !== "weekly") ||
    !ISO_UTC_MS_PATTERN.test(schedule.startAt) ||
    timeZone.length === 0 ||
    timeZone.length > MAX_TIME_ZONE_LENGTH
  ) {
    return false;
  }
  return watchTimeFields({ ...schedule, timeZone }) !== "";
}

export function isScheduleInFuture(startAt: string, nowMs: number): boolean {
  const parsed = Date.parse(startAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export function defaultRoutineSchedule(
  nowMs: number,
  existing?: PavraRoutine | null,
  repeatOverride?: "daily" | "weekly",
): PavraRoutineSchedule {
  const base = defaultGoalSchedule(nowMs);
  const timeZone = existing?.schedule.timeZone ?? base.timeZone;
  const repeat: "daily" | "weekly" = repeatOverride ?? existing?.schedule.repeat ?? "daily";
  const nextMs = existing ? Date.parse(existing.nextAt) : Number.NaN;
  const startAt =
    existing &&
    Number.isFinite(nextMs) &&
    nextMs > nowMs &&
    ISO_UTC_MS_PATTERN.test(existing.nextAt)
      ? existing.nextAt
      : nextLocalHour(nowMs).toISOString();
  return { startAt, timeZone, repeat };
}

export function createWorkComposeForm(
  nowMs: number,
  editingRoutine: PavraRoutine | null,
  seed: WorkDraft | null,
): WorkComposeForm {
  if (editingRoutine) {
    const repeat = seed?.repeat ?? editingRoutine.schedule.repeat;
    return {
      machineId: seed?.machineId ?? editingRoutine.machineId,
      text: seed?.text.trim() ? seed.text : editingRoutine.text,
      repeat,
      schedule: defaultRoutineSchedule(nowMs, editingRoutine, repeat),
      goalId: seed?.goalId ?? editingRoutine.goalId ?? null,
      reportMode: seed?.reportMode ?? editingRoutine.reportMode ?? "notify_changes",
    };
  }
  const repeat: RoutineRepeatChoice = seed?.repeat ?? "once";
  return {
    machineId: seed?.machineId ?? "",
    text: seed?.text ?? "",
    repeat,
    schedule: defaultRoutineSchedule(nowMs, null, seed?.repeat ?? "daily"),
    goalId: seed?.goalId ?? null,
    reportMode: seed?.reportMode ?? "notify_changes",
  };
}

export type ProposalBlockReason =
  | "permission"
  | "archived"
  | "conflict"
  | "overviewError"
  | "loadingMachines"
  | "invalidMachine"
  | "invalidText"
  | "invalidSchedule"
  | "expired"
  | "limit"
  | null;

export interface RoutineProposalEvaluation {
  readonly validMachine: PavraWorkMachine | null;
  readonly blockReason: ProposalBlockReason;
  readonly canAccept: boolean;
  readonly canDismiss: boolean;
}

export function evaluateRoutineProposal(
  proposal: PavraRoutineProposal,
  machines: readonly PavraWorkMachine[],
  options: {
    readonly archived: boolean;
    readonly canUpdate: boolean;
    readonly canReadOverview?: boolean;
    readonly conflict: boolean;
    readonly overviewReady: boolean;
    readonly overviewError: boolean;
    readonly nowMs: number;
    readonly itemsCount: number;
  },
): RoutineProposalEvaluation {
  const canReadOverview = options.canReadOverview ?? true;
  const validMachine = options.overviewReady
    ? resolveValidMachine(machines, proposal.machineId)
    : null;
  let blockReason: ProposalBlockReason = null;
  if (!options.canUpdate || !canReadOverview) {
    blockReason = "permission";
  } else if (options.conflict) {
    blockReason = "conflict";
  } else if (options.archived) {
    blockReason = "archived";
  } else if (options.overviewError) {
    blockReason = "overviewError";
  } else if (!options.overviewReady) {
    blockReason = "loadingMachines";
  } else if (!validMachine) {
    blockReason = "invalidMachine";
  } else if (!isValidRoutineText(proposal.text)) {
    blockReason = "invalidText";
  } else if (!isValidRoutineScheduleFormat(proposal.schedule)) {
    blockReason = "invalidSchedule";
  } else if (!isScheduleInFuture(proposal.schedule.startAt, options.nowMs)) {
    blockReason = "expired";
  } else if (options.itemsCount >= PAVRA_ROUTINE_LIMITS.items) {
    blockReason = "limit";
  }
  return {
    validMachine,
    blockReason,
    canAccept: blockReason === null,
    canDismiss: options.canUpdate,
  };
}

export interface WorkFormValidation {
  readonly validMachine: PavraWorkMachine | null;
  readonly trimmedText: string;
  readonly missingMachine: boolean;
  readonly unknownMachine: boolean;
  readonly invalidText: boolean;
  readonly textTooLong: boolean;
  readonly invalidTime: boolean;
  readonly missingSnapshot: boolean;
  readonly atLimit: boolean;
  readonly noPermission: boolean;
  readonly canProceed: boolean;
}

export function validateWorkComposeForm(
  form: WorkComposeForm,
  machines: readonly PavraWorkMachine[],
  options: {
    readonly isEditing: boolean;
    readonly archived: boolean;
    readonly canDispatch: boolean;
    readonly canUpdate: boolean;
    readonly canReadOverview?: boolean;
    readonly conflict: boolean;
    readonly overviewReady: boolean;
    readonly overviewError: boolean;
    readonly hasSnapshot: boolean;
    readonly itemsCount: number;
    readonly nowMs: number;
  },
): WorkFormValidation {
  const canReadOverview = options.canReadOverview ?? true;
  const recurring = form.repeat !== "once";
  const validMachine = options.overviewReady ? resolveValidMachine(machines, form.machineId) : null;
  const trimmedText = form.text.trim();
  const textTooLong = trimmedText.length > PAVRA_ROUTINE_TEXT_MAX;
  const invalidText = !isValidRoutineText(form.text);
  const missingMachine = form.machineId.length === 0;
  const unknownMachine =
    options.overviewReady && form.machineId.length > 0 && validMachine === null;
  const invalidTime =
    recurring &&
    (!isValidRoutineScheduleFormat({ ...form.schedule, repeat: form.repeat }) ||
      !isScheduleInFuture(form.schedule.startAt, options.nowMs));
  const missingSnapshot = recurring && !options.hasSnapshot;
  const atLimit =
    recurring && !options.isEditing && options.itemsCount >= PAVRA_ROUTINE_LIMITS.items;
  const noPermission = !canReadOverview || (recurring ? !options.canUpdate : !options.canDispatch);
  const canProceed =
    !noPermission &&
    !options.archived &&
    !options.conflict &&
    options.overviewReady &&
    !options.overviewError &&
    validMachine !== null &&
    !invalidText &&
    !invalidTime &&
    !missingSnapshot &&
    !atLimit;

  return {
    validMachine,
    trimmedText,
    missingMachine,
    unknownMachine,
    invalidText,
    textTooLong,
    invalidTime,
    missingSnapshot,
    atLimit,
    noPermission,
    canProceed,
  };
}

// Keep the same requestId when retrying identical dispatch params; mint a new UUID if anything changes.
export function resolveDispatchRequestId(
  previous: DispatchRequestState | null,
  params: { readonly threadKey: string; readonly machineId: string; readonly text: string },
  makeId: () => string,
): DispatchRequestState {
  const key = JSON.stringify([params.threadKey, params.machineId, params.text.trim()]);
  if (previous && previous.key === key) return previous;
  return { key, requestId: makeId() };
}

export function buildRoutineSaveChange(
  routineId: string,
  form: WorkComposeForm,
  editingRoutine?: PavraRoutine | null,
  options?: {
    readonly museSupported?: boolean;
    readonly proactiveOutreachSupported?: boolean;
  },
): Extract<PavraRoutineChange, { action: "save" }> | null {
  if (form.repeat === "once") return null;
  const schedule: PavraRoutineSchedule = {
    startAt: form.schedule.startAt,
    timeZone: form.schedule.timeZone.trim(),
    repeat: form.repeat,
  };
  if (
    !form.machineId ||
    !isValidRoutineText(form.text) ||
    !isValidRoutineScheduleFormat(schedule)
  ) {
    return null;
  }
  const museSupported = options?.museSupported ?? true;
  const proactiveOutreachSupported = options?.proactiveOutreachSupported ?? true;
  const includeGoalId =
    museSupported && (form.goalId !== null || editingRoutine?.goalId !== undefined);
  const includeReportMode =
    proactiveOutreachSupported &&
    (form.reportMode !== "notify_changes" || editingRoutine?.reportMode !== undefined);
  return {
    action: "save",
    id: routineId,
    machineId: form.machineId,
    text: form.text.trim(),
    schedule,
    ...(includeGoalId ? { goalId: form.goalId } : {}),
    ...(includeReportMode ? { reportMode: form.reportMode } : {}),
    confirmed: true,
  };
}

export function buildDispatchTaskInput(
  threadId: ThreadId,
  requestId: string,
  form: Pick<WorkComposeForm, "machineId" | "text">,
): PavraDispatchTask | null {
  if (!form.machineId || !isValidRoutineText(form.text)) return null;
  return {
    threadId,
    requestId,
    machineId: form.machineId,
    text: form.text.trim(),
    confirmed: true,
  };
}

export function formatRoutineSchedule(
  schedule: PavraRoutineSchedule,
  at: string,
  repeatLabels: { readonly daily: string; readonly weekly: string },
  locale: string | undefined,
) {
  return formatProposalSchedule(
    { ...schedule, startAt: at },
    repeatLabels[schedule.repeat],
    locale,
  );
}

function sortedRoutineRuns(runs: readonly PavraRoutineRun[]): readonly PavraRoutineRun[] {
  return [...runs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function keyedRoutineRuns(
  runs: readonly PavraRoutineRun[],
): readonly { readonly key: string; readonly run: PavraRoutineRun }[] {
  const seen = new Map<string, number>();
  return sortedRoutineRuns(runs).map((run) => {
    const base = `${run.at}:${run.taskId ?? "none"}:${run.outcome}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: count === 0 ? base : `${base}#${count}`, run };
  });
}
