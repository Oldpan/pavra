import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import {
  PAVRA_TASK_HISTORY_MAX,
  PavraTaskDetails,
  PavraTaskId,
  PavraTaskStatus,
  PavraTaskSummary,
  type PavraTaskHistoryEntry,
} from "./pavraAssistant.ts";

const taskId = "a".repeat(64);
const machineId = "b".repeat(64);
const decodeSummary = Schema.decodeUnknownExit(PavraTaskSummary);
const decodeDetails = Schema.decodeUnknownExit(PavraTaskDetails);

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
});
