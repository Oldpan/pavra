import type { PavraGoalCheck, PavraGoalWatch } from "@t3tools/contracts/pavraWorkspace";
import { describe, expect, it } from "vite-plus/test";

import {
  createWatchDraft,
  formatResultDiscussionDraft,
  goalCheckEvidence,
  hasGoalCheckIssues,
  hasWatchConflict,
  watchSignature,
  watchTimeInstant,
  watchTimeFields,
  keyedGoalChecks,
} from "./tracking.ts";

const GOAL_1 = "11111111-1111-4111-8111-111111111111";
const NOW_MS = Date.parse("2026-12-15T12:00:00.000Z");

function makeWatch(overrides: Partial<PavraGoalWatch> = {}): PavraGoalWatch {
  return {
    goalId: GOAL_1,
    schedule: {
      startAt: "2026-12-14T09:00:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "weekly",
    },
    nextAt: "2026-12-21T09:00:00.000Z",
    paused: false,
    staleDays: 7,
    ...overrides,
  };
}

function makeCheck(overrides: Partial<PavraGoalCheck> = {}): PavraGoalCheck {
  return {
    goalId: GOAL_1,
    at: "2026-12-15T11:00:00.000Z",
    scheduledFor: "2026-12-15T11:00:00.000Z",
    progress: "onTrack",
    waiting: 0,
    failed: 0,
    stalled: 0,
    openChildren: 0,
    totalChildren: 0,
    reminderDue: false,
    ...overrides,
  };
}

describe("assistant goal checks on Web and Android", () => {
  it("preserves the schedule's timezone when editing from another device", () => {
    const draft = createWatchDraft(makeWatch(), NOW_MS, "America/New_York");
    expect(draft.schedule.timeZone).toBe("Asia/Shanghai");
    const fields = watchTimeFields(draft.schedule);
    expect(fields).toBe("2026-12-21T17:00");
    expect(watchTimeInstant(fields, draft.schedule.timeZone)).toBe(draft.schedule.startAt);
    expect(watchTimeInstant("2027-03-14T02:30", "America/New_York")).toBe("");
    expect(watchTimeInstant("2027-02-29T12:00", "UTC")).toBe("");
    expect(watchTimeInstant("2027-11-07T01:30", "America/New_York")).toBe(
      "2027-11-07T05:30:00.000Z",
    );
    expect(watchTimeInstant("2027-01-01T23:30", "bad/zone")).toBe("");
  });

  it("keeps duplicate-timestamp manual checks individually addressable", () => {
    const check = makeCheck({ scheduledFor: null });
    expect(new Set(keyedGoalChecks([check, check]).map((item) => item.key)).size).toBe(2);
  });
  it("initializes daily/weekly watch drafts safely from future nextAt or falls back to future hour", () => {
    const existing = makeWatch();
    const draft = createWatchDraft(existing, NOW_MS, "Asia/Shanghai");
    expect(draft.schedule).toEqual({
      startAt: "2026-12-21T09:00:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "weekly",
    });
    expect(draft.staleDays).toBe(7);

    const staleNext = createWatchDraft(
      makeWatch({
        nextAt: "2026-12-15T11:00:00.000Z",
        schedule: {
          startAt: "2026-12-14T09:00:00.000Z",
          timeZone: "UTC",
          repeat: "once",
        },
        staleDays: 1,
      }),
      NOW_MS,
      "UTC",
    );
    expect(staleNext.schedule.repeat).toBe("daily");
    expect(Date.parse(staleNext.schedule.startAt)).toBeGreaterThan(NOW_MS);
    expect(staleNext.staleDays).toBe(1);

    const fresh = createWatchDraft(null, NOW_MS, "UTC");
    expect(fresh.schedule.repeat).toBe("daily");
    expect(fresh.staleDays).toBe(3);
    expect(fresh.baseSignature).toBe("none");
  });

  it("detects remote watch changes while editing or confirming stop", () => {
    const initial = makeWatch();
    const base = watchSignature(initial);
    expect(hasWatchConflict(base, initial)).toBe(false);
    expect(hasWatchConflict(base, makeWatch({ paused: true }))).toBe(true);
    expect(hasWatchConflict(base, makeWatch({ staleDays: 3 }))).toBe(true);
    expect(hasWatchConflict(base, null)).toBe(true);
  });

  it("derives evidence strictly from recorded check counts without fabricating issues", () => {
    const clean = makeCheck({ openChildren: 1, totalChildren: 3 });
    expect(hasGoalCheckIssues(clean)).toBe(false);
    expect(goalCheckEvidence(clean)).toEqual([
      { kind: "children", completed: 2, total: 3, tone: "muted" },
    ]);

    const troubled = makeCheck({
      progress: "behind",
      failed: 2,
      waiting: 1,
      stalled: 3,
      reminderDue: true,
      openChildren: 4,
      totalChildren: 4,
    });
    expect(hasGoalCheckIssues(troubled)).toBe(true);
    expect(goalCheckEvidence(troubled)).toEqual([
      { kind: "failed", count: 2, tone: "danger" },
      { kind: "waiting", count: 1, tone: "warning" },
      { kind: "stalled", count: 3, tone: "warning" },
      { kind: "due", tone: "warning" },
      { kind: "children", completed: 0, total: 4, tone: "muted" },
    ]);
  });

  it("formats result discussion drafts without duplicating identical title and preview", () => {
    expect(
      formatResultDiscussionDraft("Let’s discuss this update.", {
        title: "Build summary",
        preview: "All 12 tests passed.\nReady for release.",
      }),
    ).toBe(
      "Let’s discuss this update.\n\n> Build summary\n> All 12 tests passed.\n> Ready for release.",
    );

    expect(
      formatResultDiscussionDraft("Let’s discuss this update.", {
        title: "Build summary",
        preview: "Build summary",
      }),
    ).toBe("Let’s discuss this update.\n\n> Build summary");
  });
});
