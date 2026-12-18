import { describe, expect, it } from "vite-plus/test";

import { groupEntriesByDate } from "./pavraDateGrouping.ts";

describe("groupEntriesByDate", () => {
  it("groups entries into Today, Yesterday, older date labels, and undated", () => {
    const groups = groupEntriesByDate(
      [
        { id: "1", at: "2026-12-19T14:00:00.000Z" },
        { id: "2", at: "2026-12-19T09:00:00.000Z" },
        { id: "3", at: "2026-12-18T21:00:00.000Z" },
        { id: "4", at: "2026-12-10T12:00:00.000Z" },
        { id: "5", at: "2025-11-05T12:00:00.000Z" },
        { id: "6", at: null },
      ],
      (entry) => entry.at,
      {
        nowMs: Date.parse("2026-12-19T15:00:00.000Z"),
        locale: "en-US",
        timeZone: "UTC",
        labels: { today: "Today", yesterday: "Yesterday", undated: "Earlier" },
      },
    );

    expect(
      groups.map((group) => [group.key, group.label, group.items.map((item) => item.id)]),
    ).toEqual([
      ["2026-12-19", "Today", ["1", "2"]],
      ["2026-12-18", "Yesterday", ["3"]],
      ["2026-12-10", "Dec 10", ["4"]],
      ["2025-11-05", "Nov 5, 2025", ["5"]],
      ["undated", "Earlier", ["6"]],
    ]);
  });
});
