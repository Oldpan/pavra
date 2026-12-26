import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_TRACKING_LIMITS } from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import type { StoredWorkspace } from "./assistantWorkspace.ts";
import {
  advanceChatWatchesAfterUnarchive,
  controlGoalWatch,
  nextDueGoalWork,
  projectTracking,
  pruneTrackingForGoalChange,
  retainTracking,
  runDueWatches,
  setGoalWatch,
  validTracking,
} from "./goalChecks.ts";
import type { Outbox } from "./taskLedger.ts";

const BINDING_ID = "00000000-0000-4000-8000-000000000001";
const GOAL_1 = "11111111-1111-4111-8111-111111111111";
const GOAL_2 = "22222222-2222-4222-8222-222222222222";
const CHILD_1 = "33333333-3333-4333-8333-333333333333";
const CHILD_2 = "44444444-4444-4444-8444-444444444444";
const MAIN = ThreadId.make("pavra-assistant-main");
const SIDE = ThreadId.make("pavra-assistant-side-55555555-5555-4555-8555-555555555555");
const MACHINE = "f".repeat(64);
const TASK_1 = "1".repeat(64);
const TASK_2 = "2".repeat(64);
const TASK_3 = "3".repeat(64);
const TASK_OTHER = "4".repeat(64);

const BASE_NOW = "2026-10-30T06:00:00.000Z";
const FIRST_SLOT = "2026-10-31T05:30:00.000Z";

function makeWorkspace(overrides: Partial<StoredWorkspace> = {}): StoredWorkspace {
  return {
    version: 1,
    bindingId: BINDING_ID,
    revision: 0,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [
      {
        threadId: SIDE,
        title: "Side",
        spaceId: null,
        archived: false,
        updatedAt: BASE_NOW,
      },
    ],
    goals: [
      {
        id: GOAL_1,
        title: "Ship release",
        spaceId: null,
        completed: false,
        detail: "",
        source: null,
        updatedAt: BASE_NOW,
      },
    ],
    saved: [],
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<Outbox> = {}): Outbox {
  return {
    id,
    text: "Run check",
    machineId: MACHINE,
    status: "working",
    assistant: MAIN,
    attempted: true,
    returned: false,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function makeUuid(index: number) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

describe("Pavra goal checks", () => {
  it("validates schedules, time zones, limits and persisted integrity", () => {
    const base = makeWorkspace({
      goals: [
        {
          id: GOAL_1,
          title: "Open",
          spaceId: null,
          completed: false,
          detail: "",
          source: null,
          updatedAt: BASE_NOW,
        },
        {
          id: GOAL_2,
          title: "Done",
          spaceId: null,
          completed: true,
          detail: "",
          source: null,
          updatedAt: BASE_NOW,
        },
      ],
    });
    const schedule = { startAt: FIRST_SLOT, timeZone: "Asia/Shanghai", repeat: "daily" } as const;

    for (const bad of [
      { goalId: GOAL_1, schedule: { ...schedule, repeat: "once" as const }, staleDays: 3 as const },
      { goalId: GOAL_1, schedule: { ...schedule, startAt: BASE_NOW }, staleDays: 3 as const },
      {
        goalId: GOAL_1,
        schedule: { ...schedule, startAt: "2026-10-29T06:00:00.000Z" },
        staleDays: 3 as const,
      },
      {
        goalId: GOAL_1,
        schedule: { ...schedule, startAt: "2027-02-31T06:00:00.000Z" },
        staleDays: 3 as const,
      },
      {
        goalId: GOAL_1,
        schedule: { ...schedule, timeZone: "Invalid/City" },
        staleDays: 3 as const,
      },
      { goalId: GOAL_1, schedule: { ...schedule, timeZone: "+08:00" }, staleDays: 3 as const },
      { goalId: GOAL_2, schedule, staleDays: 3 as const },
      { goalId: CHILD_1, schedule, staleDays: 3 as const },
    ]) {
      expect(setGoalWatch(base, MAIN, { action: "setGoalWatch", ...bad }, BASE_NOW).ok).toBe(false);
    }

    // Per-chat watch limit of 32 is isolated per chat; updates at limit remain allowed.
    const manyGoals = Array.from({ length: PAVRA_TRACKING_LIMITS.watches + 1 }, (_, i) => ({
      id: makeUuid(i + 1),
      title: `Goal ${i + 1}`,
      spaceId: null,
      completed: false,
      detail: "",
      source: null,
      updatedAt: BASE_NOW,
    }));
    let full = makeWorkspace({ goals: manyGoals });
    for (let i = 0; i < PAVRA_TRACKING_LIMITS.watches; i += 1) {
      const res = setGoalWatch(
        full,
        MAIN,
        { action: "setGoalWatch", goalId: manyGoals[i]!.id, schedule, staleDays: 3 },
        BASE_NOW,
      );
      if (!res.ok) throw new Error(res.message);
      full = res.next;
    }
    expect(validTracking(full.tracking, full.goals)).toBe(true);
    expect(
      setGoalWatch(
        full,
        MAIN,
        {
          action: "setGoalWatch",
          goalId: manyGoals[PAVRA_TRACKING_LIMITS.watches]!.id,
          schedule,
          staleDays: 3,
        },
        BASE_NOW,
      ).ok,
    ).toBe(false);
    // Updating an existing watch at the limit succeeds and moves it to the front.
    const updated = setGoalWatch(
      full,
      MAIN,
      { action: "setGoalWatch", goalId: manyGoals[0]!.id, schedule, staleDays: 7 },
      BASE_NOW,
    );
    expect(updated.ok && updated.changed).toBe(true);
    if (!updated.ok) throw new Error(updated.message);
    expect(projectTracking(updated.next, MAIN).watches[0]).toMatchObject({
      goalId: manyGoals[0]!.id,
      staleDays: 7,
    });
    // Independent chat still has its own quota on the same shared goal.
    expect(
      setGoalWatch(
        updated.next,
        SIDE,
        { action: "setGoalWatch", goalId: manyGoals[0]!.id, schedule, staleDays: 1 },
        BASE_NOW,
      ).ok,
    ).toBe(true);

    // Persisted integrity rejects invalid alert invariants, completed watches, and orphan checks.
    const validOne = setGoalWatch(
      base,
      MAIN,
      { action: "setGoalWatch", goalId: GOAL_1, schedule, staleDays: 3 },
      BASE_NOW,
    );
    if (!validOne.ok) throw new Error(validOne.message);
    const w = validOne.next.tracking!.watches[0]!;
    expect(
      validTracking({ watches: [{ ...w, alertAt: BASE_NOW }], checks: [] }, validOne.next.goals),
    ).toBe(false);
    expect(
      validTracking(
        {
          watches: [{ ...w, alertAt: BASE_NOW, issueKey: TASK_1, acknowledgedKey: TASK_1 }],
          checks: [],
        },
        validOne.next.goals,
      ),
    ).toBe(false);
    expect(
      validTracking({ watches: [{ ...w, goalId: GOAL_2 }], checks: [] }, validOne.next.goals),
    ).toBe(false);
    expect(
      validTracking(
        {
          watches: [],
          checks: [
            {
              threadId: MAIN,
              goalId: GOAL_1,
              at: BASE_NOW,
              scheduledFor: null,
              progress: "onTrack",
              waiting: 0,
              failed: 0,
              stalled: 0,
              openChildren: 2,
              totalChildren: 1,
              reminderDue: false,
            },
          ],
        },
        validOne.next.goals,
      ),
    ).toBe(false);
  });

  it("evaluates tasks across goal and confirmed subgoals with taskId dedup and strict chat isolation", () => {
    const checkAt = "2026-11-03T06:00:00.000Z"; // 4 days after BASE_NOW
    const freshAt = "2026-11-02T18:00:00.000Z"; // 12h before checkAt
    const workspace = makeWorkspace({
      goals: [
        {
          id: GOAL_1,
          title: "Parent",
          spaceId: null,
          completed: false,
          detail: "",
          source: null,
          updatedAt: BASE_NOW,
          // Foreign reminder must not affect MAIN's check.
          followUp: {
            startAt: FIRST_SLOT,
            timeZone: "Asia/Shanghai",
            repeat: "once",
            threadId: SIDE,
            state: "due",
            nextAt: FIRST_SLOT,
          },
        },
        {
          id: CHILD_1,
          title: "Open child",
          parentId: GOAL_1,
          spaceId: null,
          completed: false,
          detail: "",
          source: null,
          updatedAt: BASE_NOW,
        },
        {
          id: CHILD_2,
          title: "Done child",
          parentId: GOAL_1,
          spaceId: null,
          completed: true,
          detail: "",
          source: null,
          updatedAt: BASE_NOW,
        },
      ],
      planning: {
        // Unconfirmed child proposal must not affect openChildren/totalChildren.
        pending: [
          {
            threadId: MAIN,
            fingerprint: TASK_1,
            before: TASK_1,
            proposal: {
              id: TASK_2,
              action: "create",
              createdAt: BASE_NOW,
              goalId: GOAL_2,
              title: "Unconfirmed child",
              parentId: GOAL_1,
            },
          },
        ],
        receipts: [],
        events: [],
        links: [
          // TASK_1 linked to both parent and child -> counted once.
          { threadId: MAIN, goalId: GOAL_1, taskId: TASK_1, title: "Waiting task" },
          { threadId: MAIN, goalId: CHILD_1, taskId: TASK_1, title: "Waiting task" },
          // TASK_2 linked to child -> counted.
          { threadId: MAIN, goalId: CHILD_1, taskId: TASK_2, title: "Failed task" },
          // TASK_3 linked to parent with no timestamp -> never fabricated as stalled.
          { threadId: MAIN, goalId: GOAL_1, taskId: TASK_3, title: "Legacy active" },
          // TASK_OTHER linked in SIDE -> must never leak into MAIN.
          { threadId: SIDE, goalId: GOAL_1, taskId: TASK_OTHER, title: "Side stalled" },
        ],
      },
    });
    const outbox: readonly Outbox[] = [
      makeTask(TASK_1, { status: "waiting", updatedAt: freshAt }),
      makeTask(TASK_2, { status: "failed", updatedAt: BASE_NOW }),
      // Legacy active task with no updatedAt/history.
      {
        id: TASK_3,
        text: "Legacy",
        machineId: MACHINE,
        status: "working",
        assistant: MAIN,
        attempted: true,
        returned: false,
      },
      makeTask(TASK_OTHER, { assistant: SIDE, status: "working", updatedAt: BASE_NOW }),
    ];

    // Manual check without a watch: uses default 3-day stale threshold, creates no watch/alert.
    const manual = controlGoalWatch(
      workspace,
      MAIN,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      checkAt,
      outbox,
    );
    if (!manual.ok) throw new Error(manual.message);
    const projected = projectTracking(manual.next, MAIN);
    expect(projected.watches).toEqual([]);
    expect(projected.checks).toEqual([
      {
        goalId: GOAL_1,
        at: checkAt,
        scheduledFor: null,
        progress: "atRisk",
        waiting: 1,
        failed: 1,
        stalled: 0,
        openChildren: 1,
        totalChildren: 2,
        reminderDue: false,
      },
    ]);

    // When TASK_1 crosses staleDays (4 days old >= 3), it becomes stalled -> progress is "behind".
    const behind = controlGoalWatch(
      workspace,
      MAIN,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      checkAt,
      [makeTask(TASK_1, { status: "waiting", updatedAt: BASE_NOW })],
    );
    if (!behind.ok) throw new Error(behind.message);
    expect(projectTracking(behind.next, MAIN).checks[0]).toMatchObject({
      progress: "behind",
      waiting: 1,
      stalled: 1,
      failed: 0,
    });

    // Same-chat due reminder on child marks parent check behind with reminderDue=true.
    const withChildDue = makeWorkspace({
      goals: [
        workspace.goals[0]!,
        {
          ...workspace.goals[1]!,
          followUp: {
            startAt: FIRST_SLOT,
            timeZone: "Asia/Shanghai",
            repeat: "once",
            threadId: MAIN,
            state: "due",
            nextAt: FIRST_SLOT,
          },
        },
        workspace.goals[2]!,
      ],
    });
    const dueCheck = controlGoalWatch(
      withChildDue,
      MAIN,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      checkAt,
      [],
    );
    if (!dueCheck.ok) throw new Error(dueCheck.message);
    expect(projectTracking(dueCheck.next, MAIN).checks[0]).toMatchObject({
      progress: "behind",
      reminderDue: true,
      waiting: 0,
      failed: 0,
      stalled: 0,
    });
  });

  it("handles DST fall-back, spring-forward, weekly cadence and offline single catch-up", () => {
    // 1. Fall-back DST: America/New_York repeats 01:00-02:00 on 2026-11-01.
    const fallSchedule = {
      startAt: "2026-10-31T05:30:00.000Z", // 01:30 EDT
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    const setFall = setGoalWatch(
      makeWorkspace(),
      MAIN,
      { action: "setGoalWatch", goalId: GOAL_1, schedule: fallSchedule, staleDays: 3 },
      "2026-10-30T06:00:00.000Z",
    );
    if (!setFall.ok) throw new Error(setFall.message);
    const oct31 = runDueWatches(setFall.next, "2026-10-31T05:30:00.000Z", new Set(), []);
    expect(projectTracking(oct31, MAIN).watches[0]?.nextAt).toBe("2026-11-01T05:30:00.000Z");
    const nov1 = runDueWatches(oct31, "2026-11-01T05:30:00.000Z", new Set(), []);
    // Must not fire a second time at 01:30 EST (06:30Z) on Nov 1; advances to Nov 2 01:30 EST.
    expect(projectTracking(nov1, MAIN).watches[0]?.nextAt).toBe("2026-11-02T06:30:00.000Z");
    expect(runDueWatches(nov1, "2026-11-01T06:30:00.000Z", new Set(), [])).toBe(nov1);

    // 2. Spring-forward DST: America/New_York jumps 02:00 -> 03:00 on 2026-03-08.
    const springSchedule = {
      startAt: "2026-03-07T14:00:00.000Z", // 09:00 EST
      timeZone: "America/New_York",
      repeat: "daily" as const,
    };
    const setSpring = setGoalWatch(
      makeWorkspace(),
      MAIN,
      { action: "setGoalWatch", goalId: GOAL_1, schedule: springSchedule, staleDays: 3 },
      "2026-03-06T12:00:00.000Z",
    );
    if (!setSpring.ok) throw new Error(setSpring.message);
    const mar7 = runDueWatches(setSpring.next, "2026-03-07T14:00:00.000Z", new Set(), []);
    expect(projectTracking(mar7, MAIN).watches[0]?.nextAt).toBe("2026-03-08T13:00:00.000Z");

    // 3. Weekly across DST + multi-week offline collapses to one check.
    const weeklySchedule = {
      startAt: "2026-10-31T05:30:00.000Z", // Saturday 01:30 EDT
      timeZone: "America/New_York",
      repeat: "weekly" as const,
    };
    const setWeekly = setGoalWatch(
      makeWorkspace(),
      MAIN,
      { action: "setGoalWatch", goalId: GOAL_1, schedule: weeklySchedule, staleDays: 3 },
      "2026-10-30T06:00:00.000Z",
    );
    if (!setWeekly.ok) throw new Error(setWeekly.message);
    const sat1 = runDueWatches(setWeekly.next, "2026-10-31T05:30:00.000Z", new Set(), []);
    expect(projectTracking(sat1, MAIN).watches[0]?.nextAt).toBe("2026-11-07T06:30:00.000Z");
    const recovered = runDueWatches(sat1, "2026-11-25T10:00:00.000Z", new Set(), []);
    const tracking = projectTracking(recovered, MAIN);
    expect(tracking.checks).toHaveLength(2);
    expect(tracking.checks[0]).toMatchObject({
      at: "2026-11-25T10:00:00.000Z",
      scheduledFor: "2026-11-07T06:30:00.000Z",
    });
    expect(tracking.watches[0]?.nextAt).toBe("2026-11-28T06:30:00.000Z");
  });

  it("deduplicates acknowledged anomalies, re-alerts after recovery, preserves schedule on manual check and bounds history", () => {
    const schedule = {
      startAt: "2026-11-01T01:00:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "daily" as const,
    };
    const workspace = makeWorkspace({
      planning: {
        pending: [],
        receipts: [],
        events: [],
        links: [{ threadId: MAIN, goalId: GOAL_1, taskId: TASK_1, title: "Build" }],
      },
    });
    const set = setGoalWatch(
      workspace,
      MAIN,
      { action: "setGoalWatch", goalId: GOAL_1, schedule, staleDays: 3 },
      BASE_NOW,
    );
    if (!set.ok) throw new Error(set.message);

    // Day 1 scheduled check sees waiting task -> raises alert.
    const waitingTask = [
      makeTask(TASK_1, { status: "waiting", updatedAt: "2026-10-31T20:00:00.000Z" }),
    ];
    const day1 = runDueWatches(set.next, "2026-11-01T01:00:00.000Z", new Set(), waitingTask);
    expect(projectTracking(day1, MAIN).watches[0]?.alertAt).toBe("2026-11-01T01:00:00.000Z");
    expect(projectTracking(day1, MAIN).watches[0]?.nextAt).toBe("2026-11-02T01:00:00.000Z");

    // Acknowledge clears alertAt and suppresses identical anomaly on Day 2.
    const acked = controlGoalWatch(
      day1,
      MAIN,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "acknowledge" },
      "2026-11-01T02:00:00.000Z",
    );
    if (!acked.ok) throw new Error(acked.message);
    expect(projectTracking(acked.next, MAIN).watches[0]?.alertAt).toBeUndefined();

    const day2 = runDueWatches(acked.next, "2026-11-02T01:00:00.000Z", new Set(), waitingTask);
    expect(projectTracking(day2, MAIN).checks).toHaveLength(2);
    expect(projectTracking(day2, MAIN).watches[0]?.alertAt).toBeUndefined();

    // Manual check does not alter nextAt; when anomaly recovers to onTrack, ack resets.
    const healthyTask = [
      makeTask(TASK_1, { status: "working", updatedAt: "2026-11-02T10:00:00.000Z" }),
    ];
    const manualHealthy = controlGoalWatch(
      day2,
      MAIN,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      "2026-11-02T12:00:00.000Z",
      healthyTask,
    );
    if (!manualHealthy.ok) throw new Error(manualHealthy.message);
    expect(projectTracking(manualHealthy.next, MAIN).watches[0]?.nextAt).toBe(
      "2026-11-03T01:00:00.000Z",
    );
    expect(projectTracking(manualHealthy.next, MAIN).checks[0]?.scheduledFor).toBeNull();

    // Recurrence of the same anomaly after recovery raises a fresh alert.
    const day3 = runDueWatches(
      manualHealthy.next,
      "2026-11-03T01:00:00.000Z",
      new Set(),
      waitingTask,
    );
    expect(projectTracking(day3, MAIN).watches[0]?.alertAt).toBe("2026-11-03T01:00:00.000Z");

    // Check history stays bounded at 96 per chat (most recent first) without evicting another chat.
    const sideCheck = controlGoalWatch(
      day3,
      SIDE,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      "2026-11-03T01:05:00.000Z",
      [],
    );
    if (!sideCheck.ok) throw new Error(sideCheck.message);
    let capped = sideCheck.next;
    const baseCheckAt = DateTime.makeUnsafe("2026-11-03T02:00:00.000Z");
    for (let i = 0; i < PAVRA_TRACKING_LIMITS.checks + 5; i += 1) {
      const at = DateTime.formatIso(DateTime.add(baseCheckAt, { minutes: i }));
      const step = controlGoalWatch(
        capped,
        MAIN,
        { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
        at,
        [],
      );
      if (!step.ok) throw new Error(step.message);
      capped = step.next;
    }
    expect(projectTracking(capped, MAIN).checks).toHaveLength(PAVRA_TRACKING_LIMITS.checks);
    expect(projectTracking(capped, SIDE).checks).toHaveLength(1);
    expect(
      projectTracking(capped, MAIN).checks[0]!.at > projectTracking(capped, MAIN).checks[1]!.at,
    ).toBe(true);
  });

  it("excludes archived chats from scheduling, skips missed slots on unarchive, and prunes on completion/deletion/retirement", () => {
    const schedule = {
      startAt: "2026-11-01T01:00:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "daily" as const,
    };
    const set = setGoalWatch(
      makeWorkspace(),
      SIDE,
      { action: "setGoalWatch", goalId: GOAL_1, schedule, staleDays: 3 },
      BASE_NOW,
    );
    if (!set.ok) throw new Error(set.message);
    const archivedWorkspace: StoredWorkspace = {
      ...set.next,
      chats: set.next.chats.map((chat) =>
        chat.threadId === SIDE ? { ...chat, archived: true } : chat,
      ),
    };
    expect(nextDueGoalWork(archivedWorkspace)).toBe(Infinity);
    expect(runDueWatches(archivedWorkspace, "2026-11-05T10:00:00.000Z", new Set([SIDE]), [])).toBe(
      archivedWorkspace,
    );
    const unarchivedTracking = advanceChatWatchesAfterUnarchive(
      archivedWorkspace.tracking,
      SIDE,
      "2026-11-05T10:00:00.000Z",
    );
    expect(unarchivedTracking?.watches[0]?.nextAt).toBe("2026-11-06T01:00:00.000Z");

    const checked = controlGoalWatch(
      set.next,
      SIDE,
      { action: "controlGoalWatch", goalId: GOAL_1, response: "check" },
      "2026-10-30T07:00:00.000Z",
      [],
    );
    if (!checked.ok) throw new Error(checked.message);
    // Completing stops watches but keeps check history.
    const completed = pruneTrackingForGoalChange(checked.next.tracking, {
      action: "goal",
      id: GOAL_1,
      title: "Ship release",
      spaceId: null,
      completed: true,
      detail: "",
      source: null,
    });
    expect(completed?.watches).toEqual([]);
    expect(completed?.checks).toHaveLength(1);
    // Removing goal removes both watches and check history.
    const removed = pruneTrackingForGoalChange(checked.next.tracking, {
      action: "removeGoal",
      id: GOAL_1,
    });
    expect(removed).toEqual({ watches: [], checks: [] });
    // Retiring chat drops its watches and check history.
    const retained = retainTracking(checked.next.tracking!, MAIN, new Set());
    expect(retained).toEqual({ watches: [], checks: [] });
  });
});
