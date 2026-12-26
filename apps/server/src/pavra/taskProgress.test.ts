import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  PavraTaskDetails,
  PavraTaskSummary,
  PavraWorkOverview,
  type PavraTaskStatus,
} from "@t3tools/contracts/pavraAssistant";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { createMachineContactTracker, projectPersonalReportPage } from "./machineWork.ts";
import {
  type Inbox,
  type Ledger,
  type Outbox,
  pruneCoordinatorLocalTasks,
  taskKey,
  withTaskTransition,
} from "./taskLedger.ts";
import {
  projectPersonalDetails,
  projectPersonalSummaries,
  projectSupervisorDetails,
  projectSupervisorSummaries,
  sameTaskSummaries,
} from "./taskProgress.ts";

const decodeSummary = Schema.decodeUnknownSync(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownSync(PavraTaskDetails);
const decodeOverview = Schema.decodeUnknownSync(PavraWorkOverview);

const sparkId = taskKey("machine", "spark");
const macId = taskKey("machine", "mac");
const personalThread = ThreadId.make("pavra-assistant-main");
const otherPersonalThread = ThreadId.make("pavra-assistant-side-other");
const supervisorThread = ThreadId.make("pavra-supervisor-main");
const machineNames = new Map<string, string>([[macId, "Mac"]]);
const memberMachine = { id: macId, name: "Mac" } as const;

const ts = (second: number) => `2026-12-15T00:00:${String(second).padStart(2, "0")}.000Z`;

function makeOutbox(overrides: Partial<Outbox> & { readonly id: string }): Outbox {
  return {
    text: "Run build checks\nFull private prompt body",
    machineId: macId,
    status: "pending",
    assistant: personalThread,
    attempted: false,
    returned: false,
    ...overrides,
  };
}

function makeInbox(overrides: Partial<Inbox> & { readonly id: string }): Inbox {
  return {
    text: "Run build checks\nFull private prompt body",
    status: "received",
    supervisor: supervisorThread,
    notified: false,
    workers: [],
    ...overrides,
  };
}

it("suggests only the latest of three identical manual successes for one member and owner", () => {
  const reports = [1, 2, 3].map((i) =>
    makeOutbox({ id: taskKey(String(i)), status: "completed", updatedAt: ts(i) }),
  );
  const latest = reports[2]!;
  const candidates = (rows: readonly Outbox[]) =>
    projectPersonalSummaries(rows, personalThread, machineNames, new Set())
      .filter((item) => item.recurringCandidate)
      .map((item) => item.id);
  expect(candidates(reports)).toEqual([latest.id]);
  for (const patch of [
    { status: "failed" as const },
    { text: "Run build checks\nSomething else" },
    { machineId: sparkId },
    { assistant: otherPersonalThread },
    { routine: true as const },
  ])
    expect(candidates([...reports.slice(0, 2), { ...latest, ...patch }])).toEqual([]);
  expect(candidates([...reports, { ...latest, id: taskKey("scheduled"), routine: true }])).toEqual(
    [],
  );
});

describe("taskLedger transitions and taskProgress projections", () => {
  it("records only real status transitions oldest-to-newest, caps at 12, and never guesses legacy v1 history", () => {
    const id = taskKey("cap-test");
    let row = withTaskTransition(undefined, makeOutbox({ id, status: "pending" }), ts(0));
    expect(row.updatedAt).toBe(ts(0));
    expect(row.history).toEqual([{ status: "pending", at: ts(0) }]);

    // Delivery flags and duplicate-status updates never append history entries.
    row = withTaskTransition(row, { ...row, attempted: true });
    expect(row.updatedAt).toBe(ts(0));
    expect(row.history).toEqual([{ status: "pending", at: ts(0) }]);

    row = withTaskTransition(row, { ...row, result: "Partial output" }, ts(1));
    expect(row.updatedAt).toBe(ts(1));
    expect(row.history).toEqual([{ status: "pending", at: ts(0) }]);

    // 14 distinct transitions after initial pending (15 total) keep the 12 newest in chronological order.
    const transitions: readonly PavraTaskStatus[] = [
      "received",
      "working",
      "waiting",
      "working",
      "waiting",
      "working",
      "waiting",
      "working",
      "waiting",
      "working",
      "waiting",
      "working",
      "cancelling",
      "completed",
    ];
    for (const [index, status] of transitions.entries()) {
      row = withTaskTransition(row, { ...row, status }, ts(index + 2));
    }
    expect(row.history).toHaveLength(PAVRA_TASK_HISTORY_MAX);
    expect(row.history).toEqual(
      transitions.slice(-PAVRA_TASK_HISTORY_MAX).map((status, index) => ({
        status,
        at: ts(index + 4),
      })),
    );
    expect(row.updatedAt).toBe(ts(15));

    // Legacy v1 row without history keeps history omitted across flag/same-status writes and
    // records only the new transition once status actually changes.
    const legacyId = taskKey("legacy-v1");
    const legacyRow = makeOutbox({ id: legacyId, status: "working", updatedAt: ts(1) });
    const afterFlag = withTaskTransition(legacyRow, { ...legacyRow, attempted: true });
    expect("history" in afterFlag).toBe(false);
    expect(afterFlag.updatedAt).toBe(ts(1));

    const afterSameStatus = withTaskTransition(legacyRow, { ...legacyRow, result: "Note" }, ts(2));
    expect("history" in afterSameStatus).toBe(false);
    expect(afterSameStatus.updatedAt).toBe(ts(2));

    const afterRealChange = withTaskTransition(
      legacyRow,
      { ...legacyRow, status: "completed", result: "Done" },
      ts(3),
    );
    expect(afterRealChange.history).toEqual([{ status: "completed", at: ts(3) }]);
    expect(afterRealChange.updatedAt).toBe(ts(3));
  });

  it("projects bounded status/time history only, enforces caller and 8-terminal summary limits, and exposes full metadata in details", () => {
    const completedRows = Array.from({ length: 10 }, (_, index) =>
      makeOutbox({
        id: taskKey("done", String(index)),
        status: "completed",
        attempted: true,
        returned: true,
        result: `Finished ${index}`,
        updatedAt: ts(index + 1),
        history: [
          { status: "pending", at: ts(index) },
          { status: "completed", at: ts(index + 1) },
        ],
      }),
    );
    const foreignRow = makeOutbox({
      id: taskKey("foreign"),
      assistant: otherPersonalThread,
      status: "working",
      updatedAt: ts(50),
      history: [{ status: "working", at: ts(50) }],
    });
    const summaries = projectPersonalSummaries(
      [...completedRows, foreignRow],
      personalThread,
      machineNames,
      new Set(),
    );

    // Default subscribed list stays capped at 8 recent terminal tasks and excludes other callers.
    expect(summaries).toHaveLength(8);
    expect(summaries.map((item) => item.id)).toEqual(
      completedRows
        .slice(2)
        .reverse()
        .map((row) => row.id),
    );
    for (const summary of summaries) {
      decodeSummary(summary);
      expect("text" in summary).toBe(false);
      expect("result" in summary).toBe(false);
      expect("workers" in summary).toBe(false);
      expect("projectId" in summary).toBe(false);
      for (const point of summary.history ?? []) {
        expect(Object.keys(point).sort()).toEqual(["at", "status"]);
      }
    }

    // Evicted older terminal task still renders machineId, machineName, status, updatedAt, and history via details.
    const evicted = completedRows[0]!;
    const personalDetails = decodeDetails(projectPersonalDetails(evicted, machineNames));
    expect(personalDetails).toEqual({
      id: evicted.id,
      machineId: macId,
      machineName: "Mac",
      status: "completed",
      updatedAt: ts(1),
      history: [
        { status: "pending", at: ts(0) },
        { status: "completed", at: ts(1) },
      ],
      text: evicted.text,
      result: "Finished 0",
      workers: [],
    });

    // Unlinked machine and legacy v1 row preserve machineId, omit unknown history, and return null metadata cleanly.
    const removedHostId = taskKey("removed-host");
    const unlinkedLegacy = makeOutbox({
      id: taskKey("unlinked-legacy"),
      machineId: removedHostId,
      status: "failed",
      result: "Lost host",
    });
    const unlinkedDetails = decodeDetails(projectPersonalDetails(unlinkedLegacy, machineNames));
    expect(unlinkedDetails).toEqual({
      id: unlinkedLegacy.id,
      machineId: removedHostId,
      machineName: null,
      status: "failed",
      updatedAt: null,
      text: unlinkedLegacy.text,
      result: "Lost host",
      workers: [],
    });
    expect("history" in unlinkedDetails).toBe(false);

    // Supervisor summaries and details stay scoped to the member machine and project only authorized worker links in details.
    const workerThread = ThreadId.make("pavra-worker-" + taskKey("sup", "w1"));
    const inboxRow = makeInbox({
      id: taskKey("sup-1"),
      status: "working",
      notified: true,
      updatedAt: ts(10),
      history: [
        { status: "received", at: ts(8) },
        { status: "working", at: ts(10) },
      ],
      workers: [
        {
          request: taskKey("sup", "w1"),
          threadId: workerThread,
          projectId: ProjectId.make("proj-1"),
          text: "Secret local project step",
          started: true,
          returned: false,
        },
      ],
    });
    const supSummaries = projectSupervisorSummaries([inboxRow], supervisorThread, memberMachine);
    expect(supSummaries).toHaveLength(1);
    expect("workers" in supSummaries[0]!).toBe(false);
    expect(supSummaries[0]!.history).toEqual([
      { status: "received", at: ts(8) },
      { status: "working", at: ts(10) },
    ]);

    const supDetails = decodeDetails(
      projectSupervisorDetails(inboxRow, memberMachine, [
        { threadId: workerThread, title: "Worker" },
      ]),
    );
    expect(supDetails).toEqual({
      id: inboxRow.id,
      machineName: "Mac",
      status: "working",
      updatedAt: ts(10),
      history: [
        { status: "received", at: ts(8) },
        { status: "working", at: ts(10) },
      ],
      text: inboxRow.text,
      result: null,
      workers: [{ threadId: workerThread, title: "Worker" }],
    });
    expect("machineId" in supDetails).toBe(false);
  });

  it("deduplicates task summaries across history presence, length, status, and timestamp changes", () => {
    const id = taskKey("dedupe-1");
    const legacy = projectPersonalSummaries(
      [makeOutbox({ id, status: "working" })],
      personalThread,
      machineNames,
      new Set(),
    );
    const legacyCopy = projectPersonalSummaries(
      [makeOutbox({ id, status: "working" })],
      personalThread,
      machineNames,
      new Set(),
    );
    const withOne = projectPersonalSummaries(
      [makeOutbox({ id, status: "working", history: [{ status: "working", at: ts(1) }] })],
      personalThread,
      machineNames,
      new Set(),
    );
    const withOneCopy = projectPersonalSummaries(
      [makeOutbox({ id, status: "working", history: [{ status: "working", at: ts(1) }] })],
      personalThread,
      machineNames,
      new Set(),
    );
    const withDifferentTime = projectPersonalSummaries(
      [makeOutbox({ id, status: "working", history: [{ status: "working", at: ts(2) }] })],
      personalThread,
      machineNames,
      new Set(),
    );
    const withDifferentStatus = projectPersonalSummaries(
      [makeOutbox({ id, status: "working", history: [{ status: "received", at: ts(1) }] })],
      personalThread,
      machineNames,
      new Set(),
    );
    const withTwo = projectPersonalSummaries(
      [
        makeOutbox({
          id,
          status: "working",
          history: [
            { status: "pending", at: ts(0) },
            { status: "working", at: ts(1) },
          ],
        }),
      ],
      personalThread,
      machineNames,
      new Set(),
    );

    expect(sameTaskSummaries(legacy, legacyCopy)).toBe(true);
    expect(sameTaskSummaries(withOne, withOneCopy)).toBe(true);
    expect(sameTaskSummaries(legacy, withOne)).toBe(false);
    expect(sameTaskSummaries(withOne, withDifferentTime)).toBe(false);
    expect(sameTaskSummaries(withOne, withDifferentStatus)).toBe(false);
    expect(sameTaskSummaries(withOne, withTwo)).toBe(false);
  });

  it("tracks per-conversation machine contacts without leaking secrets or cross-chat state", () => {
    const miniId = taskKey("machine", "mini");
    const network = {
      id: sparkId,
      name: "Spark",
      members: [
        {
          id: macId,
          name: "Mac",
          origin: "https://mac.pavra.invalid",
          token: "f".repeat(64),
          endpoint: {
            origin: "https://mac.pavra.invalid",
            relayUrl: "wss://relay.example",
            connectUrl: "wss://relay.example/host",
            publicKey: new Uint8Array(32),
          },
        },
        {
          id: miniId,
          name: "Mini",
          origin: "https://mini.pavra.invalid",
          token: "e".repeat(64),
          endpoint: {
            origin: "https://mini.pavra.invalid",
            relayUrl: "wss://relay.example",
            connectUrl: "wss://relay.example/host",
            publicKey: new Uint8Array(32),
          },
        },
      ],
    };

    const tracker = createMachineContactTracker();
    expect(tracker.snapshot(personalThread, { members: [] })).toEqual([]);
    const initialMain = tracker.snapshot(personalThread, network);
    expect(initialMain).toEqual([
      { id: sparkId, name: "Spark", state: "local", lastContactAt: null },
      { id: macId, name: "Mac", state: "unknown", lastContactAt: null },
      { id: miniId, name: "Mini", state: "unknown", lastContactAt: null },
    ]);
    for (const machine of initialMain) {
      expect(Object.keys(machine).sort()).toEqual(["id", "lastContactAt", "name", "state"]);
    }

    // Failure before first contact stays null; success records lastContactAt; later failure preserves it.
    tracker.recordFailure(personalThread, miniId);
    tracker.recordSuccess(personalThread, macId, ts(10));
    expect(tracker.snapshot(personalThread, network)).toEqual([
      { id: sparkId, name: "Spark", state: "local", lastContactAt: null },
      { id: macId, name: "Mac", state: "contacted", lastContactAt: ts(10) },
      { id: miniId, name: "Mini", state: "unreachable", lastContactAt: null },
    ]);

    // Other conversations never inherit contact state.
    expect(tracker.snapshot(otherPersonalThread, network)).toEqual([
      { id: sparkId, name: "Spark", state: "local", lastContactAt: null },
      { id: macId, name: "Mac", state: "unknown", lastContactAt: null },
      { id: miniId, name: "Mini", state: "unknown", lastContactAt: null },
    ]);

    tracker.recordFailure(personalThread, macId);
    tracker.recordFailure(personalThread, macId);
    expect(tracker.snapshot(personalThread, network)[1]).toEqual({
      id: macId,
      name: "Mac",
      state: "unreachable",
      lastContactAt: ts(10),
    });

    tracker.recordSuccess(personalThread, macId, ts(25));
    expect(tracker.snapshot(personalThread, network)[1]).toEqual({
      id: macId,
      name: "Mac",
      state: "contacted",
      lastContactAt: ts(25),
    });

    // Retiring personalThread clears its memory while leaving otherPersonalThread intact.
    tracker.recordSuccess(otherPersonalThread, miniId, ts(30));
    tracker.retire(new Set([personalThread]));
    expect(tracker.snapshot(personalThread, network)[1]).toEqual({
      id: macId,
      name: "Mac",
      state: "unknown",
      lastContactAt: null,
    });
    expect(tracker.snapshot(otherPersonalThread, network)[2]).toEqual({
      id: miniId,
      name: "Mini",
      state: "contacted",
      lastContactAt: ts(30),
    });
  });

  it("paginates settled personal reports 24 per page with stable tie-breaking, v1 support, and cursor isolation", () => {
    const legacyRows: Outbox[] = Array.from({ length: 27 }, (_, index) =>
      makeOutbox({
        id: taskKey("legacy-report", String(index)),
        status: "completed",
        attempted: true,
        returned: true,
        result: `Legacy output ${index}\nPrivate second line`,
      }),
    );
    const tiedA = makeOutbox({
      id: taskKey("tied-a"),
      status: "completed",
      attempted: true,
      returned: true,
      result: "Tied A",
      updatedAt: "2026-12-15T00:00:10.000Z",
    });
    const tiedB = makeOutbox({
      id: taskKey("tied-b"),
      status: "failed",
      attempted: true,
      returned: true,
      result: "Tied B",
      updatedAt: "2026-12-15T08:00:10.000+08:00",
    });
    const newestRows: Outbox[] = Array.from({ length: 22 }, (_, index) =>
      makeOutbox({
        id: taskKey("timed-report", String(index)),
        status: index % 4 === 0 ? "failed" : "completed",
        attempted: true,
        returned: true,
        result: `Timed output ${index}\nHidden detail`,
        updatedAt: ts(20 + index),
      }),
    );
    const excludedRows: Outbox[] = [
      makeOutbox({
        id: taskKey("active-with-partial"),
        status: "working",
        attempted: true,
        returned: false,
        result: "Partial note",
        updatedAt: ts(59),
      }),
      makeOutbox({
        id: taskKey("cancelled-no-result"),
        status: "cancelled",
        attempted: true,
        returned: true,
        updatedAt: ts(58),
      }),
      makeOutbox({
        id: taskKey("blank-result"),
        status: "completed",
        attempted: true,
        returned: true,
        result: "   \n  ",
        updatedAt: ts(57),
      }),
      makeOutbox({
        id: taskKey("foreign-chat-report"),
        assistant: otherPersonalThread,
        status: "completed",
        attempted: true,
        returned: true,
        result: "Other chat report",
        updatedAt: ts(56),
      }),
    ];

    const outbox: Outbox[] = [...legacyRows, tiedA, tiedB, ...newestRows, ...excludedRows];
    const expectedOrder = [
      ...newestRows.slice().reverse(),
      tiedB,
      tiedA,
      ...legacyRows.slice().reverse(),
    ].map((row) => row.id);
    expect(expectedOrder).toHaveLength(51);

    const page1 = projectPersonalReportPage(outbox, personalThread, machineNames);
    expect(page1).not.toBeNull();
    expect(page1!.reports).toHaveLength(PAVRA_WORK_REPORTS_PAGE_SIZE);
    expect(page1!.reports.map((item) => item.id)).toEqual(expectedOrder.slice(0, 24));
    expect(page1!.nextBeforeTaskId).toBe(expectedOrder[23]);

    // Prepending a newer report before fetching page 2 neither duplicates nor skips items.
    const newlyArrived = makeOutbox({
      id: taskKey("new-arrival"),
      status: "completed",
      attempted: true,
      returned: true,
      result: "Arrived mid-scroll",
      updatedAt: "2026-12-15T00:02:00.000Z",
    });
    const outboxWithNew = [...outbox, newlyArrived];

    const page2 = projectPersonalReportPage(
      outboxWithNew,
      personalThread,
      machineNames,
      page1!.nextBeforeTaskId!,
    );
    expect(page2).not.toBeNull();
    expect(page2!.reports).toHaveLength(PAVRA_WORK_REPORTS_PAGE_SIZE);
    expect(page2!.reports.map((item) => item.id)).toEqual(expectedOrder.slice(24, 48));
    expect(page2!.nextBeforeTaskId).toBe(expectedOrder[47]);

    const page3 = projectPersonalReportPage(
      outboxWithNew,
      personalThread,
      machineNames,
      page2!.nextBeforeTaskId!,
    );
    expect(page3).not.toBeNull();
    expect(page3!.reports).toHaveLength(3);
    expect(page3!.reports.map((item) => item.id)).toEqual(expectedOrder.slice(48));
    expect(page3!.nextBeforeTaskId).toBeNull();
    expect(page3!.reports.every((item) => item.updatedAt === null)).toBe(true);

    // Every projected page decodes cleanly as PavraWorkOverview and strips full payloads.
    const overview = decodeOverview({
      threadId: personalThread,
      machines: [{ id: macId, name: "Mac", state: "contacted", lastContactAt: ts(10) }],
      reports: page1!.reports,
      nextBeforeTaskId: page1!.nextBeforeTaskId,
    });
    for (const report of overview.reports) {
      expect(report.reportPreview).toBeDefined();
      expect(report.unreachable).toBe(false);
      expect("text" in report).toBe(false);
      expect("result" in report).toBe(false);
      expect("workers" in report).toBe(false);
    }

    // Exact multiple of 24 ends cleanly with nextBeforeTaskId = null.
    const exact24 = projectPersonalReportPage(
      legacyRows.slice(0, 24),
      personalThread,
      machineNames,
    );
    expect(exact24?.reports).toHaveLength(24);
    expect(exact24?.nextBeforeTaskId).toBeNull();

    // Cursor at the final report returns an empty tail with null cursor.
    const tail = projectPersonalReportPage(
      outboxWithNew,
      personalThread,
      machineNames,
      expectedOrder.at(-1)!,
    );
    expect(tail).toEqual({ reports: [], nextBeforeTaskId: null });

    // Foreign, non-report, unknown, and empty cursors are rejected.
    for (const invalidCursor of [
      "",
      taskKey("unknown"),
      taskKey("active-with-partial"),
      taskKey("cancelled-no-result"),
      taskKey("blank-result"),
      taskKey("foreign-chat-report"),
    ]) {
      expect(
        projectPersonalReportPage(outboxWithNew, personalThread, machineNames, invalidCursor),
      ).toBeNull();
    }
  });

  it("projects deliveryCount on summaries, bounded deliveries on details, and deduplicates summary changes without leaking sources", () => {
    const id = taskKey("delivery-proj");
    const deliveries = [
      {
        id: taskKey("d1"),
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        sha256: taskKey("h1"),
      },
      {
        id: taskKey("d2"),
        name: "pavra-arm64.apk",
        mimeType: "application/vnd.android.package-archive",
        sizeBytes: 1_048_576,
        sha256: taskKey("h2"),
      },
    ];
    const withoutFiles = makeOutbox({
      id,
      status: "completed",
      attempted: true,
      returned: true,
      result: "Done",
      updatedAt: ts(10),
    });
    const withFiles = makeOutbox({
      id,
      status: "completed",
      attempted: true,
      returned: true,
      result: "Done",
      deliveries,
      updatedAt: ts(10),
    });
    const sumNone = projectPersonalSummaries(
      [withoutFiles],
      personalThread,
      machineNames,
      new Set(),
    );
    const sumWith = projectPersonalSummaries([withFiles], personalThread, machineNames, new Set());
    expect("deliveryCount" in sumNone[0]!).toBe(false);
    expect(sumWith[0]!.deliveryCount).toBe(2);
    expect("deliveries" in sumWith[0]!).toBe(false);
    expect(JSON.stringify(sumWith[0]!)).not.toContain("report.pdf");
    expect(sameTaskSummaries(sumNone, sumWith)).toBe(false);
    expect(sameTaskSummaries(sumWith, [...sumWith])).toBe(true);

    const personalDetails = decodeDetails(projectPersonalDetails(withFiles, machineNames));
    expect(personalDetails.machineId).toBe(macId);
    expect(personalDetails.deliveries).toEqual(deliveries);
    expect("deliveries" in decodeDetails(projectPersonalDetails(withoutFiles, machineNames))).toBe(
      false,
    );

    const inboxWithSource = makeInbox({
      id,
      status: "completed",
      notified: true,
      result: "Done",
      deliveries,
      deliverySources: [
        {
          id: deliveries[0]!.id,
          workerRequest: taskKey("w-req"),
          kind: "output",
          dev: "1",
          ino: "2",
          mtimeNs: "3",
          ctimeNs: "4",
        },
      ],
      updatedAt: ts(10),
    });
    const supSummary = projectSupervisorSummaries(
      [inboxWithSource],
      supervisorThread,
      memberMachine,
    );
    expect(supSummary[0]!.deliveryCount).toBe(2);
    expect(JSON.stringify(supSummary[0]!)).not.toContain("deliverySources");
    const supDetails = decodeDetails(projectSupervisorDetails(inboxWithSource, memberMachine, []));
    expect(supDetails.deliveries).toEqual(deliveries);
    expect("deliverySources" in supDetails).toBe(false);
  });

  it("prunes only legacy coordinator-local supervisor inbox rows while keeping direct coordinator and member outbox tasks intact", () => {
    const removedMemberId = taskKey("machine", "removed");
    const localOutboxRow = makeOutbox({
      id: taskKey("local-direct-outbox"),
      machineId: sparkId,
      status: "working",
      direct: true,
      workerName: "spark-worker",
    });
    const memberRow = makeOutbox({
      id: taskKey("member-row"),
      machineId: macId,
      status: "completed",
      attempted: true,
      returned: true,
      result: "Mac result",
      updatedAt: ts(5),
      history: [{ status: "completed", at: ts(5) }],
    });
    const unlinkedRow = makeOutbox({
      id: taskKey("unlinked-row"),
      machineId: removedMemberId,
      status: "completed",
      attempted: true,
      returned: true,
      result: "Old member result",
    });
    const cleanLedger: Ledger = {
      version: 1,
      machineId: sparkId,
      inbox: [],
      outbox: [localOutboxRow, memberRow, unlinkedRow],
    };
    expect(pruneCoordinatorLocalTasks(cleanLedger)).toBe(cleanLedger);

    const dirtyLedger: Ledger = {
      version: 1,
      machineId: sparkId,
      inbox: [makeInbox({ id: taskKey("stale-local-inbox"), status: "working" })],
      outbox: [localOutboxRow, memberRow, unlinkedRow],
    };
    const pruned = pruneCoordinatorLocalTasks(dirtyLedger);
    expect(pruned).not.toBe(dirtyLedger);
    expect(pruned).toEqual(cleanLedger);
  });
});
