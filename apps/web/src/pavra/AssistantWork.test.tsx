import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_ROUTINE_LIMITS,
  PAVRA_ROUTINE_TEXT_MAX,
  type PavraRoutine,
  type PavraRoutineProposal,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/i18n/initializeI18n";
import {
  buildDispatchTaskInput,
  buildRoutineSaveChange,
  createWorkComposeForm,
  evaluateRoutineProposal,
  keyedRoutineRuns,
  proposalSignature,
  resolveDispatchRequestId,
  resolveInitialWorkRoute,
  resolveRoutinesSnapshot,
  resolveValidMachine,
  routineSignature,
  sortRoutines,
  validateWorkComposeForm,
  type PavraWorkMachine,
} from "./AssistantRoutineModel";
import {
  RoutineDetailView,
  RoutineProposalReviewView,
  RoutineReviewStepView,
} from "./AssistantRoutineViews";
import { AssistantWorkDialog } from "./AssistantWork";

const ENV_ID = EnvironmentId.make("env-pavra");
const THREAD_A = ThreadId.make("pavra-assistant-main");
const THREAD_B = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const MACHINE_A = "a".repeat(64);
const MACHINE_B = "b".repeat(64);
const UNKNOWN_MACHINE = "f".repeat(64);
const PROPOSAL_ID = "c".repeat(64);
const TASK_ID = "d".repeat(64);
const ROUTINE_ID_1 = "11111111-1111-4111-8111-111111111111";
const ROUTINE_ID_2 = "22222222-2222-4222-8222-222222222222";
const NOW_MS = Date.parse("2026-12-15T10:00:00.000Z");
const FUTURE_ISO = "2026-12-16T01:00:00.000Z";
const PAST_ISO = "2026-12-15T09:00:00.000Z";

const MACHINES: readonly PavraWorkMachine[] = [
  { id: MACHINE_A, name: "Spark", state: "local", lastContactAt: PAST_ISO },
  { id: MACHINE_B, name: "MacBook", state: "contacted", lastContactAt: PAST_ISO },
];

function makeRoutine(overrides: Partial<PavraRoutine> = {}): PavraRoutine {
  return {
    id: ROUTINE_ID_1,
    machineId: MACHINE_B,
    machineName: "MacBook",
    text: "Run nightly lint and summarize failures.",
    schedule: {
      startAt: FUTURE_ISO,
      timeZone: "Asia/Shanghai",
      repeat: "daily",
    },
    nextAt: FUTURE_ISO,
    paused: false,
    runs: [
      { at: "2026-12-14T01:00:00.000Z", taskId: TASK_ID, outcome: "submitted" },
      { at: "2026-12-15T01:00:00.000Z", taskId: null, outcome: "skipped" },
    ],
    ...overrides,
  };
}

function makeProposal(overrides: Partial<PavraRoutineProposal> = {}): PavraRoutineProposal {
  return {
    id: PROPOSAL_ID,
    machineId: MACHINE_B,
    machineName: "MacBook",
    text: "Check release checklist every Monday.",
    schedule: {
      startAt: FUTURE_ISO,
      timeZone: "Asia/Shanghai",
      repeat: "weekly",
    },
    createdAt: PAST_ISO,
    ...overrides,
  };
}

function makeSnapshot(
  threadId: ThreadId,
  revision: number,
  overrides: Partial<PavraRoutinesSnapshot> = {},
): PavraRoutinesSnapshot {
  return {
    threadId,
    revision,
    items: [makeRoutine()],
    proposals: [makeProposal()],
    ...overrides,
  };
}

function makeWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 1,
    mainThreadId: THREAD_A,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [],
    goals: [],
    saved: [],
  };
}

function makeSession(overrides: Partial<AssistantSession> = {}): AssistantSession {
  return {
    threadRef: scopeThreadRef(ENV_ID, THREAD_A),
    tasksSupported: true,
    routinesSupported: true,
    openWork: vi.fn(),
    workspace: makeWorkspace(),
    save: vi.fn(async () => true),
    edit: vi.fn(),
    openSpace: vi.fn(),
    openChat: vi.fn(),
    openSource: vi.fn(),
    discuss: vi.fn(),
    ...overrides,
  };
}

describe("routines snapshot reconciliation and routing", () => {
  it("isolates snapshots by threadId and bridges newer returned revisions until stream catches up", () => {
    const streamV1 = makeSnapshot(THREAD_A, 1);
    const returnedV2 = makeSnapshot(THREAD_A, 2, { proposals: [] });
    const streamV2 = makeSnapshot(THREAD_A, 2, { proposals: [] });
    const streamV3 = makeSnapshot(THREAD_A, 3);
    const otherThread = makeSnapshot(THREAD_B, 5);

    expect(resolveRoutinesSnapshot(streamV1, returnedV2, THREAD_A)).toBe(returnedV2);
    expect(resolveRoutinesSnapshot(streamV2, returnedV2, THREAD_A)).toBe(streamV2);
    expect(resolveRoutinesSnapshot(streamV3, returnedV2, THREAD_A)).toBe(streamV3);

    // Never leak another thread's snapshot or serve returned state over a missing/mismatched stream.
    expect(resolveRoutinesSnapshot(otherThread, returnedV2, THREAD_A)).toBeNull();
    expect(resolveRoutinesSnapshot(null, returnedV2, THREAD_A)).toBeNull();
    expect(resolveRoutinesSnapshot(streamV1, otherThread, THREAD_A)).toBe(streamV1);
  });

  it("routes null and structured drafts into list, proposal review, detail, or compose modes", () => {
    expect(resolveInitialWorkRoute(null)).toEqual({ kind: "list" });
    expect(resolveInitialWorkRoute({ text: "", proposalId: PROPOSAL_ID })).toEqual({
      kind: "proposal",
      proposalId: PROPOSAL_ID,
    });
    expect(resolveInitialWorkRoute({ text: "", routineId: ROUTINE_ID_1 })).toEqual({
      kind: "routine",
      routineId: ROUTINE_ID_1,
    });
    expect(resolveInitialWorkRoute({ text: "Updated text", routineId: ROUTINE_ID_1 })).toEqual({
      kind: "compose",
      routineId: ROUTINE_ID_1,
      seed: { text: "Updated text", routineId: ROUTINE_ID_1 },
    });
    expect(resolveInitialWorkRoute({ text: "" })).toEqual({
      kind: "compose",
      routineId: null,
      seed: { text: "" },
    });
  });
});

describe("machine validation, form rules, and dispatch idempotency", () => {
  it("defaults new work to one-time without auto-selecting an unknown or missing machine", () => {
    const blank = createWorkComposeForm(NOW_MS, null, { text: "" });
    expect(blank.repeat).toBe("once");
    expect(blank.machineId).toBe("");
    expect(blank.goalId).toBeNull();
    expect(blank.reportMode).toBe("notify_changes");
    expect(resolveValidMachine(MACHINES, "")).toBeNull();
    // Bound local coordinator host ("local") is valid for routines alongside remote members.
    expect(resolveValidMachine(MACHINES, MACHINE_A)?.name).toBe("Spark");
    expect(resolveValidMachine(MACHINES, UNKNOWN_MACHINE)).toBeNull();
    expect(resolveValidMachine(MACHINES, MACHINE_B)?.name).toBe("MacBook");

    const invalidMachineCheck = validateWorkComposeForm(
      { ...blank, machineId: UNKNOWN_MACHINE, text: "Check build" },
      MACHINES,
      {
        isEditing: false,
        archived: false,
        canDispatch: true,
        canUpdate: true,
        conflict: false,
        overviewReady: true,
        overviewError: false,
        hasSnapshot: true,
        itemsCount: 0,
        nowMs: NOW_MS,
      },
    );
    expect(invalidMachineCheck.validMachine).toBeNull();
    expect(invalidMachineCheck.unknownMachine).toBe(true);
    expect(invalidMachineCheck.canProceed).toBe(false);
  });

  it("enforces 2000-char limit, future schedule, archive/permission/conflict gates, and item limit", () => {
    const baseOptions = {
      isEditing: false,
      archived: false,
      canDispatch: true,
      canUpdate: true,
      conflict: false,
      overviewReady: true,
      overviewError: false,
      hasSnapshot: true,
      itemsCount: 1,
      nowMs: NOW_MS,
    };
    const validRecurring = {
      machineId: MACHINE_B,
      text: "Check status",
      repeat: "daily" as const,
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" as const },
      goalId: null,
      reportMode: "notify_changes" as const,
    };

    expect(validateWorkComposeForm(validRecurring, MACHINES, baseOptions).canProceed).toBe(true);
    // Local coordinator machine is also valid for recurring routines.
    expect(
      validateWorkComposeForm({ ...validRecurring, machineId: MACHINE_A }, MACHINES, baseOptions)
        .canProceed,
    ).toBe(true);
    expect(
      validateWorkComposeForm(
        { ...validRecurring, text: "x".repeat(PAVRA_ROUTINE_TEXT_MAX) },
        MACHINES,
        baseOptions,
      ).canProceed,
    ).toBe(true);
    expect(
      validateWorkComposeForm(
        { ...validRecurring, text: "x".repeat(PAVRA_ROUTINE_TEXT_MAX + 1) },
        MACHINES,
        baseOptions,
      ).canProceed,
    ).toBe(false);
    expect(
      validateWorkComposeForm(
        { ...validRecurring, schedule: { ...validRecurring.schedule, startAt: PAST_ISO } },
        MACHINES,
        baseOptions,
      ).canProceed,
    ).toBe(false);
    expect(
      validateWorkComposeForm(validRecurring, MACHINES, { ...baseOptions, archived: true })
        .canProceed,
    ).toBe(false);
    expect(
      validateWorkComposeForm(validRecurring, MACHINES, { ...baseOptions, canUpdate: false })
        .canProceed,
    ).toBe(false);
    expect(
      validateWorkComposeForm(validRecurring, MACHINES, { ...baseOptions, conflict: true })
        .canProceed,
    ).toBe(false);
    expect(
      validateWorkComposeForm(validRecurring, MACHINES, {
        ...baseOptions,
        itemsCount: PAVRA_ROUTINE_LIMITS.items,
      }).canProceed,
    ).toBe(false);
    // Editing an existing routine remains allowed even when the chat is at the 32-item limit.
    expect(
      validateWorkComposeForm(validRecurring, MACHINES, {
        ...baseOptions,
        isEditing: true,
        itemsCount: PAVRA_ROUTINE_LIMITS.items,
      }).canProceed,
    ).toBe(true);
  });

  it("preserves requestId for identical one-time retries and rotates it on any parameter change", () => {
    let seq = 0;
    const nextUuid = () => `00000000-0000-4000-8000-00000000000${++seq}`;

    const first = resolveDispatchRequestId(
      null,
      { threadKey: "env:a", machineId: MACHINE_B, text: "  Run tests  " },
      nextUuid,
    );
    const retry = resolveDispatchRequestId(
      first,
      { threadKey: "env:a", machineId: MACHINE_B, text: "Run tests" },
      nextUuid,
    );
    expect(retry.requestId).toBe(first.requestId);

    const changedText = resolveDispatchRequestId(
      retry,
      { threadKey: "env:a", machineId: MACHINE_B, text: "Run lint" },
      nextUuid,
    );
    expect(changedText.requestId).not.toBe(first.requestId);

    const changedMachine = resolveDispatchRequestId(
      changedText,
      { threadKey: "env:a", machineId: MACHINE_A, text: "Run lint" },
      nextUuid,
    );
    expect(changedMachine.requestId).not.toBe(changedText.requestId);

    const changedThread = resolveDispatchRequestId(
      changedMachine,
      { threadKey: "env:b", machineId: MACHINE_A, text: "Run lint" },
      nextUuid,
    );
    expect(changedThread.requestId).not.toBe(changedMachine.requestId);

    expect(
      buildDispatchTaskInput(THREAD_A, first.requestId, {
        machineId: MACHINE_B,
        text: "  Run tests  ",
      }),
    ).toEqual({
      threadId: THREAD_A,
      requestId: first.requestId,
      machineId: MACHINE_B,
      text: "Run tests",
      confirmed: true,
    });

    expect(
      buildRoutineSaveChange(ROUTINE_ID_1, {
        machineId: MACHINE_B,
        text: "  Daily report  ",
        repeat: "daily",
        schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
        goalId: null,
        reportMode: "notify_changes",
      }),
    ).toEqual({
      action: "save",
      id: ROUTINE_ID_1,
      machineId: MACHINE_B,
      text: "Daily report",
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
      confirmed: true,
    });

    const GOAL_ID = "33333333-3333-4333-8333-333333333333";
    expect(
      buildRoutineSaveChange(ROUTINE_ID_1, {
        machineId: MACHINE_A,
        text: "Check local Spark health",
        repeat: "daily",
        schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
        goalId: GOAL_ID,
        reportMode: "always",
      }),
    ).toEqual({
      action: "save",
      id: ROUTINE_ID_1,
      machineId: MACHINE_A,
      text: "Check local Spark health",
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
      goalId: GOAL_ID,
      reportMode: "always",
      confirmed: true,
    });

    // Unlinking a previously linked goal and resetting reportMode back to default sends explicit values.
    expect(
      buildRoutineSaveChange(
        ROUTINE_ID_1,
        {
          machineId: MACHINE_A,
          text: "Check local Spark health",
          repeat: "daily",
          schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
          goalId: null,
          reportMode: "notify_changes",
        },
        makeRoutine({ goalId: GOAL_ID, reportMode: "silent" }),
      ),
    ).toEqual({
      action: "save",
      id: ROUTINE_ID_1,
      machineId: MACHINE_A,
      text: "Check local Spark health",
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
      goalId: null,
      reportMode: "notify_changes",
      confirmed: true,
    });

    // P1-8: v2.18.1 host (proactiveOutreachSupported: false) omits reportMode on the wire;
    // v2.16.0 host (museSupported: false, proactiveOutreachSupported: false) omits both goalId and reportMode!
    expect(
      buildRoutineSaveChange(
        ROUTINE_ID_1,
        {
          machineId: MACHINE_A,
          text: "Check local Spark health",
          repeat: "daily",
          schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
          goalId: GOAL_ID,
          reportMode: "failures_only",
        },
        null,
        { museSupported: true, proactiveOutreachSupported: false },
      ),
    ).toEqual({
      action: "save",
      id: ROUTINE_ID_1,
      machineId: MACHINE_A,
      text: "Check local Spark health",
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
      goalId: GOAL_ID,
      confirmed: true,
    });
    expect(
      buildRoutineSaveChange(
        ROUTINE_ID_1,
        {
          machineId: MACHINE_A,
          text: "Check local Spark health",
          repeat: "daily",
          schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
          goalId: GOAL_ID,
          reportMode: "failures_only",
        },
        makeRoutine({ goalId: GOAL_ID, reportMode: "silent" }),
        { museSupported: false, proactiveOutreachSupported: false },
      ),
    ).toEqual({
      action: "save",
      id: ROUTINE_ID_1,
      machineId: MACHINE_A,
      text: "Check local Spark health",
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" },
      confirmed: true,
    });
  });
});

describe("proposal evaluation, ordering, and concurrency signatures", () => {
  it("blocks invalid, expired, archived, conflicted, or unauthorized proposals while allowing dismiss when permitted", () => {
    const proposal = makeProposal();
    const base = {
      archived: false,
      canUpdate: true,
      conflict: false,
      overviewReady: true,
      overviewError: false,
      nowMs: NOW_MS,
      itemsCount: 0,
    };

    expect(evaluateRoutineProposal(proposal, MACHINES, base)).toMatchObject({
      blockReason: null,
      canAccept: true,
      canDismiss: true,
    });

    expect(
      evaluateRoutineProposal(
        makeProposal({ schedule: { ...proposal.schedule, startAt: PAST_ISO } }),
        MACHINES,
        base,
      ),
    ).toMatchObject({ blockReason: "expired", canAccept: false, canDismiss: true });

    expect(
      evaluateRoutineProposal(makeProposal({ machineId: UNKNOWN_MACHINE }), MACHINES, base),
    ).toMatchObject({ blockReason: "invalidMachine", canAccept: false, canDismiss: true });

    expect(evaluateRoutineProposal(proposal, MACHINES, { ...base, archived: true })).toMatchObject({
      blockReason: "archived",
      canAccept: false,
      canDismiss: true,
    });

    expect(evaluateRoutineProposal(proposal, MACHINES, { ...base, conflict: true })).toMatchObject({
      blockReason: "conflict",
      canAccept: false,
      canDismiss: true,
    });

    expect(
      evaluateRoutineProposal(proposal, MACHINES, { ...base, canUpdate: false }),
    ).toMatchObject({ blockReason: "permission", canAccept: false, canDismiss: false });

    expect(proposalSignature(proposal)).not.toBe(
      proposalSignature(makeProposal({ text: "Different text" })),
    );
    expect(routineSignature(makeRoutine())).not.toBe(
      routineSignature(makeRoutine({ paused: true })),
    );
  });

  it("sorts active routines before paused and assigns unique keys to duplicate run timestamps", () => {
    const paused = makeRoutine({
      id: ROUTINE_ID_1,
      paused: true,
      nextAt: "2026-12-16T00:00:00.000Z",
    });
    const active = makeRoutine({
      id: ROUTINE_ID_2,
      paused: false,
      nextAt: "2026-12-17T00:00:00.000Z",
    });
    expect(sortRoutines([paused, active]).map((item) => item.id)).toEqual([
      ROUTINE_ID_2,
      ROUTINE_ID_1,
    ]);

    const duplicateRuns = keyedRoutineRuns([
      { at: PAST_ISO, taskId: null, outcome: "failed" },
      { at: PAST_ISO, taskId: null, outcome: "failed" },
    ]);
    expect(new Set(duplicateRuns.map((entry) => entry.key)).size).toBe(2);
  });
});

describe("work dialog and review rendering", () => {
  it("gates AssistantWorkDialog on routinesSupported and renders safe plain-text review disclosures", () => {
    const unsupportedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantWorkDialog
          session={makeSession({ routinesSupported: false })}
          draft={null}
          onClose={vi.fn()}
        />
      </GTProvider>,
    );
    expect(unsupportedHtml).toBe("");

    const hostileText = "<script>alert(1)</script> Check MacBook disk space";
    const proposal = makeProposal({ text: hostileText });
    const evaluation = evaluateRoutineProposal(proposal, MACHINES, {
      archived: false,
      canUpdate: true,
      conflict: false,
      overviewReady: true,
      overviewError: false,
      nowMs: NOW_MS,
      itemsCount: 0,
    });
    const proposalHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <RoutineProposalReviewView
          proposal={proposal}
          proposalIndex={0}
          proposalCount={1}
          evaluation={evaluation}
          busy={false}
          actionError={false}
          locale="en-US"
          timestampFormat="24-hour"
          onStepProposal={vi.fn()}
          onReloadProposal={vi.fn()}
          onRetryOverview={vi.fn()}
        />
      </GTProvider>,
    );
    expect(proposalHtml).toContain("MacBook");
    expect(proposalHtml).toContain("Asia/Shanghai");
    expect(proposalHtml).toContain("agent quota");
    expect(proposalHtml).toContain("Reports return to this chat");
    expect(proposalHtml).toContain("Pause or stop at any time");
    expect(proposalHtml).not.toContain("<script>");
    expect(proposalHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const reviewForm = {
      machineId: MACHINE_B,
      text: "Run one-time diagnostics",
      repeat: "once" as const,
      schedule: { startAt: FUTURE_ISO, timeZone: "Asia/Shanghai", repeat: "daily" as const },
      goalId: null,
      reportMode: "notify_changes" as const,
    };
    const reviewValidation = validateWorkComposeForm(reviewForm, MACHINES, {
      isEditing: false,
      archived: false,
      canDispatch: true,
      canUpdate: true,
      conflict: false,
      overviewReady: true,
      overviewError: false,
      hasSnapshot: true,
      itemsCount: 0,
      nowMs: NOW_MS,
    });
    const reviewHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <RoutineReviewStepView
          form={reviewForm}
          validation={reviewValidation}
          archived={false}
          conflict={false}
          routineRemoved={false}
          busy={false}
          actionError={false}
          locale="en-US"
          onReloadRoutine={vi.fn()}
        />
      </GTProvider>,
    );
    expect(reviewHtml).toContain("Run once now");
    expect(reviewHtml).toContain("Run one-time diagnostics");
    expect(reviewHtml).toContain("MacBook");

    const detailHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <RoutineDetailView
          session={makeSession({ tasksSupported: true })}
          routine={makeRoutine()}
          liveMachine={MACHINES[1]!}
          overviewReady
          archived={false}
          canUpdate
          busy={false}
          actionError={false}
          locale="en-US"
          timestampFormat="24-hour"
          onEdit={vi.fn()}
          onPauseResume={vi.fn()}
          onStop={vi.fn(async () => true)}
          onOpenTask={vi.fn()}
        />
      </GTProvider>,
    );
    expect(detailHtml).toContain("Run history");
    expect(detailHtml).toContain("Sent to machine");
    expect(detailHtml).toContain("Skipped");
    expect(detailHtml).toContain("Show task");
  });
});
