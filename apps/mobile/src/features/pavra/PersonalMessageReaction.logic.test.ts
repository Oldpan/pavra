import { describe, expect, it } from "vite-plus/test";

import {
  deriveReactionTrayPlacement,
  nextPersonalReaction,
  PERSONAL_MESSAGE_REACTIONS,
  PERSONAL_REACTION_TRAY_HEIGHT,
  PERSONAL_REACTION_TRAY_WIDTH,
} from "./PersonalMessageReaction.logic";

describe("PersonalMessageReaction.logic", () => {
  it("toggles the active reaction off and switches cleanly between the six reactions", () => {
    expect(PERSONAL_MESSAGE_REACTIONS).toEqual(["👍", "❤️", "😂", "😮", "😢", "🙏"]);
    expect(nextPersonalReaction(null, "👍")).toBe("👍");
    expect(nextPersonalReaction("👍", "👍")).toBeNull();
    expect(nextPersonalReaction("👍", "❤️")).toBe("❤️");
  });

  it("clamps the floating tray within a 360dp screen above the trigger and falls back below near the top edge", () => {
    const aboveLeft = deriveReactionTrayPlacement({
      anchorX: 16,
      anchorY: 260,
      anchorWidth: 32,
      anchorHeight: 32,
      overlayWidth: 360,
      overlayHeight: 780,
      topInset: 44,
      bottomInset: 24,
      align: "left",
    });
    expect(aboveLeft).toEqual({
      left: 16,
      top: 260 - PERSONAL_REACTION_TRAY_HEIGHT - 8,
    });

    const nearTopRight = deriveReactionTrayPlacement({
      anchorX: 312,
      anchorY: 64,
      anchorWidth: 32,
      anchorHeight: 32,
      overlayWidth: 360,
      overlayHeight: 780,
      topInset: 44,
      bottomInset: 24,
      align: "right",
    });
    expect(nearTopRight).toEqual({
      left: 344 - PERSONAL_REACTION_TRAY_WIDTH,
      top: 64 + 32 + 8,
    });
  });

  it("keeps the tray above a raised keyboard", () => {
    const aboveKeyboard = deriveReactionTrayPlacement({
      anchorX: 280,
      anchorY: 500,
      anchorWidth: 32,
      anchorHeight: 32,
      overlayWidth: 360,
      overlayHeight: 780,
      topInset: 44,
      bottomInset: 320,
      align: "right",
    });
    expect(aboveKeyboard.top + PERSONAL_REACTION_TRAY_HEIGHT).toBeLessThanOrEqual(780 - 320 - 12);
  });
});
