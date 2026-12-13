import { describe, expect, it } from "vite-plus/test";

import {
  computePersonalTimestampRowIds,
  PERSONAL_FEED_TIMESTAMP_GAP_MS,
} from "./personalFeedTimestamps.ts";

describe("computePersonalTimestampRowIds", () => {
  it("marks the first message, gaps of at least five minutes, and day changes while ignoring non-message rows", () => {
    const shown = computePersonalTimestampRowIds(
      [
        { id: "run-1", createdAt: "2026-12-13T10:00:00.000Z", isVisibleMessage: false },
        { id: "m1", createdAt: "2026-12-13T10:00:00.000Z", isVisibleMessage: true },
        { id: "m2", createdAt: "2026-12-13T10:02:00.000Z", isVisibleMessage: true },
        { id: "tool-1", createdAt: "2026-12-13T10:04:00.000Z", isVisibleMessage: false },
        {
          id: "m3",
          createdAt: "2026-12-13T10:07:00.000Z",
          isVisibleMessage: true,
        },
        { id: "m4", createdAt: "2026-12-13T23:59:00.000Z", isVisibleMessage: true },
        { id: "m5", createdAt: "2026-12-14T00:01:00.000Z", isVisibleMessage: true },
      ],
      { timeZone: "UTC" },
    );

    expect(PERSONAL_FEED_TIMESTAMP_GAP_MS).toBe(300_000);
    expect([...shown]).toEqual(["m1", "m3", "m4", "m5"]);
  });

  it("skips rows with invalid timestamps without breaking later comparisons", () => {
    const shown = computePersonalTimestampRowIds(
      [
        { id: "bad", createdAt: "not-a-date", isVisibleMessage: true },
        { id: "m1", createdAt: "2026-12-13T10:00:00.000Z", isVisibleMessage: true },
        { id: "m2", createdAt: "2026-12-13T10:01:00.000Z", isVisibleMessage: true },
      ],
      { timeZone: "UTC" },
    );

    expect([...shown]).toEqual(["m1"]);
  });
});
