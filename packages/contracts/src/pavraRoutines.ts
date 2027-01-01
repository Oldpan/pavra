import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { PavraTaskId, PavraWorkerAutonomy, PavraWorkerName } from "./pavraAssistant.ts";
import { PavraGoalSchedule } from "./pavraWorkspace.ts";

// Routines deliver explicit, user-confirmed task text to one bound supervisor on a schedule.
// They never run scripts, attach hidden conversation context, or self-authorize.
export const PAVRA_ROUTINE_TEXT_MAX = 2_000;
export const PAVRA_ROUTINE_LIMITS = {
  text: PAVRA_ROUTINE_TEXT_MAX,
  items: 32,
  proposals: 8,
  runs: 12,
} as const;

const routineId = Schema.String.check(Schema.isUUID());
const machineName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const routineText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PAVRA_ROUTINE_TEXT_MAX),
  Schema.isPattern(/^[^\u0000]+$/u),
);

export const PavraRoutineReportMode = Schema.Literals([
  "notify_changes",
  "always",
  "failures_only",
  "silent",
]);
export type PavraRoutineReportMode = typeof PavraRoutineReportMode.Type;

export const PavraRoutineSchedule = Schema.Struct({
  startAt: PavraGoalSchedule.fields.startAt,
  timeZone: PavraGoalSchedule.fields.timeZone,
  repeat: Schema.Literals(["daily", "weekly"]),
});
export type PavraRoutineSchedule = typeof PavraRoutineSchedule.Type;

export const PavraRoutineSpec = Schema.Struct({
  machineId: PavraTaskId,
  text: routineText,
  schedule: PavraRoutineSchedule,
  // Optional 2-tier target fields (omitted on legacy r11 routines for wire compatibility).
  projectId: Schema.optionalKey(ProjectId),
  workerName: Schema.optionalKey(PavraWorkerName),
  // Optional scoped worker autonomy grant (defaults to "approval-required", clamped by policy).
  autonomy: Schema.optionalKey(PavraWorkerAutonomy),
  // Optional goal link for Muse recurring goal-backed automations (2.16.0-safe).
  goalId: Schema.optionalKey(routineId),
  // Optional routine reporting mode (defaults to "notify_changes"; stored in 0o600 sidecar).
  reportMode: Schema.optionalKey(PavraRoutineReportMode),
});
export type PavraRoutineSpec = typeof PavraRoutineSpec.Type;

export const PavraRoutineRunOutcome = Schema.Literals(["submitted", "skipped", "failed"]);
export type PavraRoutineRunOutcome = typeof PavraRoutineRunOutcome.Type;

// Records submission outcomes only. Callers inspect task details by taskId for actual execution status.
export const PavraRoutineRun = Schema.Struct({
  at: IsoDateTime,
  taskId: Schema.NullOr(PavraTaskId),
  outcome: PavraRoutineRunOutcome,
  acknowledged: Schema.optionalKey(Schema.Literal(true)),
});
export type PavraRoutineRun = typeof PavraRoutineRun.Type;

export const PavraRoutine = Schema.Struct({
  id: routineId,
  machineName,
  ...PavraRoutineSpec.fields,
  nextAt: IsoDateTime,
  paused: Schema.Boolean,
  runs: Schema.Array(PavraRoutineRun).check(Schema.isMaxLength(PAVRA_ROUTINE_LIMITS.runs)),
});
export type PavraRoutine = typeof PavraRoutine.Type;

export const PavraRoutineProposal = Schema.Struct({
  id: PavraTaskId,
  machineName,
  ...PavraRoutineSpec.fields,
  createdAt: IsoDateTime,
});
export type PavraRoutineProposal = typeof PavraRoutineProposal.Type;

export const PavraRoutinesSnapshot = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  items: Schema.Array(PavraRoutine).check(Schema.isMaxLength(PAVRA_ROUTINE_LIMITS.items)),
  proposals: Schema.Array(PavraRoutineProposal).check(
    Schema.isMaxLength(PAVRA_ROUTINE_LIMITS.proposals),
  ),
});
export type PavraRoutinesSnapshot = typeof PavraRoutinesSnapshot.Type;

// Saving or editing requires explicit user confirmation. Pausing and resuming never alter task text.
export const PavraRoutineChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("save"),
    id: routineId,
    ...PavraRoutineSpec.fields,
    // `undefined` (omitted by 2.16.0 clients) preserves an existing link; `null` explicitly unlinks.
    goalId: Schema.optionalKey(Schema.NullOr(routineId)),
    confirmed: Schema.Literal(true),
  }),
  Schema.Struct({
    action: Schema.Literal("decide"),
    id: PavraTaskId,
    decision: Schema.Literals(["accept", "dismiss"]),
  }),
  Schema.Struct({
    action: Schema.Literal("acknowledge"),
    id: routineId,
    at: IsoDateTime,
  }),
  Schema.Struct({
    action: Schema.Literals(["pause", "resume", "remove", "runNow"]),
    id: routineId,
  }),
]);
export type PavraRoutineChange = typeof PavraRoutineChange.Type;

export const PavraRoutineUpdate = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
  change: PavraRoutineChange,
});
export type PavraRoutineUpdate = typeof PavraRoutineUpdate.Type;
