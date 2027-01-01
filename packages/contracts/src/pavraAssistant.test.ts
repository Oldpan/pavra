import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import {
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_DELIVERY_MAX_BYTES,
  PAVRA_TASK_HISTORY_MAX,
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  PavraTaskDelivery,
  PavraTaskDeliveryName,
  PavraTaskDetails,
  PavraTaskId,
  PavraTaskPendingRequest,
  PavraTaskRespondInput,
  PavraTaskStatus,
  PavraTaskSummary,
  PavraWorkOverview,
  PavraWorkQuery,
  type PavraTaskHistoryEntry,
} from "./pavraAssistant.ts";

const taskId = "a".repeat(64);
const machineId = "b".repeat(64);
const deliveryId = "c".repeat(64);
const deliverySha256 = "d".repeat(64);
const decodeDelivery = Schema.decodeUnknownExit(PavraTaskDelivery);
const decodeDeliveryName = Schema.decodeUnknownExit(PavraTaskDeliveryName);
const decodeSummary = Schema.decodeUnknownExit(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownExit(PavraTaskDetails);
const decodeWorkQuery = Schema.decodeUnknownExit(PavraWorkQuery);
const decodeWorkOverview = Schema.decodeUnknownExit(PavraWorkOverview);

const makeDelivery = (index: number): PavraTaskDelivery => ({
  id: index.toString(16).padStart(64, "0"),
  name: `report-${index}.pdf`,
  mimeType: "application/pdf",
  sizeBytes: 1024 + index,
  sha256: (index + 100).toString(16).padStart(64, "0"),
});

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
      expect("machineId" in decodedDetails.value).toBe(false);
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
          deliveryCount: 2,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(olderDetailsSchema)({
          ...legacyDetails,
          machineId,
          machineName: "Mac",
          status: "working",
          updatedAt: "2026-12-15T00:00:01.000Z",
          history: makeHistory(2),
          deliveries: [makeDelivery(1)],
        }),
      ),
    ).toBe(true);
  });

  it("validates PavraTaskDelivery fields, bounds, and safe basenames", () => {
    const valid = decodeDelivery({
      id: deliveryId,
      name: "测试报告 (1).pdf",
      mimeType: "application/vnd.android.package-archive",
      sizeBytes: PAVRA_TASK_DELIVERY_MAX_BYTES,
      sha256: deliverySha256,
    });
    expect(Exit.isSuccess(valid)).toBe(true);

    for (const validName of [
      "report.pdf",
      "pavra-arm64.apk",
      "logs.tar.gz",
      "Screenshot 2026-12-15 at 10.30.00.png",
      "构建报告.zip",
    ]) {
      expect(Exit.isSuccess(decodeDeliveryName(validName))).toBe(true);
    }

    for (const badName of [
      "",
      " ",
      " report.pdf",
      "report.pdf ",
      "report.pdf.",
      ".",
      "..",
      ".env",
      "../secret.txt",
      "sub/report.pdf",
      "sub\\report.pdf",
      "C:report.pdf",
      "bad\0.txt",
      "bad\n.txt",
      "spoof\u202Efdp.png",
      "bad*.txt",
      "a".repeat(256),
    ]) {
      expect(Exit.isFailure(decodeDeliveryName(badName))).toBe(true);
    }

    const maxDeliveries = Array.from({ length: PAVRA_TASK_DELIVERIES_MAX }, (_, index) =>
      makeDelivery(index + 1),
    );
    const overDeliveries = Array.from({ length: PAVRA_TASK_DELIVERIES_MAX + 1 }, (_, index) =>
      makeDelivery(index + 1),
    );

    const summaryWithDeliveries = decodeSummary({
      id: taskId,
      machineId,
      machineName: "Mac",
      title: "Build APK",
      status: "completed",
      updatedAt: "2026-12-15T00:00:11.000Z",
      unreachable: false,
      deliveryCount: PAVRA_TASK_DELIVERIES_MAX,
    });
    expect(Exit.isSuccess(summaryWithDeliveries)).toBe(true);
    if (Exit.isSuccess(summaryWithDeliveries)) {
      expect(summaryWithDeliveries.value.deliveryCount).toBe(PAVRA_TASK_DELIVERIES_MAX);
    }

    const detailsWithDeliveries = decodeDetails({
      id: taskId,
      status: "completed",
      text: "Build APK",
      result: "Built",
      workers: [],
      deliveries: maxDeliveries,
    });
    expect(Exit.isSuccess(detailsWithDeliveries)).toBe(true);
    if (Exit.isSuccess(detailsWithDeliveries)) {
      expect(detailsWithDeliveries.value.deliveries).toEqual(maxDeliveries);
    }

    // Reject out-of-range counts, sizes, invalid hashes, and malformed MIME types.
    for (const badDelivery of [
      { ...makeDelivery(1), id: "short" },
      { ...makeDelivery(1), sha256: "D".repeat(64) },
      { ...makeDelivery(1), sizeBytes: 0 },
      { ...makeDelivery(1), sizeBytes: PAVRA_TASK_DELIVERY_MAX_BYTES + 1 },
      { ...makeDelivery(1), sizeBytes: 12.5 },
      { ...makeDelivery(1), mimeType: "text/plain; charset=utf-8" },
      { ...makeDelivery(1), mimeType: "IMAGE/PNG" },
      { ...makeDelivery(1), mimeType: "not-a-mime" },
      { ...makeDelivery(1), name: "../escape.txt" },
    ]) {
      expect(Exit.isFailure(decodeDelivery(badDelivery))).toBe(true);
    }
    expect(
      Exit.isFailure(
        decodeSummary({
          id: taskId,
          machineId,
          machineName: "Mac",
          title: "Overflow",
          status: "completed",
          updatedAt: null,
          unreachable: false,
          deliveryCount: PAVRA_TASK_DELIVERIES_MAX + 1,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeSummary({
          id: taskId,
          machineId,
          machineName: "Mac",
          title: "Negative",
          status: "completed",
          updatedAt: null,
          unreachable: false,
          deliveryCount: -1,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeDetails({
          id: taskId,
          text: "Overflow",
          result: "Done",
          workers: [],
          deliveries: overDeliveries,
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
      machineId,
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
      expect(validDetails.value.machineId).toBe(machineId);
      expect(validDetails.value.machineName).toBeNull();
      expect(validDetails.value.status).toBe("completed");
      expect(validDetails.value.updatedAt).toBeNull();
      expect(validDetails.value.history).toEqual(maxHistory);
    }

    for (const badMachineId of ["", "short", "B".repeat(64)]) {
      expect(
        Exit.isFailure(
          decodeDetails({
            id: taskId,
            machineId: badMachineId,
            text: "Bad machineId",
            result: null,
            workers: [],
          }),
        ),
      ).toBe(true);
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

  it("validates PavraTaskPendingRequest and PavraTaskRespondInput bounds and optional summary/details fields", () => {
    const decodePending = Schema.decodeUnknownExit(PavraTaskPendingRequest);
    const decodeRespond = Schema.decodeUnknownExit(PavraTaskRespondInput);
    const threadId = ThreadId.make("pavra-assistant-main");

    const pendingApproval = {
      requestId: "req-1",
      attention: "approval",
      kind: "command",
      title: "Run tests",
      summary: "Run vitest",
      command: "vp test run",
      filePaths: ["/repo/a.ts"],
    };
    expect(Exit.isSuccess(decodePending(pendingApproval))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeSummary({
          id: taskId,
          machineId,
          machineName: "Mac",
          title: "Verify build",
          status: "waiting",
          updatedAt: null,
          unreachable: false,
          autonomy: "auto-accept-edits",
          pendingAttention: "approval",
          pendingRequest: pendingApproval,
        }),
      ),
    ).toBe(true);

    // Reject oversized command or invalid decision/autonomy.
    expect(Exit.isFailure(decodePending({ ...pendingApproval, command: "x".repeat(1201) }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        decodeRespond({
          threadId,
          taskId,
          requestId: "req-1",
          decision: "approve_for_task",
          assistantThreadId: threadId,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeRespond({
          threadId,
          taskId,
          requestId: "req-2",
          answers: { q1: "staging", q2: ["lint", "test"] },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeRespond({
          threadId,
          taskId,
          requestId: "req-1",
          decision: "grant_root",
        }),
      ),
    ).toBe(true);
  });
});
