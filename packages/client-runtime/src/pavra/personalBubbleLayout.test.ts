import { describe, expect, it } from "vite-plus/test";

import {
  computePersonalBubbleLayout,
  PERSONAL_BUBBLE_BASE_RADIUS,
  PERSONAL_BUBBLE_GROUP_GAP_PX,
  PERSONAL_BUBBLE_GROUP_RADIUS,
  PERSONAL_BUBBLE_REACTION_CLEARANCE_PX,
  PERSONAL_BUBBLE_TURN_GAP_PX,
} from "./personalBubbleLayout.ts";

describe("computePersonalBubbleLayout", () => {
  it("keeps single bubbles symmetric at 22px and tapers adjacent corners to 6px inside 2-minute runs", () => {
    const layout = computePersonalBubbleLayout([
      { id: "u1", side: "user", createdAt: "2026-12-19T10:00:00.000Z" },
      { id: "u2", side: "user", createdAt: "2026-12-19T10:00:40.000Z" },
      { id: "u3", side: "user", createdAt: "2026-12-19T10:01:20.000Z" },
      { id: "a1", side: "assistant", createdAt: "2026-12-19T10:01:25.000Z" },
      { id: "a2", side: "assistant", createdAt: "2026-12-19T10:02:00.000Z" },
      { id: "a3", side: "assistant", createdAt: "2026-12-19T10:05:00.000Z" },
    ]);

    expect(layout.get("u1")).toEqual({
      groupedWithPrevious: false,
      groupedWithNext: true,
      groupPosition: "first",
      radii: {
        topLeft: PERSONAL_BUBBLE_BASE_RADIUS,
        topRight: PERSONAL_BUBBLE_BASE_RADIUS,
        bottomLeft: PERSONAL_BUBBLE_BASE_RADIUS,
        bottomRight: PERSONAL_BUBBLE_GROUP_RADIUS,
      },
      marginBottomPx: PERSONAL_BUBBLE_GROUP_GAP_PX,
    });
    expect(layout.get("u2")?.radii).toEqual({
      topLeft: 22,
      topRight: 6,
      bottomLeft: 22,
      bottomRight: 6,
    });
    expect(layout.get("u3")?.groupPosition).toBe("last");
    expect(layout.get("u3")?.marginBottomPx).toBe(PERSONAL_BUBBLE_TURN_GAP_PX);

    expect(layout.get("a1")?.radii).toEqual({
      topLeft: 22,
      topRight: 22,
      bottomLeft: 6,
      bottomRight: 22,
    });
    expect(layout.get("a2")?.radii).toEqual({
      topLeft: 6,
      topRight: 22,
      bottomLeft: 22,
      bottomRight: 22,
    });
    expect(layout.get("a3")?.groupPosition).toBe("single");
    expect(layout.get("a3")?.radii).toEqual({
      topLeft: 22,
      topRight: 22,
      bottomLeft: 22,
      bottomRight: 22,
    });
  });

  it("breaks grouping on reactions, replies, timestamp dividers, non-message rows, and different senders", () => {
    const layout = computePersonalBubbleLayout([
      { id: "a1", side: "assistant", createdAt: "2026-12-19T10:00:00.000Z", hasReaction: true },
      { id: "a2", side: "assistant", createdAt: "2026-12-19T10:00:10.000Z" },
      { id: "a3", side: "assistant", createdAt: "2026-12-19T10:00:20.000Z", isReply: true },
      {
        id: "a4",
        side: "assistant",
        createdAt: "2026-12-19T10:00:30.000Z",
        hasTimestampBefore: true,
      },
      { id: "tool", side: null, createdAt: "2026-12-19T10:00:35.000Z" },
      { id: "a5", side: "assistant", createdAt: "2026-12-19T10:00:40.000Z", senderKey: "m1" },
      { id: "a6", side: "assistant", createdAt: "2026-12-19T10:00:50.000Z", senderKey: "m2" },
    ]);

    expect(layout.get("a1")?.groupedWithNext).toBe(false);
    expect(layout.get("a1")?.marginBottomPx).toBe(PERSONAL_BUBBLE_REACTION_CLEARANCE_PX);
    expect(layout.get("a2")?.groupedWithPrevious).toBe(false);
    expect(layout.get("a2")?.groupedWithNext).toBe(false);
    expect(layout.get("a3")?.groupedWithPrevious).toBe(false);
    expect(layout.get("a4")?.groupedWithPrevious).toBe(false);
    expect(layout.has("tool")).toBe(false);
    expect(layout.get("a5")?.groupedWithNext).toBe(false);
    expect(layout.get("a6")?.groupedWithPrevious).toBe(false);
  });
});
