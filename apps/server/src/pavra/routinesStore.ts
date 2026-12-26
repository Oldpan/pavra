// oxlint-disable effecttsgo/node-builtin-import -- Routines live outside the agent's working directory with private atomic files.
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { PavraTaskId, PavraWorkerName } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ROUTINE_LIMITS,
  PavraRoutine,
  PavraRoutineProposal,
  type PavraRoutineSchedule,
  PavraRoutineSpec,
} from "@t3tools/contracts/pavraRoutines";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  type Binding,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
  workspacePaths,
} from "./assistantHome.ts";
import { nextRepeatAt, validInstant, validSchedule } from "./goalTracking.ts";

export const MAX_STORED_ROUTINES = 256;
export const MAX_STORED_PROPOSALS = 128;
export const MAX_STORED_RECEIPTS = 256;
export const MAX_STORED_REVISIONS = 512;
const MAX_ROUTINES_BYTES = 2 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const dispatchRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(150));

export const PendingDispatch = Schema.Struct({
  slotAt: IsoDateTime,
  requestId: dispatchRequestId,
  machineId: PavraTaskId,
  text: PavraRoutineSpec.fields.text,
  projectId: Schema.optionalKey(ProjectId),
  workerName: Schema.optionalKey(PavraWorkerName),
  startedAt: IsoDateTime,
});
export type PendingDispatch = typeof PendingDispatch.Type;

const StoredRoutine = Schema.Struct({
  ...PavraRoutine.fields,
  threadId: ThreadId,
  activeTaskId: Schema.optionalKey(PavraTaskId),
  lastDispatchedRequestId: Schema.optionalKey(dispatchRequestId),
  pendingDispatch: Schema.optionalKey(PendingDispatch),
});
export type StoredRoutine = typeof StoredRoutine.Type;

const StoredProposal = Schema.Struct({
  threadId: ThreadId,
  fingerprint: PavraTaskId,
  proposal: PavraRoutineProposal,
});
export type StoredProposal = typeof StoredProposal.Type;

const StoredReceipt = Schema.Struct({
  id: PavraTaskId,
  threadId: ThreadId,
  fingerprint: PavraTaskId,
  decision: Schema.Literals(["accept", "dismiss"]),
});
export type StoredReceipt = typeof StoredReceipt.Type;

const StoredRoutinesSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: Schema.String.check(Schema.isUUID()),
  revisions: Schema.Record(ThreadId, NonNegativeInt),
  routines: Schema.Array(StoredRoutine).check(Schema.isMaxLength(MAX_STORED_ROUTINES)),
  proposals: Schema.Array(StoredProposal).check(Schema.isMaxLength(MAX_STORED_PROPOSALS)),
  receipts: Schema.Array(StoredReceipt).check(Schema.isMaxLength(MAX_STORED_RECEIPTS)),
});
export type StoredRoutines = typeof StoredRoutinesSchema.Type;

const routinesJson = Schema.fromJsonString(StoredRoutinesSchema);
const decodeStoredRoutines = Schema.decodeUnknownSync(routinesJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredRoutines = Schema.encodeSync(routinesJson);

const invalidFile = () => new AssistantFileError({ message: "Invalid private routines data." });

export function validRoutineSchedule(schedule: PavraRoutineSchedule): boolean {
  return (
    (schedule.repeat === "daily" || schedule.repeat === "weekly") &&
    validSchedule(schedule) &&
    nextRepeatAt(schedule, schedule.startAt) !== null
  );
}

export function defaultStoredRoutines(bindingId: string): StoredRoutines {
  return {
    version: 1,
    bindingId,
    revisions: {},
    routines: [],
    proposals: [],
    receipts: [],
  };
}

export function validateStoredRoutines(
  data: StoredRoutines,
  expectedBindingId: string,
  forbiddenMachineId?: string,
): boolean {
  if (data.bindingId !== expectedBindingId) return false;
  if (Object.keys(data.revisions).length > MAX_STORED_REVISIONS) return false;

  const routineKeys = new Set<string>();
  const routineCounts = new Map<ThreadId, number>();
  for (const routine of data.routines) {
    if (
      forbiddenMachineId !== undefined &&
      (routine.machineId === forbiddenMachineId ||
        routine.pendingDispatch?.machineId === forbiddenMachineId)
    ) {
      return false;
    }
    if (!validRoutineSchedule(routine.schedule) || !validInstant(routine.nextAt)) return false;
    const key = `${routine.threadId}\0${routine.id}`;
    if (routineKeys.has(key)) return false;
    routineKeys.add(key);
    const nextCount = (routineCounts.get(routine.threadId) ?? 0) + 1;
    if (nextCount > PAVRA_ROUTINE_LIMITS.items) return false;
    routineCounts.set(routine.threadId, nextCount);
    if (routine.runs.length > PAVRA_ROUTINE_LIMITS.runs) return false;
    for (const run of routine.runs) {
      if (!validInstant(run.at) || (run.acknowledged && run.outcome !== "failed")) return false;
      if (run.outcome === "submitted" ? run.taskId === null : run.taskId !== null) return false;
    }
    if (
      routine.pendingDispatch !== undefined &&
      (routine.paused ||
        !validInstant(routine.pendingDispatch.slotAt) ||
        !validInstant(routine.pendingDispatch.startedAt))
    ) {
      return false;
    }
  }

  const receiptKeys = new Set<string>();
  for (const receipt of data.receipts) {
    const key = `${receipt.threadId}\0${receipt.id}`;
    if (receiptKeys.has(key)) return false;
    receiptKeys.add(key);
  }

  const proposalKeys = new Set<string>();
  const proposalCounts = new Map<ThreadId, number>();
  for (const entry of data.proposals) {
    if (forbiddenMachineId !== undefined && entry.proposal.machineId === forbiddenMachineId) {
      return false;
    }
    if (!validRoutineSchedule(entry.proposal.schedule) || !validInstant(entry.proposal.createdAt)) {
      return false;
    }
    const key = `${entry.threadId}\0${entry.proposal.id}`;
    if (proposalKeys.has(key) || receiptKeys.has(key)) return false;
    proposalKeys.add(key);
    const nextCount = (proposalCounts.get(entry.threadId) ?? 0) + 1;
    if (nextCount > PAVRA_ROUTINE_LIMITS.proposals) return false;
    proposalCounts.set(entry.threadId, nextCount);
  }

  return true;
}

export function routinesPaths(stateDir: string, bindingId: string) {
  const { root } = workspacePaths(stateDir, bindingId);
  const directory = NodePath.join(root, "routines");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { root, directory, file };
}

/** Private v1 routine ledger stored beside workspaces, outside every agent working folder. */
export function routinesStore(stateDir: string) {
  async function read(binding: Pick<Binding, "id">): Promise<StoredRoutines> {
    const paths = routinesPaths(stateDir, binding.id);
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.file, {
        maxBytes: MAX_ROUTINES_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).length > MAX_ROUTINES_BYTES) throw invalidFile();
      const record = decodeStoredRoutines(raw);
      if (!validateStoredRoutines(record, binding.id)) throw invalidFile();
      return record;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultStoredRoutines(binding.id);
      // Schema diagnostics may include routine text. Keep them out of errors and logs.
      throw invalidFile();
    }
  }

  async function write(
    binding: Pick<Binding, "id">,
    data: StoredRoutines,
    options?: { readonly forbiddenMachineId?: string },
  ): Promise<void> {
    if (!validateStoredRoutines(data, binding.id, options?.forbiddenMachineId)) throw invalidFile();
    const raw = encodeStoredRoutines(data);
    if (utf8Encoder.encode(raw).length > MAX_ROUTINES_BYTES) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  return { read, write };
}
