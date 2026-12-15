import {
  PAVRA_TASK_HISTORY_MAX,
  PavraTaskDetails,
  PavraTaskSummary,
  ProjectId,
  ThreadId,
  type PavraTaskStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { type Inbox, type Outbox, taskKey, withTaskTransition } from "./taskLedger.ts";
import {
  projectPersonalDetails,
  projectPersonalSummaries,
  projectSupervisorDetails,
  projectSupervisorSummaries,
  sameTaskSummaries,
} from "./taskProgress.ts";

const decodeSummary = Schema.decodeUnknownSync(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownSync(PavraTaskDetails);

const sparkId = taskKey("machine", "spark");
const macId = taskKey("machine", "mac");
const personalThread = ThreadId.make("pavra-assistant-main");
const otherPersonalThread = ThreadId.make("pavra-assistant-side-other");
const supervisorThread = ThreadId.make("pavra-supervisor-main");
const machineNames = new Map<string, string>([
  [sparkId, "Spark"],
  [macId, "Mac"],
]);
const localMachine = { id: sparkId, name: "Spark" } as const;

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

    // Evicted older terminal task still renders machineName, status, updatedAt, and history via details.
    const evicted = completedRows[0]!;
    const personalDetails = decodeDetails(projectPersonalDetails(evicted, machineNames));
    expect(personalDetails).toEqual({
      id: evicted.id,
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

    // Unlinked machine and legacy v1 row omit unknown history and return null metadata cleanly.
    const unlinkedLegacy = makeOutbox({
      id: taskKey("unlinked-legacy"),
      machineId: taskKey("removed-host"),
      status: "failed",
      result: "Lost host",
    });
    const unlinkedDetails = decodeDetails(projectPersonalDetails(unlinkedLegacy, machineNames));
    expect(unlinkedDetails).toEqual({
      id: unlinkedLegacy.id,
      machineName: null,
      status: "failed",
      updatedAt: null,
      text: unlinkedLegacy.text,
      result: "Lost host",
      workers: [],
    });
    expect("history" in unlinkedDetails).toBe(false);

    // Supervisor summaries and details stay scoped to the local machine and project only authorized worker links in details.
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
    const supSummaries = projectSupervisorSummaries([inboxRow], supervisorThread, localMachine);
    expect(supSummaries).toHaveLength(1);
    expect("workers" in supSummaries[0]!).toBe(false);
    expect(supSummaries[0]!.history).toEqual([
      { status: "received", at: ts(8) },
      { status: "working", at: ts(10) },
    ]);

    const supDetails = decodeDetails(
      projectSupervisorDetails(inboxRow, localMachine, [
        { threadId: workerThread, title: "Worker" },
      ]),
    );
    expect(supDetails).toEqual({
      id: inboxRow.id,
      machineName: "Spark",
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
});
