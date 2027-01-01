// oxlint-disable effecttsgo/node-builtin-import -- Routines live outside the agent's working directory with private atomic files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  PavraTaskId,
  PavraWorkerAutonomy,
  PavraWorkerName,
} from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ROUTINE_LIMITS,
  PavraRoutine,
  PavraRoutineProposal,
  PavraRoutineReportMode,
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
import { redactMemorySecrets, sha256Hex } from "./memoryRedaction.ts";
import { withBindingRoutineReportLock } from "./memoryWriteCoordinator.ts";

export const MAX_STORED_ROUTINES = 256;
export const MAX_STORED_PROPOSALS = 128;
export const MAX_STORED_RECEIPTS = 256;
export const MAX_STORED_REVISIONS = 512;
const MAX_ROUTINES_BYTES = 2 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const dispatchRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(150));
const uuid = Schema.String.check(Schema.isUUID());

// Keep disk schemas 100% identical to 2.16.0/2.18.1 (strict onExcessProperty: "error").
// Wire-only fields like `goalId`, `autonomy`, and `reportMode` live in private 0o600 sidecars so rolling back never fails.
const {
  goalId: _wireOnlyRoutineGoalId,
  autonomy: _wireOnlyRoutineAutonomy,
  reportMode: _wireOnlyRoutineReportMode,
  ...diskRoutineSpecFields
} = PavraRoutineSpec.fields;
const {
  goalId: _wireOnlyRoutineField,
  autonomy: _wireOnlyRoutineAutonomyField,
  reportMode: _wireOnlyRoutineReportModeField,
  ...diskRoutineFields
} = PavraRoutine.fields;
const {
  goalId: _wireOnlyProposalField,
  autonomy: _wireOnlyProposalAutonomyField,
  reportMode: _wireOnlyProposalReportModeField,
  ...diskProposalFields
} = PavraRoutineProposal.fields;
void _wireOnlyRoutineGoalId;
void _wireOnlyRoutineAutonomy;
void _wireOnlyRoutineReportMode;
void _wireOnlyRoutineField;
void _wireOnlyRoutineAutonomyField;
void _wireOnlyRoutineReportModeField;
void _wireOnlyProposalField;
void _wireOnlyProposalAutonomyField;
void _wireOnlyProposalReportModeField;

export const DiskRoutineProposal = Schema.Struct(diskProposalFields);
export type DiskRoutineProposal = typeof DiskRoutineProposal.Type;

export const PendingDispatch = Schema.Struct({
  slotAt: IsoDateTime,
  requestId: dispatchRequestId,
  machineId: PavraTaskId,
  text: diskRoutineSpecFields.text,
  projectId: Schema.optionalKey(ProjectId),
  workerName: Schema.optionalKey(PavraWorkerName),
  startedAt: IsoDateTime,
});
export type PendingDispatch = typeof PendingDispatch.Type;

const StoredRoutine = Schema.Struct({
  ...diskRoutineFields,
  threadId: ThreadId,
  activeTaskId: Schema.optionalKey(PavraTaskId),
  lastDispatchedRequestId: Schema.optionalKey(dispatchRequestId),
  pendingDispatch: Schema.optionalKey(PendingDispatch),
});
export type StoredRoutine = typeof StoredRoutine.Type;

const StoredProposal = Schema.Struct({
  threadId: ThreadId,
  fingerprint: PavraTaskId,
  proposal: DiskRoutineProposal,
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
  const goalLinksFile = NodePath.join(directory, `${bindingId}.goal-links.json`);
  const goalLinksPendingFile = NodePath.join(directory, `${bindingId}.goal-links.pending.json`);
  const autonomyFile = NodePath.join(directory, `${bindingId}.autonomy.json`);
  const autonomyPendingFile = NodePath.join(directory, `${bindingId}.autonomy.pending.json`);
  const reportModeFile = NodePath.join(directory, `${bindingId}.report-mode.json`);
  const reportModePendingFile = NodePath.join(directory, `${bindingId}.report-mode.pending.json`);
  const manualRunsFile = NodePath.join(directory, `${bindingId}.manual-runs.json`);
  return {
    root,
    directory,
    file,
    goalLinksFile,
    goalLinksPendingFile,
    autonomyFile,
    autonomyPendingFile,
    reportModeFile,
    reportModePendingFile,
    manualRunsFile,
  };
}

const RoutineAutonomyEntrySchema = Schema.Struct({
  threadId: ThreadId,
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  autonomy: PavraWorkerAutonomy,
});

const StoredRoutineAutonomySchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  routines: Schema.Array(RoutineAutonomyEntrySchema).check(Schema.isMaxLength(MAX_STORED_ROUTINES)),
  proposals: Schema.Array(RoutineAutonomyEntrySchema).check(
    Schema.isMaxLength(MAX_STORED_PROPOSALS),
  ),
});
export type StoredRoutineAutonomy = typeof StoredRoutineAutonomySchema.Type;

const PendingRoutineAutonomySchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedRevisions: Schema.Record(ThreadId, NonNegativeInt),
  removedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  autonomy: StoredRoutineAutonomySchema,
});

const routineAutonomyJson = Schema.fromJsonString(StoredRoutineAutonomySchema);
const decodeRoutineAutonomy = Schema.decodeUnknownSync(routineAutonomyJson);
const encodeRoutineAutonomy = Schema.encodeSync(routineAutonomyJson);
const pendingRoutineAutonomyJson = Schema.fromJsonString(PendingRoutineAutonomySchema);
const decodePendingRoutineAutonomy = Schema.decodeUnknownSync(pendingRoutineAutonomyJson);
const encodePendingRoutineAutonomy = Schema.encodeSync(pendingRoutineAutonomyJson);

function defaultRoutineAutonomy(bindingId: string): StoredRoutineAutonomy {
  return { version: 1, bindingId, routines: [], proposals: [] };
}

export function routineAutonomyStore(stateDir: string) {
  async function clearPending(binding: Pick<Binding, "id">): Promise<void> {
    const paths = routinesPaths(stateDir, binding.id);
    await NodeFSP.rm(paths.autonomyPendingFile, { force: true }).catch(() => {});
  }

  async function stagePending(
    binding: Pick<Binding, "id">,
    input: {
      readonly expectedRevisions: Readonly<Record<ThreadId, number>>;
      readonly removedThreadIds?: readonly ThreadId[];
      readonly autonomy: StoredRoutineAutonomy;
    },
  ): Promise<void> {
    if (input.autonomy.bindingId !== binding.id) throw invalidFile();
    const raw = encodePendingRoutineAutonomy({
      version: 1,
      bindingId: binding.id,
      expectedRevisions: input.expectedRevisions,
      ...(input.removedThreadIds?.length ? { removedThreadIds: input.removedThreadIds } : {}),
      autonomy: input.autonomy,
    });
    if (utf8Encoder.encode(raw).length > 128 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.autonomyPendingFile, raw, { syncDir: true });
  }

  async function write(binding: Pick<Binding, "id">, data: StoredRoutineAutonomy): Promise<void> {
    if (data.bindingId !== binding.id) throw invalidFile();
    const raw = encodeRoutineAutonomy(data);
    if (utf8Encoder.encode(raw).length > 128 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.autonomyFile, raw, { syncDir: true });
  }

  async function read(
    binding: Pick<Binding, "id">,
    stored?: StoredRoutines,
  ): Promise<StoredRoutineAutonomy> {
    const paths = routinesPaths(stateDir, binding.id);
    // Recover any interrupted two-phase autonomy commit against the committed routine ledger so
    // a crash during a downgrade (e.g. full-access -> approval-required) never leaves stale
    // elevated autonomy on disk.
    if (stored) {
      let pendingRaw: string | null = null;
      try {
        await ensureLocalDirectory(paths.root);
        await ensureLocalDirectory(paths.directory);
        pendingRaw = await readPrivateFile(paths.autonomyPendingFile, {
          maxBytes: 128 * 1024,
          privateMode: true,
        });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw invalidFile();
      }
      if (pendingRaw !== null) {
        let pending: typeof PendingRoutineAutonomySchema.Type;
        try {
          pending = decodePendingRoutineAutonomy(pendingRaw);
        } catch {
          await clearPending(binding);
          pending = undefined as never;
        }
        if (pending) {
          if (pending.bindingId !== binding.id) {
            await clearPending(binding);
          } else {
            const revisionsMet = Object.entries(pending.expectedRevisions).every(
              ([tid, rev]) => (stored.revisions[tid as ThreadId] ?? 0) >= rev,
            );
            const removalsMet =
              !pending.removedThreadIds ||
              pending.removedThreadIds.every(
                (tid) =>
                  !stored.routines.some((r) => r.threadId === tid) &&
                  !stored.proposals.some((p) => p.threadId === tid),
              );
            if (revisionsMet && removalsMet) {
              await write(binding, pending.autonomy);
              await clearPending(binding);
              return pending.autonomy;
            }
            await clearPending(binding);
          }
        }
      }
    }
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.autonomyFile, {
        maxBytes: 128 * 1024,
        privateMode: true,
      });
      const parsed = decodeRoutineAutonomy(raw);
      if (parsed.bindingId !== binding.id) throw invalidFile();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultRoutineAutonomy(binding.id);
      throw invalidFile();
    }
  }

  return { read, write, stagePending, clearPending };
}

const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_STORED_ROUTINE_TASK_BINDINGS = 256;

const RoutineReportModeEntrySchema = Schema.Struct({
  threadId: ThreadId,
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  reportMode: PavraRoutineReportMode,
  lastCompletedDigest: Schema.optionalKey(hex64),
  lastCompletedAt: Schema.optionalKey(IsoDateTime),
  lastReportedTaskId: Schema.optionalKey(PavraTaskId),
});
export type RoutineReportModeEntry = typeof RoutineReportModeEntrySchema.Type;

const RoutineProposalReportModeEntrySchema = Schema.Struct({
  threadId: ThreadId,
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  reportMode: PavraRoutineReportMode,
});

const RoutineTaskBindingSchema = Schema.Struct({
  taskId: PavraTaskId,
  threadId: ThreadId,
  routineId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  routineName: TrimmedNonEmptyString.check(Schema.isMaxLength(140)),
  reportMode: PavraRoutineReportMode,
  recordedAt: IsoDateTime,
});
export type RoutineTaskBinding = typeof RoutineTaskBindingSchema.Type;

const StoredRoutineReportModesSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  routines: Schema.Array(RoutineReportModeEntrySchema).check(
    Schema.isMaxLength(MAX_STORED_ROUTINES),
  ),
  proposals: Schema.Array(RoutineProposalReportModeEntrySchema).check(
    Schema.isMaxLength(MAX_STORED_PROPOSALS),
  ),
  taskBindings: Schema.optionalKey(
    Schema.Array(RoutineTaskBindingSchema).check(
      Schema.isMaxLength(MAX_STORED_ROUTINE_TASK_BINDINGS),
    ),
  ),
});
export type StoredRoutineReportModes = typeof StoredRoutineReportModesSchema.Type;

const PendingRoutineReportModesSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedRevisions: Schema.Record(ThreadId, NonNegativeInt),
  removedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  reportModes: StoredRoutineReportModesSchema,
});

const reportModesJson = Schema.fromJsonString(StoredRoutineReportModesSchema);
const decodeRoutineReportModes = Schema.decodeUnknownSync(reportModesJson);
const encodeRoutineReportModes = Schema.encodeSync(reportModesJson);
const pendingReportModesJson = Schema.fromJsonString(PendingRoutineReportModesSchema);
const decodePendingRoutineReportModes = Schema.decodeUnknownSync(pendingReportModesJson);
const encodePendingRoutineReportModes = Schema.encodeSync(pendingReportModesJson);

function defaultRoutineReportModes(bindingId: string): StoredRoutineReportModes {
  return { version: 1, bindingId, routines: [], proposals: [], taskBindings: [] };
}

/**
 * Produces a secret-redacted, timestamp-normalized digest of a routine's reply so
 * `notify_changes` stays quiet when recurring checks report unchanged OK status.
 */
export function normalizeRoutineReplyDigest(rawText: string): {
  readonly digest: string;
  readonly substantive: boolean;
} {
  const redacted = redactMemorySecrets(rawText).text;
  const normalized = redacted
    .replace(
      /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/giu,
      "",
    )
    .replace(/\b\d{2}:\d{2}(?::\d{2})?\b/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  return {
    digest: sha256Hex(`routine-reply:${normalized}`),
    substantive: normalized.length > 0,
  };
}

function mergeLiveReportModes(
  live: StoredRoutineReportModes,
  desired: StoredRoutineReportModes,
  options?: {
    readonly liveRoutineKeys?: ReadonlySet<string>;
    readonly removedThreadIds?: readonly ThreadId[];
  },
): StoredRoutineReportModes {
  const retiredSet = options?.removedThreadIds?.length
    ? new Set<ThreadId>(options.removedThreadIds)
    : null;
  const liveByKey = new Map<string, RoutineReportModeEntry>(
    live.routines.map((r) => [`${r.threadId}\0${r.id}`, r] as const),
  );
  const mergedRoutines: RoutineReportModeEntry[] = [];
  const seenKeys = new Set<string>();

  for (const entry of desired.routines) {
    if (retiredSet?.has(entry.threadId)) continue;
    const key = `${entry.threadId}\0${entry.id}`;
    seenKeys.add(key);
    const liveEntry = liveByKey.get(key);
    const liveAt = liveEntry?.lastCompletedAt ? Date.parse(liveEntry.lastCompletedAt) : Number.NaN;
    const desiredAt = entry.lastCompletedAt ? Date.parse(entry.lastCompletedAt) : Number.NaN;
    const useLiveDigest =
      liveEntry?.lastCompletedDigest !== undefined &&
      (entry.lastCompletedDigest === undefined ||
        (Number.isFinite(liveAt) && (!Number.isFinite(desiredAt) || liveAt >= desiredAt)));
    const digestSource = useLiveDigest ? liveEntry : entry;
    mergedRoutines.push({
      threadId: entry.threadId,
      id: entry.id,
      reportMode: entry.reportMode,
      ...(digestSource.lastCompletedDigest !== undefined
        ? { lastCompletedDigest: digestSource.lastCompletedDigest }
        : {}),
      ...(digestSource.lastCompletedAt !== undefined
        ? { lastCompletedAt: digestSource.lastCompletedAt }
        : {}),
      ...(digestSource.lastReportedTaskId !== undefined
        ? { lastReportedTaskId: digestSource.lastReportedTaskId }
        : {}),
    });
  }

  // Preserve digest fields written concurrently by PavraTaskEngine for live routines whose
  // reportMode is the default ("notify_changes") and therefore omitted from `desired.routines`.
  for (const liveEntry of live.routines) {
    if (retiredSet?.has(liveEntry.threadId)) continue;
    const key = `${liveEntry.threadId}\0${liveEntry.id}`;
    if (seenKeys.has(key)) continue;
    if (options?.liveRoutineKeys && !options.liveRoutineKeys.has(key)) continue;
    if (liveEntry.lastCompletedDigest === undefined) continue;
    seenKeys.add(key);
    mergedRoutines.push({
      threadId: liveEntry.threadId,
      id: liveEntry.id,
      reportMode: "notify_changes",
      lastCompletedDigest: liveEntry.lastCompletedDigest,
      ...(liveEntry.lastCompletedAt !== undefined
        ? { lastCompletedAt: liveEntry.lastCompletedAt }
        : {}),
      ...(liveEntry.lastReportedTaskId !== undefined
        ? { lastReportedTaskId: liveEntry.lastReportedTaskId }
        : {}),
    });
  }

  // Merge live taskBindings with desired taskBindings (live takes precedence on newest order),
  // pruning only explicitly retired threads.
  const mergedBindings: RoutineTaskBinding[] = [];
  const seenTasks = new Set<string>();
  for (const item of [...(live.taskBindings ?? []), ...(desired.taskBindings ?? [])]) {
    if (retiredSet?.has(item.threadId)) continue;
    if (seenTasks.has(item.taskId)) continue;
    seenTasks.add(item.taskId);
    mergedBindings.push(item);
    if (mergedBindings.length >= MAX_STORED_ROUTINE_TASK_BINDINGS) break;
  }

  return {
    version: 1,
    bindingId: desired.bindingId,
    routines: mergedRoutines.slice(0, MAX_STORED_ROUTINES),
    proposals: desired.proposals
      .filter((p) => !retiredSet?.has(p.threadId))
      .slice(0, MAX_STORED_PROPOSALS),
    taskBindings: mergedBindings,
  };
}

export function routineReportModeStore(stateDir: string) {
  async function clearPendingUnlocked(binding: Pick<Binding, "id">): Promise<void> {
    const paths = routinesPaths(stateDir, binding.id);
    await NodeFSP.rm(paths.reportModePendingFile, { force: true }).catch(() => {});
  }

  async function readCurrentFileUnlocked(
    binding: Pick<Binding, "id">,
  ): Promise<StoredRoutineReportModes> {
    const paths = routinesPaths(stateDir, binding.id);
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.reportModeFile, {
        maxBytes: 256 * 1024,
        privateMode: true,
      });
      const parsed = decodeRoutineReportModes(raw);
      if (parsed.bindingId !== binding.id) throw invalidFile();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultRoutineReportModes(binding.id);
      throw invalidFile();
    }
  }

  async function writeUnlocked(
    binding: Pick<Binding, "id">,
    data: StoredRoutineReportModes,
  ): Promise<void> {
    if (data.bindingId !== binding.id) throw invalidFile();
    const raw = encodeRoutineReportModes(data);
    if (utf8Encoder.encode(raw).length > 256 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.reportModeFile, raw, { syncDir: true });
  }

  async function readUnlocked(
    binding: Pick<Binding, "id">,
    stored?: StoredRoutines,
  ): Promise<StoredRoutineReportModes> {
    const paths = routinesPaths(stateDir, binding.id);
    if (stored) {
      let pendingRaw: string | null = null;
      try {
        await ensureLocalDirectory(paths.root);
        await ensureLocalDirectory(paths.directory);
        pendingRaw = await readPrivateFile(paths.reportModePendingFile, {
          maxBytes: 256 * 1024,
          privateMode: true,
        });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw invalidFile();
      }
      if (pendingRaw !== null) {
        let pending: typeof PendingRoutineReportModesSchema.Type;
        try {
          pending = decodePendingRoutineReportModes(pendingRaw);
        } catch {
          await clearPendingUnlocked(binding);
          pending = undefined as never;
        }
        if (pending) {
          if (pending.bindingId !== binding.id) {
            await clearPendingUnlocked(binding);
          } else {
            const revisionsMet = Object.entries(pending.expectedRevisions).every(
              ([tid, rev]) => (stored.revisions[tid as ThreadId] ?? 0) >= rev,
            );
            const removalsMet =
              !pending.removedThreadIds ||
              pending.removedThreadIds.every(
                (tid) =>
                  !stored.routines.some((r) => r.threadId === tid) &&
                  !stored.proposals.some((p) => p.threadId === tid),
              );
            if (revisionsMet && removalsMet) {
              const live = await readCurrentFileUnlocked(binding);
              const liveRoutineKeys = new Set(stored.routines.map((r) => `${r.threadId}\0${r.id}`));
              const merged = mergeLiveReportModes(live, pending.reportModes, {
                liveRoutineKeys,
                ...(pending.removedThreadIds?.length
                  ? { removedThreadIds: pending.removedThreadIds }
                  : {}),
              });
              await writeUnlocked(binding, merged);
              await clearPendingUnlocked(binding);
              return merged;
            }
            await clearPendingUnlocked(binding);
          }
        }
      }
    }
    return readCurrentFileUnlocked(binding);
  }

  function clearPending(binding: Pick<Binding, "id">): Promise<void> {
    return withBindingRoutineReportLock(stateDir, binding.id, () => clearPendingUnlocked(binding));
  }

  function stagePending(
    binding: Pick<Binding, "id">,
    input: {
      readonly expectedRevisions: Readonly<Record<ThreadId, number>>;
      readonly removedThreadIds?: readonly ThreadId[];
      readonly reportModes: StoredRoutineReportModes;
    },
  ): Promise<void> {
    return withBindingRoutineReportLock(stateDir, binding.id, async () => {
      if (input.reportModes.bindingId !== binding.id) throw invalidFile();
      const raw = encodePendingRoutineReportModes({
        version: 1,
        bindingId: binding.id,
        expectedRevisions: input.expectedRevisions,
        ...(input.removedThreadIds?.length ? { removedThreadIds: input.removedThreadIds } : {}),
        reportModes: input.reportModes,
      });
      if (utf8Encoder.encode(raw).length > 256 * 1024) throw invalidFile();
      const paths = routinesPaths(stateDir, binding.id);
      await ensureLocalDirectory(paths.root, true);
      await ensureLocalDirectory(paths.directory, true);
      await replacePrivateFile(paths.reportModePendingFile, raw, { syncDir: true });
    });
  }

  function write(binding: Pick<Binding, "id">, data: StoredRoutineReportModes): Promise<void> {
    return withBindingRoutineReportLock(stateDir, binding.id, () => writeUnlocked(binding, data));
  }

  function commitMerged(
    binding: Pick<Binding, "id">,
    desired: StoredRoutineReportModes,
    options?: {
      readonly liveRoutineKeys?: ReadonlySet<string>;
      readonly removedThreadIds?: readonly ThreadId[];
    },
  ): Promise<StoredRoutineReportModes> {
    return withBindingRoutineReportLock(stateDir, binding.id, async () => {
      const live = await readCurrentFileUnlocked(binding);
      const merged = mergeLiveReportModes(live, desired, options);
      await writeUnlocked(binding, merged);
      await clearPendingUnlocked(binding);
      return merged;
    });
  }

  function read(
    binding: Pick<Binding, "id">,
    stored?: StoredRoutines,
  ): Promise<StoredRoutineReportModes> {
    return withBindingRoutineReportLock(stateDir, binding.id, () => readUnlocked(binding, stored));
  }

  function recordTaskBinding(
    binding: Pick<Binding, "id">,
    entry: RoutineTaskBinding,
  ): Promise<void> {
    return withBindingRoutineReportLock(stateDir, binding.id, async () => {
      const current = await readCurrentFileUnlocked(binding);
      const safeName =
        redactMemorySecrets(entry.routineName.replace(/\s+/gu, " ").trim())
          .text.slice(0, 140)
          .trim() || "Scheduled routine";
      const normalized: RoutineTaskBinding = { ...entry, routineName: safeName };
      const existing = current.taskBindings ?? [];
      const nextBindings = [
        normalized,
        ...existing.filter((item) => item.taskId !== normalized.taskId),
      ].slice(0, MAX_STORED_ROUTINE_TASK_BINDINGS);
      await writeUnlocked(binding, { ...current, taskBindings: nextBindings });
    });
  }

  function recordCompletedDigest(
    binding: Pick<Binding, "id">,
    input: {
      readonly threadId: ThreadId;
      readonly routineId: string;
      readonly reportMode: PavraRoutineReportMode;
      readonly digest: string;
      readonly completedAt: IsoDateTime;
      readonly reportedTaskId?: string;
    },
  ): Promise<void> {
    return withBindingRoutineReportLock(stateDir, binding.id, async () => {
      const current = await readCurrentFileUnlocked(binding);
      const existing = current.routines.find(
        (r) => r.threadId === input.threadId && r.id === input.routineId,
      );
      const nextEntry: RoutineReportModeEntry = {
        threadId: input.threadId,
        id: input.routineId,
        reportMode: existing?.reportMode ?? input.reportMode,
        lastCompletedDigest: input.digest,
        lastCompletedAt: input.completedAt,
        ...(input.reportedTaskId !== undefined
          ? { lastReportedTaskId: input.reportedTaskId }
          : existing?.lastReportedTaskId !== undefined
            ? { lastReportedTaskId: existing.lastReportedTaskId }
            : {}),
      };
      const nextRoutines = [
        nextEntry,
        ...current.routines.filter(
          (r) => !(r.threadId === input.threadId && r.id === input.routineId),
        ),
      ].slice(0, MAX_STORED_ROUTINES);
      await writeUnlocked(binding, { ...current, routines: nextRoutines });
    });
  }

  function pruneRetiredThreads(
    binding: Pick<Binding, "id">,
    retired: ReadonlySet<ThreadId>,
  ): Promise<void> {
    if (retired.size === 0) return Promise.resolve();
    return withBindingRoutineReportLock(stateDir, binding.id, async () => {
      const current = await readCurrentFileUnlocked(binding);
      const nextRoutines = current.routines.filter((r) => !retired.has(r.threadId));
      const nextProposals = current.proposals.filter((p) => !retired.has(p.threadId));
      const nextBindings = (current.taskBindings ?? []).filter((b) => !retired.has(b.threadId));
      if (
        nextRoutines.length !== current.routines.length ||
        nextProposals.length !== current.proposals.length ||
        nextBindings.length !== (current.taskBindings ?? []).length
      ) {
        await writeUnlocked(binding, {
          ...current,
          routines: nextRoutines,
          proposals: nextProposals,
          taskBindings: nextBindings,
        });
      }
    });
  }

  return {
    read,
    write,
    commitMerged,
    stagePending,
    clearPending,
    recordTaskBinding,
    recordCompletedDigest,
    pruneRetiredThreads,
  };
}

const RoutineGoalLinkSchema = Schema.Struct({
  threadId: ThreadId,
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  goalId: uuid,
});

const StoredRoutineGoalLinksSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  routines: Schema.Array(RoutineGoalLinkSchema).check(Schema.isMaxLength(MAX_STORED_ROUTINES)),
  proposals: Schema.Array(RoutineGoalLinkSchema).check(Schema.isMaxLength(MAX_STORED_PROPOSALS)),
});
export type StoredRoutineGoalLinks = typeof StoredRoutineGoalLinksSchema.Type;

const PendingRoutineGoalLinksSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedRevisions: Schema.Record(ThreadId, NonNegativeInt),
  removedThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  links: StoredRoutineGoalLinksSchema,
});

const goalLinksJson = Schema.fromJsonString(StoredRoutineGoalLinksSchema);
const decodeGoalLinks = Schema.decodeUnknownSync(goalLinksJson);
const encodeGoalLinks = Schema.encodeSync(goalLinksJson);
const pendingGoalLinksJson = Schema.fromJsonString(PendingRoutineGoalLinksSchema);
const decodePendingGoalLinks = Schema.decodeUnknownSync(pendingGoalLinksJson);
const encodePendingGoalLinks = Schema.encodeSync(pendingGoalLinksJson);

function defaultRoutineGoalLinks(bindingId: string): StoredRoutineGoalLinks {
  return { version: 1, bindingId, routines: [], proposals: [] };
}

export function routineGoalLinksStore(stateDir: string) {
  async function clearPending(binding: Pick<Binding, "id">): Promise<void> {
    const paths = routinesPaths(stateDir, binding.id);
    await NodeFSP.rm(paths.goalLinksPendingFile, { force: true }).catch(() => {});
  }

  async function stagePending(
    binding: Pick<Binding, "id">,
    input: {
      readonly expectedRevisions: Readonly<Record<ThreadId, number>>;
      readonly removedThreadIds?: readonly ThreadId[];
      readonly links: StoredRoutineGoalLinks;
    },
  ): Promise<void> {
    if (input.links.bindingId !== binding.id) throw invalidFile();
    const raw = encodePendingGoalLinks({
      version: 1,
      bindingId: binding.id,
      expectedRevisions: input.expectedRevisions,
      ...(input.removedThreadIds?.length ? { removedThreadIds: input.removedThreadIds } : {}),
      links: input.links,
    });
    if (utf8Encoder.encode(raw).length > 256 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.goalLinksPendingFile, raw, { syncDir: true });
  }

  async function write(binding: Pick<Binding, "id">, data: StoredRoutineGoalLinks): Promise<void> {
    if (data.bindingId !== binding.id) throw invalidFile();
    const raw = encodeGoalLinks(data);
    if (utf8Encoder.encode(raw).length > 256 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.goalLinksFile, raw, { syncDir: true });
  }

  async function read(
    binding: Pick<Binding, "id">,
    stored?: StoredRoutines,
  ): Promise<StoredRoutineGoalLinks> {
    const paths = routinesPaths(stateDir, binding.id);
    // Recover any interrupted two-phase goal-links commit against the committed routine ledger.
    // NEVER discard the pending file on transient read/write errors — only clear it after
    // successful promotion OR authoritative proof that the routine commit never happened!
    if (stored) {
      let pendingRaw: string | null = null;
      try {
        await ensureLocalDirectory(paths.root);
        await ensureLocalDirectory(paths.directory);
        pendingRaw = await readPrivateFile(paths.goalLinksPendingFile, {
          maxBytes: 256 * 1024,
          privateMode: true,
        });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw invalidFile();
      }
      if (pendingRaw !== null) {
        let pending: typeof PendingRoutineGoalLinksSchema.Type;
        try {
          pending = decodePendingGoalLinks(pendingRaw);
        } catch {
          await clearPending(binding);
          pending = undefined as never;
        }
        if (pending) {
          if (pending.bindingId !== binding.id) {
            await clearPending(binding);
          } else {
            const revisionsMet = Object.entries(pending.expectedRevisions).every(
              ([tid, rev]) => (stored.revisions[tid as ThreadId] ?? 0) >= rev,
            );
            const removalsMet =
              !pending.removedThreadIds ||
              pending.removedThreadIds.every(
                (tid) =>
                  !stored.routines.some((r) => r.threadId === tid) &&
                  !stored.proposals.some((p) => p.threadId === tid),
              );
            if (revisionsMet && removalsMet) {
              await write(binding, pending.links);
              await clearPending(binding);
              return pending.links;
            }
            // Authoritative proof from committed `stored` ledger that the commit did not happen.
            await clearPending(binding);
          }
        }
      }
    }
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.goalLinksFile, {
        maxBytes: 256 * 1024,
        privateMode: true,
      });
      const parsed = decodeGoalLinks(raw);
      if (parsed.bindingId !== binding.id) throw invalidFile();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultRoutineGoalLinks(binding.id);
      throw invalidFile();
    }
  }

  async function pruneGoalIds(
    binding: Pick<Binding, "id">,
    goalIds: ReadonlySet<string>,
  ): Promise<void> {
    if (goalIds.size === 0) return;
    const current = await read(binding);
    const nextRoutines = current.routines.filter((r) => !goalIds.has(r.goalId));
    const nextProposals = current.proposals.filter((p) => !goalIds.has(p.goalId));
    if (
      nextRoutines.length !== current.routines.length ||
      nextProposals.length !== current.proposals.length
    ) {
      await write(binding, { ...current, routines: nextRoutines, proposals: nextProposals });
    }
  }

  return { read, write, stagePending, clearPending, pruneGoalIds };
}

export const PendingManualRunSchema = Schema.Struct({
  threadId: ThreadId,
  routineId: uuid,
  revision: NonNegativeInt,
  requestId: dispatchRequestId,
  machineId: PavraTaskId,
  startedAt: IsoDateTime,
});
export type PendingManualRun = typeof PendingManualRunSchema.Type;

const StoredManualRunsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  pending: Schema.Array(PendingManualRunSchema).check(Schema.isMaxLength(MAX_STORED_ROUTINES)),
});
export type StoredManualRuns = typeof StoredManualRunsSchema.Type;

const manualRunsJson = Schema.fromJsonString(StoredManualRunsSchema);
const decodeManualRuns = Schema.decodeUnknownSync(manualRunsJson);
const encodeManualRuns = Schema.encodeSync(manualRunsJson);

export function routineManualRunsStore(stateDir: string) {
  const empty = (bindingId: string): StoredManualRuns => ({
    version: 1,
    bindingId,
    pending: [],
  });

  async function read(binding: Pick<Binding, "id">): Promise<StoredManualRuns> {
    const paths = routinesPaths(stateDir, binding.id);
    try {
      await ensureLocalDirectory(paths.root);
      await ensureLocalDirectory(paths.directory);
      const raw = await readPrivateFile(paths.manualRunsFile, {
        maxBytes: 128 * 1024,
        privateMode: true,
      });
      const parsed = decodeManualRuns(raw);
      if (parsed.bindingId !== binding.id) throw invalidFile();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return empty(binding.id);
      throw invalidFile();
    }
  }

  async function write(binding: Pick<Binding, "id">, data: StoredManualRuns): Promise<void> {
    if (data.bindingId !== binding.id) throw invalidFile();
    const raw = encodeManualRuns(data);
    if (utf8Encoder.encode(raw).length > 128 * 1024) throw invalidFile();
    const paths = routinesPaths(stateDir, binding.id);
    await ensureLocalDirectory(paths.root, true);
    await ensureLocalDirectory(paths.directory, true);
    await replacePrivateFile(paths.manualRunsFile, raw, { syncDir: true });
  }

  return { read, write };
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
