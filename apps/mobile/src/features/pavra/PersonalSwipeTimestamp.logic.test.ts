import { describe, expect, it } from "vite-plus/test";
import {
  clampSwipeTimestampDrag,
  formatSwipeClockTime,
  SWIPE_TIMESTAMP_MAX_DRAG,
  swipeTimestampRevealProgress,
} from "./PersonalSwipeTimestamp.logic";

describe("PersonalSwipeTimestamp.logic", () => {
  it("tracks 1:1 up to -60dp, damps beyond, clamps at -84dp, and ignores rightward drags", () => {
    expect(clampSwipeTimestampDrag(0)).toBe(0);
    expect(clampSwipeTimestampDrag(30)).toBe(0);
    expect(clampSwipeTimestampDrag(-24)).toBe(-24);
    expect(clampSwipeTimestampDrag(-60)).toBe(-60);
    expect(clampSwipeTimestampDrag(-80)).toBe(-65);
    expect(clampSwipeTimestampDrag(-300)).toBe(-SWIPE_TIMESTAMP_MAX_DRAG);
  });

  it("maps drag distance to [0, 1] reveal progress", () => {
    expect(swipeTimestampRevealProgress(0)).toBe(0);
    expect(swipeTimestampRevealProgress(12)).toBe(0);
    expect(swipeTimestampRevealProgress(-26)).toBeCloseTo(0.5);
    expect(swipeTimestampRevealProgress(-52)).toBe(1);
    expect(swipeTimestampRevealProgress(-84)).toBe(1);
  });

  it("formats compact clock times with optional 24h override and handles invalid dates", () => {
    const label12 = formatSwipeClockTime("2026-12-18T14:23:00.000Z", "en-US", false);
    const label24 = formatSwipeClockTime("2026-12-18T14:23:00.000Z", "en-US", true);
    expect(label12.length).toBeGreaterThan(0);
    expect(label12).toContain("23");
    expect(label24).toContain("23");
    expect(label24).not.toMatch(/AM|PM/i);
    expect(formatSwipeClockTime("not-a-date", "en-US")).toBe("");
  });
});
