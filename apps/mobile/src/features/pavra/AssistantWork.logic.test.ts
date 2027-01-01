import { EnvironmentId, ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ROUTINE_LIMITS,
  PAVRA_ROUTINE_TEXT_MAX,
  type PavraRoutine,
  type PavraRoutineProposal,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import { describe, expect, it } from "vite-plus/test";

import {
  applyRoutinePickerSelection,
  buildDispatchTaskInput,
  buildSaveRoutineChange,
  canResumeRoutine,
  createDefaultRoutineSchedule,
  createFormFromDraft,
  createFormFromRoutine,
  dispatchSignature,
  evaluateRoutineProposal,
  evaluateWorkForm,
  initialWorkView,
  isValidFutureRoutineSchedule,
  isRoutineMachineUnavailable,
  keyedRoutineRuns,
  latestRoutinesSnapshot,
  matchingRoutinesSnapshot,
  proposalSignature,
  resolveDispatchRequestId,
  sortRoutines,
  type WorkFormEvaluationContext,
  type WorkMachine,
} from "./AssistantWork.logic";

const ENV_1 = EnvironmentId.make("env-spark");
const ENV_2 = EnvironmentId.make("env-other");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const MACHINE_SPARK = "a".repeat(64);
const MACHINE_MAC = "b".repeat(64);
const MACHINE_STRANGER = "c".repeat(64);
const ROUTINE_1 = "11111111-1111-4111-8111-111111111111";
const ROUTINE_2 = "22222222-2222-4222-8222-222222222222";
const PROPOSAL_1 = "d".repeat(64);
const TASK_1 = "e".repeat(64);
const NOW_MS = Date.parse("2026-12-15T12:00:00.000Z");

const MACHINES: readonly WorkMachine[] = [
  { id: MACHINE_SPARK, name: "Spark", state: "local", lastContactAt: null },
  {
    id: MACHINE_MAC,
    name: "Mac",
    state: "contacted",
    lastContactAt: "2026-12-15T11:30:00.000Z" as IsoDateTime,
  },
];

function makeRoutine(overrides: Partial<PavraRoutine> = {}): PavraRoutine {
  return {
    id: ROUTINE_1,
    machineId: MACHINE_MAC,
    machineName: "Mac",
    text: "Check Android build status",
    schedule: {
      repeat: "daily",
      startAt: "2026-12-16T01:00:00.000Z" as IsoDateTime,
      timeZone: "Asia/Shanghai",
    },
    nextAt: "2026-12-16T01:00:00.000Z" as IsoDateTime,
    paused: false,
    runs: [],
    ...overrides,
  };
}

function makeProposal(overrides: Partial<PavraRoutineProposal> = {}): PavraRoutineProposal {
  return {
    id: PROPOSAL_1,
    machineId: MACHINE_MAC,
    machineName: "Mac",
    text: "Run nightly smoke test",
    schedule: {
      repeat: "weekly",
      startAt: "2026-12-16T02:00:00.000Z" as IsoDateTime,
      timeZone: "Asia/Shanghai",
    },
    createdAt: "2026-12-15T11:45:00.000Z" as IsoDateTime,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PavraRoutinesSnapshot> = {}): PavraRoutinesSnapshot {
  return {
    threadId: MAIN_THREAD,
    revision: 3,
    items: [makeRoutine()],
    proposals: [makeProposal()],
    ...overrides,
  };
}

function formContext(
  overrides: Partial<WorkFormEvaluationContext> = {},
): WorkFormEvaluationContext {
  return {
    archived: false,
    canDispatchTask: true,
    canUpdateRoutine: true,
    canReadOverview: true,
    overviewLoaded: true,
    overviewFailed: false,
    routinesLoaded: true,
    routinesFailed: false,
    machines: MACHINES,
    routines: [],
    nowMs: NOW_MS,
    ...overrides,
  };
}

describe("AssistantWork.logic", () => {
  it("allows both the bound local coordinator host and remote members while rejecting unknown machines", () => {
    expect(isRoutineMachineUnavailable(MACHINE_SPARK, true, MACHINES)).toBe(false);
    expect(isRoutineMachineUnavailable(MACHINE_MAC, true, MACHINES)).toBe(false);
    expect(isRoutineMachineUnavailable(MACHINE_STRANGER, true, MACHINES)).toBe(true);

    const localProposal = makeProposal({ machineId: MACHINE_SPARK, machineName: "Spark" });
    expect(
      evaluateRoutineProposal(localProposal, {
        archived: false,
        canUpdateRoutine: true,
        canReadOverview: true,
        overviewLoaded: true,
        overviewFailed: false,
        machines: MACHINES,
        routinesCount: 0,
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ canAccept: true, blockReason: null });

    const localForm = createFormFromDraft(
      {
        text: "Check local disk usage",
        machineId: MACHINE_SPARK,
        repeat: "daily",
        goalId: ROUTINE_2,
        reportMode: "failures_only",
      },
      NOW_MS,
      ROUTINE_1,
    );
    const localEval = evaluateWorkForm(localForm, formContext());
    expect(localEval.valid).toBe(true);
    expect(localEval.selectedMachine?.state).toBe("local");
    expect(buildSaveRoutineChange(localForm, localEval)).toEqual({
      action: "save",
      id: ROUTINE_1,
      machineId: MACHINE_SPARK,
      text: "Check local disk usage",
      schedule: localForm.schedule,
      goalId: ROUTINE_2,
      reportMode: "failures_only",
      confirmed: true,
    });
    // P1-8: Omit reportMode on older v2.18.1 hosts (proactiveOutreachSupported: false) and omit
    // both goalId and reportMode on v2.16.0 hosts (museSupported: false).
    expect(
      buildSaveRoutineChange(localForm, localEval, {
        museSupported: true,
        proactiveOutreachSupported: false,
      }),
    ).toEqual({
      action: "save",
      id: ROUTINE_1,
      machineId: MACHINE_SPARK,
      text: "Check local disk usage",
      schedule: localForm.schedule,
      goalId: ROUTINE_2,
      confirmed: true,
    });
    expect(
      buildSaveRoutineChange(localForm, localEval, {
        museSupported: false,
        proactiveOutreachSupported: false,
      }),
    ).toEqual({
      action: "save",
      id: ROUTINE_1,
      machineId: MACHINE_SPARK,
      text: "Check local disk usage",
      schedule: localForm.schedule,
      confirmed: true,
    });

    const pausedLocal = makeRoutine({ paused: true, machineId: MACHINE_SPARK });
    expect(
      canResumeRoutine(pausedLocal, {
        archived: false,
        canUpdateRoutine: true,
        overviewLoaded: true,
        machines: MACHINES,
      }),
    ).toBe(true);
  });
  it("isolates snapshots by threadId and prefers the fresher revision", () => {
    const main = makeSnapshot({ threadId: MAIN_THREAD, revision: 2 });
    const mainNewer = makeSnapshot({ threadId: MAIN_THREAD, revision: 3 });
    const side = makeSnapshot({ threadId: SIDE_THREAD, revision: 9 });

    expect(matchingRoutinesSnapshot(side, MAIN_THREAD)).toBeNull();
    expect(latestRoutinesSnapshot(main, mainNewer, MAIN_THREAD)?.revision).toBe(3);
    expect(latestRoutinesSnapshot(mainNewer, main, MAIN_THREAD)?.revision).toBe(3);
    expect(latestRoutinesSnapshot(side, main, MAIN_THREAD)?.threadId).toBe(MAIN_THREAD);
  });

  it("opens list when draft is null and enters direct review/detail/compose modes for drafts", () => {
    expect(initialWorkView(null, NOW_MS, ROUTINE_2)).toEqual({ kind: "list" });

    expect(initialWorkView({ text: "", proposalId: PROPOSAL_1 }, NOW_MS, ROUTINE_2)).toEqual({
      kind: "proposal",
      proposalId: PROPOSAL_1,
      openedDirectly: true,
    });

    expect(initialWorkView({ text: "", routineId: ROUTINE_1 }, NOW_MS, ROUTINE_2)).toEqual({
      kind: "detail",
      routineId: ROUTINE_1,
      openedDirectly: true,
    });

    const newManual = initialWorkView({ text: "" }, NOW_MS, ROUTINE_2);
    expect(newManual.kind).toBe("compose");
    if (newManual.kind === "compose") {
      expect(newManual.form.repeat).toBe("once");
      expect(newManual.form.machineId).toBeNull();
      expect(newManual.form.editingRoutineId).toBeNull();
    }
  });

  it("never auto-selects unfamiliar machines and enforces text, schedule, archive, permission, and limit guards", () => {
    const empty = createFormFromDraft({ text: "Deploy check" }, NOW_MS, ROUTINE_2);
    expect(empty.machineId).toBeNull();
    expect(evaluateWorkForm(empty, formContext())).toMatchObject({
      valid: false,
      blockReason: "machineMissing",
      selectedMachine: null,
    });

    const stranger = createFormFromDraft(
      { text: "Deploy check", machineId: MACHINE_STRANGER },
      NOW_MS,
      ROUTINE_2,
    );
    expect(evaluateWorkForm(stranger, formContext())).toMatchObject({
      valid: false,
      blockReason: "machineInvalid",
      selectedMachine: null,
    });

    const validOnce = createFormFromDraft(
      { text: "  Run checks  ", machineId: MACHINE_MAC },
      NOW_MS,
      ROUTINE_2,
    );
    const onceEval = evaluateWorkForm(validOnce, formContext());
    expect(onceEval).toMatchObject({
      valid: true,
      isRecurring: false,
      trimmedText: "Run checks",
    });
    expect(buildDispatchTaskInput(MAIN_THREAD, ROUTINE_2, onceEval)).toEqual({
      threadId: MAIN_THREAD,
      requestId: ROUTINE_2,
      machineId: MACHINE_MAC,
      text: "Run checks",
      confirmed: true,
    });

    const tooLong = { ...validOnce, text: "x".repeat(PAVRA_ROUTINE_TEXT_MAX + 1) };
    expect(evaluateWorkForm(tooLong, formContext()).blockReason).toBe("textTooLong");

    expect(evaluateWorkForm(validOnce, formContext({ archived: true })).blockReason).toBe(
      "archived",
    );
    expect(evaluateWorkForm(validOnce, formContext({ canDispatchTask: false })).blockReason).toBe(
      "noPermission",
    );

    const recurring = {
      ...validOnce,
      repeat: "daily" as const,
      schedule: createDefaultRoutineSchedule(NOW_MS),
    };
    expect(evaluateWorkForm(recurring, formContext({ canUpdateRoutine: false })).blockReason).toBe(
      "noPermission",
    );
    expect(evaluateWorkForm(recurring, formContext({ routinesLoaded: false })).blockReason).toBe(
      "routinesLoading",
    );
    expect(evaluateWorkForm(recurring, formContext({ routinesFailed: true })).blockReason).toBe(
      "routinesFailed",
    );
    expect(evaluateWorkForm(validOnce, formContext({ routinesFailed: true })).valid).toBe(true);

    const pastSchedule = {
      ...recurring,
      schedule: { ...recurring.schedule, startAt: "2026-12-15T11:59:59.000Z" as IsoDateTime },
    };
    expect(evaluateWorkForm(pastSchedule, formContext()).blockReason).toBe("invalidSchedule");

    const atLimit = Array.from({ length: PAVRA_ROUTINE_LIMITS.items }, (_, index) =>
      makeRoutine({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }),
    );
    expect(evaluateWorkForm(recurring, formContext({ routines: atLimit })).blockReason).toBe(
      "limitReached",
    );

    const saveEval = evaluateWorkForm(recurring, formContext());
    expect(buildSaveRoutineChange(recurring, saveEval)).toEqual({
      action: "save",
      id: ROUTINE_2,
      machineId: MACHINE_MAC,
      text: "Run checks",
      schedule: recurring.schedule,
      confirmed: true,
    });
  });

  it("detects edit conflicts and removals when another device updates a routine", () => {
    const original = makeRoutine();
    const editForm = createFormFromRoutine(original, NOW_MS);
    expect(evaluateWorkForm(editForm, formContext({ routines: [original] })).valid).toBe(true);

    const modified = makeRoutine({ text: "Changed on desktop" });
    expect(evaluateWorkForm(editForm, formContext({ routines: [modified] })).blockReason).toBe(
      "conflict",
    );

    expect(evaluateWorkForm(editForm, formContext({ routines: [] })).blockReason).toBe("removed");
  });

  it("blocks accepting expired, unbound, archived, conflicting, or unauthorized proposals while keeping dismiss available", () => {
    const proposal = makeProposal();
    const base = {
      archived: false,
      canUpdateRoutine: true,
      canReadOverview: true,
      overviewLoaded: true,
      overviewFailed: false,
      machines: MACHINES,
      routinesCount: 1,
      nowMs: NOW_MS,
    };

    expect(evaluateRoutineProposal(proposal, base)).toMatchObject({
      canAccept: true,
      canDismiss: true,
      blockReason: null,
    });

    expect(
      evaluateRoutineProposal(
        makeProposal({
          schedule: {
            repeat: "daily",
            startAt: "2026-12-15T11:00:00.000Z" as IsoDateTime,
            timeZone: "Asia/Shanghai",
          },
        }),
        base,
      ),
    ).toMatchObject({ canAccept: false, canDismiss: true, blockReason: "expired" });

    expect(
      evaluateRoutineProposal(makeProposal({ machineId: MACHINE_STRANGER }), base),
    ).toMatchObject({ canAccept: false, canDismiss: true, blockReason: "machineUnavailable" });

    expect(evaluateRoutineProposal(proposal, { ...base, archived: true })).toMatchObject({
      canAccept: false,
      canDismiss: true,
      blockReason: "archived",
    });

    expect(
      evaluateRoutineProposal(proposal, {
        ...base,
        baseSignature: proposalSignature(makeProposal({ text: "Different text" })),
      }),
    ).toMatchObject({ canAccept: false, canDismiss: true, blockReason: "conflict" });

    expect(
      evaluateRoutineProposal(proposal, {
        ...base,
        routinesCount: PAVRA_ROUTINE_LIMITS.items,
      }),
    ).toMatchObject({ canAccept: false, canDismiss: true, blockReason: "limitReached" });

    expect(evaluateRoutineProposal(proposal, { ...base, canUpdateRoutine: false })).toMatchObject({
      canAccept: false,
      canDismiss: false,
      blockReason: "noPermission",
    });
  });

  it("keeps the same requestId across identical one-shot retries and mints a new one when parameters change", () => {
    let counter = 0;
    const nextId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

    const firstSig = dispatchSignature(ENV_1, MAIN_THREAD, MACHINE_MAC, "Run tests");
    const first = resolveDispatchRequestId(null, firstSig, nextId);
    const retry = resolveDispatchRequestId(first, firstSig, nextId);
    expect(retry.requestId).toBe(first.requestId);
    expect(counter).toBe(1);

    const changedText = resolveDispatchRequestId(
      retry,
      dispatchSignature(ENV_1, MAIN_THREAD, MACHINE_MAC, "Run tests now"),
      nextId,
    );
    expect(changedText.requestId).not.toBe(first.requestId);

    const changedChat = resolveDispatchRequestId(
      changedText,
      dispatchSignature(ENV_1, SIDE_THREAD, MACHINE_MAC, "Run tests now"),
      nextId,
    );
    expect(changedChat.requestId).not.toBe(changedText.requestId);

    const changedEnv = resolveDispatchRequestId(
      changedChat,
      dispatchSignature(ENV_2, SIDE_THREAD, MACHINE_MAC, "Run tests now"),
      nextId,
    );
    expect(changedEnv.requestId).not.toBe(changedChat.requestId);
  });

  it("validates UTC millisecond schedules, picker updates, resume eligibility, routine sorting, and run keys", () => {
    const schedule = {
      repeat: "daily" as const,
      startAt: "2026-12-16T01:30:00.000Z" as IsoDateTime,
      timeZone: "Asia/Shanghai",
    };
    expect(isValidFutureRoutineSchedule(schedule, NOW_MS)).toBe(true);
    expect(
      isValidFutureRoutineSchedule(
        { ...schedule, startAt: "2026-12-16T01:30:00Z" as IsoDateTime },
        NOW_MS,
      ),
    ).toBe(false);
    expect(isValidFutureRoutineSchedule({ ...schedule, timeZone: "Mars/Phobos" }, NOW_MS)).toBe(
      false,
    );

    const picked = applyRoutinePickerSelection(schedule, "time", new Date(2026, 11, 16, 10, 45));
    expect(picked?.startAt).toBe("2026-12-16T02:45:00.000Z");

    const pausedBound = makeRoutine({ paused: true, machineId: MACHINE_MAC });
    const pausedUnbound = makeRoutine({ paused: true, machineId: MACHINE_STRANGER });
    expect(
      canResumeRoutine(pausedBound, {
        archived: false,
        canUpdateRoutine: true,
        overviewLoaded: true,
        machines: MACHINES,
      }),
    ).toBe(true);
    expect(
      canResumeRoutine(pausedUnbound, {
        archived: false,
        canUpdateRoutine: true,
        overviewLoaded: true,
        machines: MACHINES,
      }),
    ).toBe(false);
    expect(
      canResumeRoutine(pausedBound, {
        archived: true,
        canUpdateRoutine: true,
        overviewLoaded: true,
        machines: MACHINES,
      }),
    ).toBe(false);

    const sorted = sortRoutines([
      makeRoutine({
        id: ROUTINE_2,
        paused: true,
        nextAt: "2026-12-15T13:00:00.000Z" as IsoDateTime,
      }),
      makeRoutine({
        id: ROUTINE_1,
        paused: false,
        nextAt: "2026-12-16T09:00:00.000Z" as IsoDateTime,
      }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual([ROUTINE_1, ROUTINE_2]);

    const keys = keyedRoutineRuns([
      { at: "2026-12-15T10:00:00.000Z" as IsoDateTime, taskId: TASK_1, outcome: "submitted" },
      { at: "2026-12-15T10:00:00.000Z" as IsoDateTime, taskId: TASK_1, outcome: "submitted" },
      { at: "2026-12-15T09:00:00.000Z" as IsoDateTime, taskId: null, outcome: "skipped" },
    ]).map((entry) => entry.key);
    expect(new Set(keys).size).toBe(3);
  });
});
