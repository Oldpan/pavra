import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkOverview } from "@t3tools/contracts/pavraAssistant";
import type { PavraWorkResult } from "@t3tools/contracts/pavraWorkspace";
import type { ResultCandidate } from "@t3tools/client-runtime/pavra/tracking";
import { describe, expect, it } from "vite-plus/test";

import {
  filterResultCandidates,
  filterSavedResults,
  matchingWorkOverview,
  popReportCursor,
  pushReportCursor,
} from "./AssistantResults.logic";

const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const OTHER_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const GOAL_1 = "11111111-1111-4111-8111-111111111111";
const ITEM_1 = TurnItemId.make("item-1");
const TASK_1 = "a".repeat(64);
const TASK_2 = "b".repeat(64);

const savedItems: readonly PavraWorkResult[] = [
  {
    id: TASK_1,
    source: { kind: "task", taskId: TASK_1 },
    kind: "report",
    title: "Mac build check",
    preview: "APK built successfully",
    goalId: GOAL_1,
    updatedAt: "2026-12-15T10:00:00.000Z",
  },
  {
    id: TASK_2,
    source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-1", itemId: ITEM_1 },
    attachmentId: "att-1",
    kind: "data",
    title: "metrics.csv",
    preview: "text/csv",
    goalId: null,
    updatedAt: "2026-12-15T09:00:00.000Z",
  },
];

describe("AssistantResults.logic", () => {
  it("filters saved results by kind group and goal and groups document/image/data under files", () => {
    expect(filterSavedResults(savedItems, "all", null)).toHaveLength(2);
    expect(filterSavedResults(savedItems, "report", null).map((row) => row.id)).toEqual([TASK_1]);
    expect(filterSavedResults(savedItems, "files", null).map((row) => row.id)).toEqual([TASK_2]);
    expect(filterSavedResults(savedItems, "all", GOAL_1).map((row) => row.id)).toEqual([TASK_1]);
    expect(filterSavedResults(savedItems, "files", GOAL_1)).toEqual([]);

    const candidates: readonly ResultCandidate[] = [
      {
        source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-2", itemId: ITEM_1 },
        kind: "message",
        title: "Summary",
        preview: "Done",
        updatedAt: "2026-12-15T11:00:00.000Z",
      },
      {
        source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-2", itemId: ITEM_1 },
        attachmentId: "img-1",
        kind: "image",
        title: "shot.png",
        preview: "image/png",
        updatedAt: "2026-12-15T11:00:00.000Z",
      },
    ];
    expect(filterResultCandidates(candidates, "files").map((row) => row.title)).toEqual([
      "shot.png",
    ]);
    expect(filterResultCandidates(candidates, "message").map((row) => row.title)).toEqual([
      "Summary",
    ]);
  });

  it("paginates historical report cursors safely without loops and verifies overview threadId", () => {
    const initial: readonly (string | undefined)[] = [undefined];
    const page2 = pushReportCursor(initial, TASK_1);
    expect(page2).toEqual([undefined, TASK_1]);
    expect(pushReportCursor(page2, TASK_1)).toEqual([undefined, TASK_1]);
    expect(pushReportCursor(page2, null)).toEqual([undefined, TASK_1]);
    expect(popReportCursor(page2)).toEqual([undefined]);
    expect(popReportCursor(initial)).toEqual([undefined]);

    const overview: PavraWorkOverview = {
      threadId: MAIN_THREAD,
      machines: [],
      reports: [],
      nextBeforeTaskId: null,
    };
    expect(matchingWorkOverview(overview, MAIN_THREAD)).toBe(overview);
    expect(matchingWorkOverview(overview, OTHER_THREAD)).toBeNull();
  });
});
