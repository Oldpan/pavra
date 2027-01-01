import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkerAutonomy } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_ROUTINE_LIMITS,
  type PavraRoutineChange,
  type PavraRoutineProposal,
  type PavraRoutineReportMode,
  type PavraRoutineRun,
  type PavraRoutineSchedule,
  type PavraRoutineSpec,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import * as Schema from "effect/Schema";
import { nextRepeatAt } from "./goalTracking.ts";
import type { PavraNetwork } from "./network.ts";
import {
  MAX_STORED_PROPOSALS,
  MAX_STORED_RECEIPTS,
  MAX_STORED_REVISIONS,
  MAX_STORED_ROUTINES,
  type DiskRoutineProposal,
  type PendingDispatch,
  type StoredRoutine,
  type StoredRoutineAutonomy,
  type StoredRoutineGoalLinks,
  type StoredRoutineReportModes,
  type StoredRoutines,
  validRoutineSchedule,
} from "./routinesStore.ts";
import { taskKey } from "./taskLedger.ts";

export interface BoundMachine {
  readonly id: string;
  readonly name: string;
}

export type RoutineChangeOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly next: StoredRoutines }
  | { readonly ok: false; readonly message: string };

export type RoutineProposalOutcome =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly next: StoredRoutines;
      readonly proposal: PavraRoutineProposal;
    }
  | { readonly ok: false; readonly message: string };

export const sameRoutinesSnapshot = Schema.toEquivalence(PavraRoutinesSnapshot);

export function boundMachinesOf(network: PavraNetwork | null): ReadonlyMap<string, BoundMachine> {
  const machines = new Map<string, BoundMachine>();
  if (!network || network.role !== "coordinator") return machines;
  // 2-tier gateway: both the coordinator host and all linked members can execute tasks.
  machines.set(network.id, { id: network.id, name: network.name });
  for (const member of network.members) {
    if (member.id === network.id) continue;
    machines.set(member.id, { id: member.id, name: member.name });
  }
  return machines;
}

export function chatRevision(stored: StoredRoutines, threadId: ThreadId): number {
  return stored.revisions[threadId] ?? 0;
}

function canTrackChatRevision(stored: StoredRoutines, threadId: ThreadId): boolean {
  return (
    Object.hasOwn(stored.revisions, threadId) ||
    Object.keys(stored.revisions).length < MAX_STORED_REVISIONS
  );
}

function bumpChatRevision(
  revisions: StoredRoutines["revisions"],
  threadId: ThreadId,
): StoredRoutines["revisions"] {
  return {
    ...revisions,
    [threadId]: (revisions[threadId] ?? 0) + 1,
  };
}

function bumpChatRevisionIfTracked(
  revisions: StoredRoutines["revisions"],
  threadId: ThreadId,
): StoredRoutines["revisions"] {
  if (
    !Object.hasOwn(revisions, threadId) &&
    Object.keys(revisions).length >= MAX_STORED_REVISIONS
  ) {
    return revisions;
  }
  return bumpChatRevision(revisions, threadId);
}

function sameSchedule(left: PavraRoutineSchedule, right: PavraRoutineSchedule): boolean {
  return (
    left.startAt === right.startAt &&
    left.timeZone === right.timeZone &&
    left.repeat === right.repeat
  );
}

function routineProposalId(bindingId: string, threadId: ThreadId, requestId: string) {
  return taskKey("routine-proposal", bindingId, threadId, requestId);
}

function routineSpecFingerprint(spec: PavraRoutineSpec) {
  const nonDefaultAutonomy =
    spec.autonomy !== undefined && spec.autonomy !== "approval-required"
      ? spec.autonomy
      : undefined;
  const nonDefaultReportMode =
    spec.reportMode !== undefined && spec.reportMode !== "notify_changes"
      ? spec.reportMode
      : undefined;
  return taskKey(
    "routine-spec",
    spec.machineId,
    spec.text,
    spec.schedule.startAt,
    spec.schedule.timeZone,
    spec.schedule.repeat,
    ...(spec.projectId !== undefined ||
    spec.workerName !== undefined ||
    spec.goalId !== undefined ||
    nonDefaultAutonomy !== undefined ||
    nonDefaultReportMode !== undefined
      ? [
          spec.projectId ?? "",
          spec.workerName ?? "",
          ...(spec.goalId ? [spec.goalId] : []),
          ...(nonDefaultAutonomy ? [`autonomy:${nonDefaultAutonomy}`] : []),
          ...(nonDefaultReportMode ? [`reportMode:${nonDefaultReportMode}`] : []),
        ]
      : []),
  );
}

export function routineDispatchRequestId(
  bindingId: string,
  threadId: ThreadId,
  routineId: string,
  slotAt: IsoDateTime,
) {
  return "routine-" + taskKey("routine-dispatch", bindingId, threadId, routineId, slotAt);
}

function deriveRoutineUuid(
  bindingId: string,
  threadId: ThreadId,
  proposalId: string,
  existingIds: ReadonlySet<string>,
): string {
  for (let attempt = 0; ; attempt += 1) {
    const hash = taskKey(
      "routine-id",
      bindingId,
      threadId,
      proposalId,
      ...(attempt > 0 ? [String(attempt)] : []),
    );
    const candidate = [
      hash.slice(0, 8),
      hash.slice(8, 12),
      "4" + hash.slice(13, 16),
      "8" + hash.slice(17, 20),
      hash.slice(20, 32),
    ].join("-");
    if (!existingIds.has(candidate)) return candidate;
  }
}

export function routineManualDispatchRequestId(
  bindingId: string,
  threadId: ThreadId,
  routineId: string,
  revision: number,
) {
  return (
    "routine-manual-" + taskKey("routine-manual", bindingId, threadId, routineId, String(revision))
  );
}

function goalIdForRoutine(
  goalLinks: StoredRoutineGoalLinks | undefined,
  threadId: ThreadId,
  routineId: string,
): string | undefined {
  return goalLinks?.routines.find((r) => r.threadId === threadId && r.id === routineId)?.goalId;
}

export function goalIdForProposal(
  goalLinks: StoredRoutineGoalLinks | undefined,
  threadId: ThreadId,
  proposalId: string,
): string | undefined {
  return goalLinks?.proposals.find((p) => p.threadId === threadId && p.id === proposalId)?.goalId;
}

export function autonomyForRoutine(
  autonomyStore: StoredRoutineAutonomy | undefined,
  threadId: ThreadId,
  routineId: string,
): PavraWorkerAutonomy | undefined {
  return autonomyStore?.routines.find((r) => r.threadId === threadId && r.id === routineId)
    ?.autonomy;
}

export function autonomyForProposal(
  autonomyStore: StoredRoutineAutonomy | undefined,
  threadId: ThreadId,
  proposalId: string,
): PavraWorkerAutonomy | undefined {
  return autonomyStore?.proposals.find((p) => p.threadId === threadId && p.id === proposalId)
    ?.autonomy;
}

export function reportModeForRoutine(
  reportModes: StoredRoutineReportModes | undefined,
  threadId: ThreadId,
  routineId: string,
): PavraRoutineReportMode {
  return (
    reportModes?.routines.find((r) => r.threadId === threadId && r.id === routineId)?.reportMode ??
    "notify_changes"
  );
}

export function reportModeForProposal(
  reportModes: StoredRoutineReportModes | undefined,
  threadId: ThreadId,
  proposalId: string,
): PavraRoutineReportMode | undefined {
  return reportModes?.proposals.find((p) => p.threadId === threadId && p.id === proposalId)
    ?.reportMode;
}

export function projectSnapshot(
  stored: StoredRoutines,
  threadId: ThreadId,
  machines: ReadonlyMap<string, BoundMachine>,
  goalLinks?: StoredRoutineGoalLinks,
  autonomy?: StoredRoutineAutonomy,
  reportModes?: StoredRoutineReportModes,
): PavraRoutinesSnapshot {
  return {
    threadId,
    revision: chatRevision(stored, threadId),
    items: stored.routines
      .filter((row) => row.threadId === threadId)
      .slice(0, PAVRA_ROUTINE_LIMITS.items)
      .map((row) => {
        const goalId = goalIdForRoutine(goalLinks, threadId, row.id);
        const routineAutonomy = autonomyForRoutine(autonomy, threadId, row.id);
        const routineReportMode = reportModeForRoutine(reportModes, threadId, row.id);
        return {
          id: row.id,
          machineName: machines.get(row.machineId)?.name ?? row.machineName,
          machineId: row.machineId,
          text: row.text,
          schedule: row.schedule,
          ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
          ...(row.workerName !== undefined ? { workerName: row.workerName } : {}),
          ...(routineAutonomy !== undefined && routineAutonomy !== "approval-required"
            ? { autonomy: routineAutonomy }
            : {}),
          ...(goalId !== undefined ? { goalId } : {}),
          ...(routineReportMode !== "notify_changes" ? { reportMode: routineReportMode } : {}),
          nextAt: row.nextAt,
          paused: row.paused,
          runs: row.runs,
        };
      }),
    proposals: stored.proposals
      .filter((entry) => entry.threadId === threadId)
      .slice(0, PAVRA_ROUTINE_LIMITS.proposals)
      .map((entry) => {
        const goalId = goalIdForProposal(goalLinks, threadId, entry.proposal.id);
        const proposalAutonomy = autonomyForProposal(autonomy, threadId, entry.proposal.id);
        const proposalReportMode = reportModeForProposal(reportModes, threadId, entry.proposal.id);
        return {
          ...entry.proposal,
          ...(proposalAutonomy !== undefined && proposalAutonomy !== "approval-required"
            ? { autonomy: proposalAutonomy }
            : {}),
          ...(goalId !== undefined ? { goalId } : {}),
          ...(proposalReportMode !== undefined && proposalReportMode !== "notify_changes"
            ? { reportMode: proposalReportMode }
            : {}),
          machineName: machines.get(entry.proposal.machineId)?.name ?? entry.proposal.machineName,
        };
      }),
  };
}

export function nextDueRoutineAt(stored: StoredRoutines): number {
  let first = Infinity;
  for (const routine of stored.routines) {
    if (routine.paused) continue;
    if (routine.pendingDispatch !== undefined) return 0;
    const at = Date.parse(routine.nextAt);
    if (Number.isFinite(at)) first = Math.min(first, at);
  }
  return first;
}

export function proposeRoutine(
  stored: StoredRoutines,
  threadId: ThreadId,
  input: PavraRoutineSpec & { readonly requestId: string },
  machines: ReadonlyMap<string, BoundMachine>,
  nowIso: IsoDateTime,
): RoutineProposalOutcome {
  if (!validRoutineSchedule(input.schedule)) {
    return { ok: false, message: "Choose a valid daily or weekly schedule and IANA time zone." };
  }
  const machine = machines.get(input.machineId);
  if (!machine) {
    return { ok: false, message: "Choose a bound member machine for this routine." };
  }
  const id = routineProposalId(stored.bindingId, threadId, input.requestId);
  const fingerprint = routineSpecFingerprint(input);
  const existingPending = stored.proposals.find(
    (entry) => entry.threadId === threadId && entry.proposal.id === id,
  );
  if (existingPending) {
    if (existingPending.fingerprint !== fingerprint) {
      return { ok: false, message: "Use a new requestId for a different routine suggestion." };
    }
    return {
      ok: true,
      changed: false,
      next: stored,
      proposal: {
        ...existingPending.proposal,
        machineName: machine.name,
      },
    };
  }
  const existingReceipt = stored.receipts.find(
    (entry) => entry.threadId === threadId && entry.id === id,
  );
  if (existingReceipt) {
    if (existingReceipt.fingerprint !== fingerprint) {
      return { ok: false, message: "Use a new requestId for a different routine suggestion." };
    }
    return {
      ok: false,
      message:
        existingReceipt.decision === "accept"
          ? "This routine suggestion was already accepted."
          : "This routine suggestion was already dismissed.",
    };
  }
  if (input.schedule.startAt <= nowIso) {
    return { ok: false, message: "Choose a future daily or weekly schedule and valid time zone." };
  }
  if (
    stored.proposals.length >= MAX_STORED_PROPOSALS ||
    stored.proposals.filter((entry) => entry.threadId === threadId).length >=
      PAVRA_ROUTINE_LIMITS.proposals
  ) {
    return { ok: false, message: "Review outstanding routine suggestions before adding another." };
  }
  if (
    stored.routines.length >= MAX_STORED_ROUTINES ||
    stored.routines.filter((row) => row.threadId === threadId).length >= PAVRA_ROUTINE_LIMITS.items
  ) {
    return { ok: false, message: "Routine limit reached for this conversation." };
  }
  if (!canTrackChatRevision(stored, threadId)) {
    return { ok: false, message: "Routine storage capacity reached." };
  }
  const diskProposal: DiskRoutineProposal = {
    id,
    machineName: machine.name,
    machineId: input.machineId,
    text: input.text,
    schedule: input.schedule,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.workerName !== undefined ? { workerName: input.workerName } : {}),
    createdAt: nowIso,
  };
  const proposal: PavraRoutineProposal = {
    ...diskProposal,
    ...(input.autonomy !== undefined && input.autonomy !== "approval-required"
      ? { autonomy: input.autonomy }
      : {}),
    ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
    ...(input.reportMode !== undefined && input.reportMode !== "notify_changes"
      ? { reportMode: input.reportMode }
      : {}),
  };
  return {
    ok: true,
    changed: true,
    proposal,
    next: {
      ...stored,
      revisions: bumpChatRevision(stored.revisions, threadId),
      proposals: [{ threadId, fingerprint, proposal: diskProposal }, ...stored.proposals],
    },
  };
}

export function applyRoutineChange(
  stored: StoredRoutines,
  threadId: ThreadId,
  change: PavraRoutineChange,
  archived: boolean,
  machines: ReadonlyMap<string, BoundMachine>,
  nowIso: IsoDateTime,
  goalLinks?: StoredRoutineGoalLinks,
  autonomy?: StoredRoutineAutonomy,
  reportModes?: StoredRoutineReportModes,
): RoutineChangeOutcome {
  if (change.action === "save") {
    if (archived) {
      return { ok: false, message: "Restore this conversation before saving a routine." };
    }
    if (!change.confirmed) {
      return { ok: false, message: "Confirm this routine before saving it." };
    }
    const machine = machines.get(change.machineId);
    if (!machine) {
      return { ok: false, message: "Choose a bound member machine for this routine." };
    }
    if (!validRoutineSchedule(change.schedule) || change.schedule.startAt <= nowIso) {
      return {
        ok: false,
        message: "Choose a future daily or weekly schedule and valid time zone.",
      };
    }
    const existing = stored.routines.find(
      (row) => row.threadId === threadId && row.id === change.id,
    );
    const existingGoalId = existing
      ? goalIdForRoutine(goalLinks, threadId, existing.id)
      : undefined;
    const existingAutonomy = existing
      ? (autonomyForRoutine(autonomy, threadId, existing.id) ?? "approval-required")
      : "approval-required";
    const effectiveAutonomy = change.autonomy ?? existingAutonomy;
    const existingReportMode = existing
      ? reportModeForRoutine(reportModes, threadId, existing.id)
      : "notify_changes";
    const effectiveReportMode = change.reportMode ?? existingReportMode;
    // Omitted `goalId` (legacy 2.16.0 client) preserves existing link; `null` explicitly unlinks.
    const effectiveGoalId =
      change.goalId === undefined ? existingGoalId : (change.goalId ?? undefined);
    if (
      existing &&
      !existing.paused &&
      existing.pendingDispatch === undefined &&
      existing.machineId === change.machineId &&
      existing.machineName === machine.name &&
      existing.text === change.text &&
      existing.projectId === change.projectId &&
      existing.workerName === change.workerName &&
      existingGoalId === effectiveGoalId &&
      existingAutonomy === effectiveAutonomy &&
      existingReportMode === effectiveReportMode &&
      sameSchedule(existing.schedule, change.schedule) &&
      existing.nextAt === change.schedule.startAt
    ) {
      return { ok: true, changed: false, next: stored };
    }
    const other = stored.routines.filter(
      (row) => row.threadId !== threadId || row.id !== change.id,
    );
    if (
      !existing &&
      (other.length >= MAX_STORED_ROUTINES ||
        other.filter((row) => row.threadId === threadId).length >= PAVRA_ROUTINE_LIMITS.items)
    ) {
      return { ok: false, message: "Routine limit reached for this conversation." };
    }
    if (!canTrackChatRevision(stored, threadId)) {
      return { ok: false, message: "Routine storage capacity reached." };
    }
    const lastDispatchedRequestId =
      existing?.pendingDispatch?.requestId ?? existing?.lastDispatchedRequestId;
    const nextRoutine: StoredRoutine = {
      threadId,
      id: change.id,
      machineName: machine.name,
      machineId: change.machineId,
      text: change.text,
      schedule: change.schedule,
      ...(change.projectId !== undefined ? { projectId: change.projectId } : {}),
      ...(change.workerName !== undefined ? { workerName: change.workerName } : {}),
      nextAt: change.schedule.startAt,
      paused: false,
      runs: existing?.runs ?? [],
      ...(existing?.activeTaskId !== undefined ? { activeTaskId: existing.activeTaskId } : {}),
      ...(lastDispatchedRequestId !== undefined ? { lastDispatchedRequestId } : {}),
    };
    return {
      ok: true,
      changed: true,
      next: {
        ...stored,
        revisions: bumpChatRevision(stored.revisions, threadId),
        routines: [nextRoutine, ...other],
      },
    };
  }

  if (change.action === "decide") {
    const entry = stored.proposals.find(
      (row) => row.threadId === threadId && row.proposal.id === change.id,
    );
    if (!entry) {
      return { ok: false, message: "This routine suggestion is no longer available." };
    }
    if (!canTrackChatRevision(stored, threadId)) {
      return { ok: false, message: "Routine storage capacity reached." };
    }
    const remainingProposals = stored.proposals.filter(
      (row) => row.threadId !== threadId || row.proposal.id !== change.id,
    );
    const nextReceipts = [
      {
        id: entry.proposal.id,
        threadId,
        fingerprint: entry.fingerprint,
        decision: change.decision,
      },
      ...stored.receipts.filter((row) => row.threadId !== threadId || row.id !== entry.proposal.id),
    ].slice(0, MAX_STORED_RECEIPTS);

    if (change.decision === "dismiss") {
      return {
        ok: true,
        changed: true,
        next: {
          ...stored,
          revisions: bumpChatRevision(stored.revisions, threadId),
          proposals: remainingProposals,
          receipts: nextReceipts,
        },
      };
    }

    if (archived) {
      return { ok: false, message: "Restore this conversation before confirming this routine." };
    }
    const machine = machines.get(entry.proposal.machineId);
    if (!machine) {
      return {
        ok: false,
        message:
          "That member machine is no longer bound. Dismiss this suggestion or choose another.",
      };
    }
    if (
      !validRoutineSchedule(entry.proposal.schedule) ||
      entry.proposal.schedule.startAt <= nowIso
    ) {
      return {
        ok: false,
        message: "This routine schedule is in the past. Request a new suggestion.",
      };
    }
    const chatRoutines = stored.routines.filter((row) => row.threadId === threadId);
    if (
      stored.routines.length >= MAX_STORED_ROUTINES ||
      chatRoutines.length >= PAVRA_ROUTINE_LIMITS.items
    ) {
      return { ok: false, message: "Routine limit reached for this conversation." };
    }
    const routineId = deriveRoutineUuid(
      stored.bindingId,
      threadId,
      entry.proposal.id,
      new Set(chatRoutines.map((row) => row.id)),
    );
    const created: StoredRoutine = {
      threadId,
      id: routineId,
      machineName: machine.name,
      machineId: entry.proposal.machineId,
      text: entry.proposal.text,
      schedule: entry.proposal.schedule,
      ...(entry.proposal.projectId !== undefined ? { projectId: entry.proposal.projectId } : {}),
      ...(entry.proposal.workerName !== undefined ? { workerName: entry.proposal.workerName } : {}),
      nextAt: entry.proposal.schedule.startAt,
      paused: false,
      runs: [],
    };
    return {
      ok: true,
      changed: true,
      next: {
        ...stored,
        revisions: bumpChatRevision(stored.revisions, threadId),
        routines: [created, ...stored.routines],
        proposals: remainingProposals,
        receipts: nextReceipts,
      },
    };
  }

  const existing = stored.routines.find((row) => row.threadId === threadId && row.id === change.id);
  if (!existing) {
    return { ok: false, message: "No matching routine in this conversation." };
  }

  if (change.action === "acknowledge") {
    const run = existing.runs[0];
    if (!run || run.outcome !== "failed" || run.at !== change.at) {
      return { ok: false, message: "This run is no longer awaiting review." };
    }
    if (run.acknowledged) return { ok: true, changed: false, next: stored };
    if (!canTrackChatRevision(stored, threadId)) {
      return { ok: false, message: "Routine storage capacity reached." };
    }
    return {
      ok: true,
      changed: true,
      next: {
        ...stored,
        revisions: bumpChatRevision(stored.revisions, threadId),
        routines: stored.routines.map((row) =>
          row === existing
            ? { ...row, runs: [{ ...run, acknowledged: true }, ...row.runs.slice(1)] }
            : row,
        ),
      },
    };
  }

  if (change.action === "remove") {
    if (!canTrackChatRevision(stored, threadId)) {
      return { ok: false, message: "Routine storage capacity reached." };
    }
    return {
      ok: true,
      changed: true,
      next: {
        ...stored,
        revisions: bumpChatRevision(stored.revisions, threadId),
        routines: stored.routines.filter(
          (row) => row.threadId !== threadId || row.id !== change.id,
        ),
      },
    };
  }

  if (change.action === "runNow") {
    return { ok: true, changed: false, next: stored };
  }

  if (change.action === "pause") {
    if (existing.paused && existing.pendingDispatch === undefined) {
      return { ok: true, changed: false, next: stored };
    }
    if (!canTrackChatRevision(stored, threadId)) {
      return { ok: false, message: "Routine storage capacity reached." };
    }
    const { pendingDispatch, ...rest } = existing;
    const lastDispatchedRequestId = pendingDispatch?.requestId ?? existing.lastDispatchedRequestId;
    const pausedRoutine: StoredRoutine = {
      ...rest,
      paused: true,
      ...(lastDispatchedRequestId !== undefined ? { lastDispatchedRequestId } : {}),
    };
    return {
      ok: true,
      changed: true,
      next: {
        ...stored,
        revisions: bumpChatRevision(stored.revisions, threadId),
        routines: stored.routines.map((row) =>
          row.threadId === threadId && row.id === change.id ? pausedRoutine : row,
        ),
      },
    };
  }

  if (archived) {
    return { ok: false, message: "Restore this conversation before resuming this routine." };
  }
  const machine = machines.get(existing.machineId);
  if (!machine) {
    return {
      ok: false,
      message: "That member machine is no longer bound. Update or remove this routine.",
    };
  }
  if (!existing.paused) {
    return { ok: true, changed: false, next: stored };
  }
  if (!canTrackChatRevision(stored, threadId)) {
    return { ok: false, message: "Routine storage capacity reached." };
  }
  const alreadyDispatchedNextSlot =
    existing.lastDispatchedRequestId !== undefined &&
    existing.lastDispatchedRequestId ===
      routineDispatchRequestId(stored.bindingId, threadId, existing.id, existing.nextAt);
  const nextAt =
    existing.nextAt > nowIso && !alreadyDispatchedNextSlot
      ? existing.nextAt
      : nextRepeatAt(existing.schedule, existing.nextAt > nowIso ? existing.nextAt : nowIso);
  if (!nextAt) {
    return { ok: false, message: "Choose a valid routine schedule." };
  }
  const resumedRoutine: StoredRoutine = {
    ...existing,
    machineName: machine.name,
    paused: false,
    nextAt,
  };
  return {
    ok: true,
    changed: true,
    next: {
      ...stored,
      revisions: bumpChatRevision(stored.revisions, threadId),
      routines: stored.routines.map((row) =>
        row.threadId === threadId && row.id === change.id ? resumedRoutine : row,
      ),
    },
  };
}

// Legacy files may hold coordinator-targeted routines, proposals, or pending intents.
// Drop only self-targeted records without touching bound or revoked member records.
export function pruneCoordinatorSelfTargets(
  stored: StoredRoutines,
  coordinatorId: string,
): StoredRoutines {
  const affectedThreads = new Set<ThreadId>();
  let routinesChanged = false;
  const routines: StoredRoutine[] = [];
  for (const row of stored.routines) {
    if (row.machineId === coordinatorId) {
      routinesChanged = true;
      affectedThreads.add(row.threadId);
      continue;
    }
    if (row.pendingDispatch?.machineId === coordinatorId) {
      routinesChanged = true;
      affectedThreads.add(row.threadId);
      const { pendingDispatch: _cleared, ...rest } = row;
      routines.push(rest);
      continue;
    }
    routines.push(row);
  }

  let proposalsChanged = false;
  const proposals = stored.proposals.filter((entry) => {
    if (entry.proposal.machineId === coordinatorId) {
      proposalsChanged = true;
      affectedThreads.add(entry.threadId);
      return false;
    }
    return true;
  });

  if (!routinesChanged && !proposalsChanged) return stored;

  let revisions = stored.revisions;
  for (const threadId of affectedThreads) {
    revisions = bumpChatRevisionIfTracked(revisions, threadId);
  }
  return {
    ...stored,
    revisions,
    routines: routinesChanged ? routines : stored.routines,
    proposals: proposalsChanged ? proposals : stored.proposals,
  };
}

export function pruneRetiredRoutines(
  stored: StoredRoutines,
  retired: ReadonlySet<ThreadId>,
): StoredRoutines {
  if (retired.size === 0) return stored;
  const routines = stored.routines.filter((row) => !retired.has(row.threadId));
  const proposals = stored.proposals.filter((row) => !retired.has(row.threadId));
  const receipts = stored.receipts.filter((row) => !retired.has(row.threadId));
  const revisionEntries = Object.entries(stored.revisions).filter(
    ([threadId]) => !retired.has(threadId as ThreadId),
  );
  if (
    routines.length === stored.routines.length &&
    proposals.length === stored.proposals.length &&
    receipts.length === stored.receipts.length &&
    revisionEntries.length === Object.keys(stored.revisions).length
  ) {
    return stored;
  }
  return {
    ...stored,
    revisions: Object.fromEntries(revisionEntries) as StoredRoutines["revisions"],
    routines,
    proposals,
    receipts,
  };
}

export function markPendingDispatch(
  stored: StoredRoutines,
  threadId: ThreadId,
  routineId: string,
  intent: PendingDispatch,
): StoredRoutines {
  return {
    ...stored,
    routines: stored.routines.map((row) => {
      if (row.threadId !== threadId || row.id !== routineId) return row;
      // Clear activeTaskId once settled so crash recovery replays this intent without self-blocking.
      const { activeTaskId: _settled, ...rest } = row;
      return { ...rest, pendingDispatch: intent };
    }),
  };
}

export function completeRoutineRun(
  stored: StoredRoutines,
  threadId: ThreadId,
  routineId: string,
  update: {
    readonly run: PavraRoutineRun;
    readonly nextAt: IsoDateTime;
    readonly paused?: boolean;
    readonly machineName?: string;
    readonly activeTaskId?: string | null;
    readonly lastDispatchedRequestId?: string;
    readonly preservePendingDispatch?: boolean;
  },
): StoredRoutines {
  let matched = false;
  const routines = stored.routines.map((row): StoredRoutine => {
    if (row.threadId !== threadId || row.id !== routineId) return row;
    matched = true;
    const {
      pendingDispatch: existingPendingDispatch,
      activeTaskId: previousActiveTaskId,
      lastDispatchedRequestId: previousRequestId,
      ...base
    } = row;
    const activeTaskId =
      update.activeTaskId === undefined
        ? previousActiveTaskId
        : update.activeTaskId === null
          ? undefined
          : update.activeTaskId;
    const lastDispatchedRequestId = update.lastDispatchedRequestId ?? previousRequestId;
    const runs = [update.run, ...row.runs].slice(0, PAVRA_ROUTINE_LIMITS.runs);
    return {
      ...base,
      machineName: update.machineName ?? row.machineName,
      nextAt: update.nextAt,
      paused: update.paused ?? row.paused,
      runs,
      ...(update.preservePendingDispatch && existingPendingDispatch !== undefined
        ? { pendingDispatch: existingPendingDispatch }
        : {}),
      ...(activeTaskId !== undefined ? { activeTaskId } : {}),
      ...(lastDispatchedRequestId !== undefined ? { lastDispatchedRequestId } : {}),
    };
  });
  if (!matched) return stored;
  return {
    ...stored,
    revisions: bumpChatRevisionIfTracked(stored.revisions, threadId),
    routines,
  };
}
