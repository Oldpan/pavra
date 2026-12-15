import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import {
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  PavraTaskDetails,
  PavraTaskId,
  PavraTaskStatus,
  PavraTaskSummary,
  PavraWorkOverview,
  PavraWorkQuery,
  type PavraTaskHistoryEntry,
} from "./pavraAssistant.ts";

const taskId = "a".repeat(64);
const machineId = "b".repeat(64);
const decodeSummary = Schema.decodeUnknownExit(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownExit(PavraTaskDetails);
const decodeWorkQuery = Schema.decodeUnknownExit(PavraWorkQuery);
const decodeWorkOverview = Schema.decodeUnknownExit(PavraWorkOverview);

const makeHistory = (count: number): readonly PavraTaskHistoryEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    status: index % 2 === 0 ? "working" : "waiting",
    at: `2026-12-15T00:00:${String(index).padStart(2, "0")}.000Z`,
  }));

describe("Pavra task contracts", () => {
  it("keeps new summary and details fields optional for older hosts and clients", () => {
    const legacySummary = {
      id: taskId,
      machineId,
      machineName: "Mac",
      title: "Inspect build",
      status: "working",
      updatedAt: null,
      unreachable: false,
    };
    const legacyDetails = {
      id: taskId,
      text: "Inspect build failure",
      result: null,
      workers: [],
    };

    const decodedSummary = decodeSummary(legacySummary);
    expect(Exit.isSuccess(decodedSummary)).toBe(true);
    if (Exit.isSuccess(decodedSummary)) {
      expect(decodedSummary.value).toEqual(legacySummary);
      expect("history" in decodedSummary.value).toBe(false);
    }

    const decodedDetails = decodeDetails(legacyDetails);
    expect(Exit.isSuccess(decodedDetails)).toBe(true);
    if (Exit.isSuccess(decodedDetails)) {
      expect(decodedDetails.value).toEqual(legacyDetails);
      expect("machineName" in decodedDetails.value).toBe(false);
      expect("status" in decodedDetails.value).toBe(false);
      expect("updatedAt" in decodedDetails.value).toBe(false);
      expect("history" in decodedDetails.value).toBe(false);
    }

    // Older clients ignore the newly added optional fields on payloads from a newer server.
    const olderSummarySchema = Schema.Struct({
      id: PavraTaskId,
      machineId: PavraTaskId,
      machineName: Schema.NullOr(Schema.String),
      title: Schema.String,
      reportPreview: Schema.optionalKey(Schema.String),
      status: PavraTaskStatus,
      updatedAt: Schema.NullOr(IsoDateTime),
      unreachable: Schema.Boolean,
    });
    const olderDetailsSchema = Schema.Struct({
      id: PavraTaskId,
      text: Schema.String,
      result: Schema.NullOr(Schema.String),
      workers: Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
    });
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(olderSummarySchema)({
          ...legacySummary,
          history: makeHistory(2),
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(olderDetailsSchema)({
          ...legacyDetails,
          machineName: "Mac",
          status: "working",
          updatedAt: "2026-12-15T00:00:01.000Z",
          history: makeHistory(2),
        }),
      ),
    ).toBe(true);
  });

  it("accepts bounded history and optional details metadata and rejects overflow or invalid statuses", () => {
    const maxHistory = makeHistory(PAVRA_TASK_HISTORY_MAX);
    const overHistory = makeHistory(PAVRA_TASK_HISTORY_MAX + 1);

    const validSummary = decodeSummary({
      id: taskId,
      machineId,
      machineName: null,
      title: "Inspect build",
      status: "completed",
      updatedAt: "2026-12-15T00:00:11.000Z",
      unreachable: false,
      history: maxHistory,
    });
    expect(Exit.isSuccess(validSummary)).toBe(true);
    if (Exit.isSuccess(validSummary)) {
      expect(validSummary.value.history).toEqual(maxHistory);
    }

    const validDetails = decodeDetails({
      id: taskId,
      machineName: null,
      status: "completed",
      updatedAt: null,
      history: maxHistory,
      text: "Inspect build failure",
      result: "Done",
      workers: [],
    });
    expect(Exit.isSuccess(validDetails)).toBe(true);
    if (Exit.isSuccess(validDetails)) {
      expect(validDetails.value.machineName).toBeNull();
      expect(validDetails.value.status).toBe("completed");
      expect(validDetails.value.updatedAt).toBeNull();
      expect(validDetails.value.history).toEqual(maxHistory);
    }

    expect(
      Exit.isFailure(
        decodeSummary({
          id: taskId,
          machineId,
          machineName: "Mac",
          title: "Overflow",
          status: "working",
          updatedAt: null,
          unreachable: false,
          history: overHistory,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeDetails({
          id: taskId,
          text: "Overflow",
          result: null,
          workers: [],
          history: overHistory,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeSummary({
          id: taskId,
          machineId,
          machineName: "Mac",
          title: "Bad status",
          status: "working",
          updatedAt: null,
          unreachable: false,
          history: [{ status: "unreachable", at: "2026-12-15T00:00:00.000Z" }],
        }),
      ),
    ).toBe(true);
  });

  it("validates PavraWorkQuery and PavraWorkOverview bounds, machine states, and cursors", () => {
    const threadId = ThreadId.make("pavra-assistant-main");
    const firstPage = decodeWorkQuery({ threadId });
    expect(Exit.isSuccess(firstPage)).toBe(true);
    if (Exit.isSuccess(firstPage)) {
      expect(firstPage.value).toEqual({ threadId });
      expect("beforeTaskId" in firstPage.value).toBe(false);
    }

    const paged = decodeWorkQuery({ threadId, beforeTaskId: taskId });
    expect(Exit.isSuccess(paged)).toBe(true);
    if (Exit.isSuccess(paged)) {
      expect(paged.value).toEqual({ threadId, beforeTaskId: taskId });
    }

    for (const badCursor of ["", "not-hex", "a".repeat(63), "A".repeat(64)]) {
      expect(Exit.isFailure(decodeWorkQuery({ threadId, beforeTaskId: badCursor }))).toBe(true);
    }

    const makeReport = (index: number) => ({
      id: index.toString(16).padStart(64, "0"),
      machineId,
      machineName: "Mac",
      title: `Task ${index}`,
      reportPreview: `Summary ${index}`,
      status: "completed" as const,
      updatedAt: `2026-12-15T00:00:${String(index).padStart(2, "0")}.000Z`,
      unreachable: false,
    });

    const validOverview = decodeWorkOverview({
      threadId,
      machines: [
        { id: "1".repeat(64), name: "Spark", state: "local", lastContactAt: null },
        { id: "2".repeat(64), name: "Studio", state: "unknown", lastContactAt: null },
        {
          id: "3".repeat(64),
          name: "Mac",
          state: "contacted",
          lastContactAt: "2026-12-15T00:00:10.000Z",
        },
        {
          id: "4".repeat(64),
          name: "Mini",
          state: "unreachable",
          lastContactAt: "2026-12-15T00:00:05.000Z",
        },
      ],
      reports: Array.from({ length: PAVRA_WORK_REPORTS_PAGE_SIZE }, (_, index) =>
        makeReport(index),
      ),
      nextBeforeTaskId: taskId,
    });
    expect(Exit.isSuccess(validOverview)).toBe(true);
    if (Exit.isSuccess(validOverview)) {
      expect(validOverview.value.machines).toHaveLength(4);
      expect(validOverview.value.reports).toHaveLength(PAVRA_WORK_REPORTS_PAGE_SIZE);
      expect(validOverview.value.nextBeforeTaskId).toBe(taskId);
    }

    expect(
      Exit.isSuccess(
        decodeWorkOverview({
          threadId,
          machines: [],
          reports: [],
          nextBeforeTaskId: null,
        }),
      ),
    ).toBe(true);

    // Reject unsupported machine states, oversized report pages, and invalid cursors/ids.
    expect(
      Exit.isFailure(
        decodeWorkOverview({
          threadId,
          machines: [{ id: machineId, name: "Mac", state: "online", lastContactAt: null }],
          reports: [],
          nextBeforeTaskId: null,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWorkOverview({
          threadId,
          machines: [{ id: "short", name: "Mac", state: "unknown", lastContactAt: null }],
          reports: [],
          nextBeforeTaskId: null,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWorkOverview({
          threadId,
          machines: [],
          reports: Array.from({ length: PAVRA_WORK_REPORTS_PAGE_SIZE + 1 }, (_, index) =>
            makeReport(index),
          ),
          nextBeforeTaskId: null,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeWorkOverview({
          threadId,
          machines: [],
          reports: [],
          nextBeforeTaskId: "not-a-task-id",
        }),
      ),
    ).toBe(true);
  });
});
