import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import {
  markGoalsDue,
  nextGoalReminder,
  projectGoals,
  updateGoals,
  validGoalTree,
} from "./goalTracking.ts";

const owner = ThreadId.make("pavra-assistant-main");
const other = ThreadId.make("pavra-assistant-side-b");
const now = "2026-10-30T06:00:00.000Z";
const first = "2026-10-31T05:30:00.000Z";
const root = {
  action: "goal",
  id: "a",
  title: "发布",
  spaceId: null,
  completed: false,
  detail: "",
  source: null,
} as const;
const child = {
  ...root,
  action: "planGoal",
  id: "b",
  title: "测试",
  parentId: root.id,
  schedule: { startAt: first, timeZone: "America/New_York", repeat: "daily" },
} as const;
const control = { action: "goalReminder", id: child.id } as const;
type Goals = PavraWorkspace["goals"];

function write(goals: Goals, change: Parameters<typeof updateGoals>[1], at = now) {
  const result = updateGoals(goals, change, owner, at);
  if (!result.ok) throw new Error(result.message);
  expect(validGoalTree(result.goals)).toBe(true);
  return result.goals;
}

const initial = write([], root);
const tree = write(initial, child);
describe("Pavra goal tracking", () => {
  it("keeps subgoals one level deep and in their parent's space", () => {
    for (const change of [
      { ...child, parentId: "gone" },
      { ...child, spaceId: "elsewhere" },
      { ...child, id: "c", parentId: child.id },
      { ...child, id: "d", parentId: "d" },
      { ...child, id: root.id, parentId: child.id },
      { ...root, completed: true },
    ])
      expect(updateGoals(tree, change, owner, now).ok).toBe(false);
    expect(validGoalTree([{ ...tree[0]!, parentId: child.id }, tree[1]!])).toBe(false);
    expect(validGoalTree([{ ...tree[1]! }])).toBe(false);
    const moved = write(tree, { ...root, spaceId: "new" });
    expect(moved.map((g) => g.spaceId)).toEqual(["new", "new"]);
    const detached = write(moved, { action: "removeGoal", id: root.id });
    expect(detached).toEqual([
      expect.objectContaining({ id: child.id, spaceId: "new", followUp: tree[1]!.followUp }),
    ]);
    expect(detached[0]?.parentId).toBeUndefined();
    expect(write(detached, { action: "removeGoal", id: root.id })).toBe(detached);
  });

  it("accepts legacy edits without losing the plan and only completes explicitly", () => {
    const edited = write(tree, { ...root, id: child.id, title: "测试安卓" });
    expect(edited[1]!.parentId).toBe(root.id);
    expect(edited[1]!.followUp).toEqual(tree[1]!.followUp);
    const done = write(edited, { ...root, id: child.id, completed: true });
    expect(done[1]?.followUp).toBeUndefined();
    expect(done[0]?.completed).toBe(false);
    const finished = write(done, { ...root, completed: true });
    expect(updateGoals(finished, { ...root, id: child.id }, owner, now).ok).toBe(false);
    const reopened = write(write(finished, root), { ...root, id: child.id });
    expect(reopened[1]?.completed).toBe(false);
    expect(reopened[1]?.followUp).toBeUndefined();
  });

  it("validates calendar dates and the time zone before storing", () => {
    for (const schedule of [
      { ...child.schedule, timeZone: "Invalid/City" },
      { ...child.schedule, startAt: now },
      { ...child.schedule, startAt: "2027-02-31T12:00:00.000Z" },
      { ...child.schedule, startAt: "2026-10-29T06:00:00.000Z" },
    ])
      expect(updateGoals(initial, { ...child, schedule }, owner, now).ok).toBe(false);
    expect(updateGoals(initial, { ...child, completed: true }, owner, now).ok).toBe(false);
    expect(validGoalTree([{ ...initial[0]!, followUpElsewhere: true }])).toBe(false);
  });

  it("does not let another chat see, move or answer the reminder", () => {
    const due = markGoalsDue(tree, first);
    expect(projectGoals(due, owner)).toEqual(due);
    const otherView = projectGoals(due, other);
    expect(otherView[1]?.followUpElsewhere).toBe(true);
    expect(otherView[1]?.followUp).toBeUndefined();
    expect(JSON.stringify(otherView)).not.toContain(owner);
    for (const response of ["acknowledge", "snooze", "pause", "resume", "cancel"] as const)
      expect(updateGoals(due, { ...control, response }, other, first).ok).toBe(false);
    expect(updateGoals(due, child, other, now).ok).toBe(false);
  });

  it("delivers once across a repeated hour and keeps the original wall time after snooze", () => {
    expect(nextGoalReminder(tree)).toBe(Date.parse(first));
    expect(markGoalsDue(tree, now)).toBe(tree);
    const due = markGoalsDue(tree, first);
    expect(nextGoalReminder(due)).toBe(Infinity);
    expect(markGoalsDue(due, first)).toBe(due);
    const snoozed = write(due, { ...control, response: "snooze" }, first);
    const later = "2026-10-31T06:30:00.000Z";
    expect(snoozed[1]?.followUp?.nextAt).toBe(later);
    expect(updateGoals(snoozed, { ...control, response: "snooze" }, owner, first).ok).toBe(false);
    const ack = { ...control, response: "acknowledge" } as const;
    const tomorrow = write(markGoalsDue(snoozed, later), ack, later);
    expect(tomorrow[1]?.followUp).toMatchObject({
      nextAt: "2026-11-01T05:30:00.000Z",
      acknowledgedAt: later,
    });
    const fallback = "2026-11-01T06:10:00.000Z";
    const next = write(markGoalsDue(tomorrow, fallback), ack, fallback);
    expect(next[1]?.followUp?.nextAt).toBe("2026-11-02T06:30:00.000Z");
  });

  it("coalesces missed weekly slots after downtime, skips paused repeats and cancels", () => {
    const weekly = write(initial, { ...child, schedule: { ...child.schedule, repeat: "weekly" } });
    const offline = "2026-12-08T16:30:00.000Z";
    const next = write(
      markGoalsDue(weekly, offline),
      { ...control, response: "acknowledge" },
      offline,
    );
    const paused = write(weekly, { ...control, response: "pause" });
    expect(markGoalsDue(paused, offline)).toBe(paused);
    const resumed = write(paused, { ...control, response: "resume" }, offline);
    expect(resumed[1]?.followUp?.nextAt).toBe("2026-12-12T06:30:00.000Z");
    expect(resumed[1]?.followUp?.nextAt).toBe(next[1]?.followUp?.nextAt);
    const cancelled = write(resumed, { ...control, response: "cancel" }, offline);
    expect(nextGoalReminder(cancelled)).toBe(Infinity);
    expect(cancelled[1]?.completed).toBe(false);
  });

  it("restores an overdue one-off without reactivating an acknowledged reminder", () => {
    const once = write(initial, { ...child, schedule: { ...child.schedule, repeat: "once" } });
    const paused = write(once, { ...control, response: "pause" });
    const due = write(paused, { ...control, response: "resume" }, first);
    expect(due[1]?.followUp?.state).toBe("due");
    const ack = write(due, { ...control, response: "acknowledge" }, first);
    expect(ack[1]?.followUp).toMatchObject({ state: "acknowledged", acknowledgedAt: first });
    expect(markGoalsDue(ack, "2026-12-01T00:00:00.000Z")).toBe(ack);
    expect(updateGoals(ack, { ...control, response: "resume" }, owner, first).ok).toBe(false);
  });

  it("reorders siblings, reparents one-level subgoals, inherits parent space and rejects invalid moves", () => {
    const g1 = write([], { ...root, id: "g1", title: "一", spaceId: "s1" });
    const g2 = write(g1, { ...root, id: "g2", title: "二", spaceId: "s2" });
    const g3 = write(g2, { ...root, id: "g3", title: "三", spaceId: "s1" });

    // Reorder top-level siblings: move g3 before g1.
    const movedUp = write(g3, { action: "reorderGoal", id: "g3", parentId: null, beforeId: "g1" });
    expect(movedUp.map((g) => g.id)).toEqual(["g3", "g1", "g2"]);
    // No-op when already in exact same position.
    expect(
      write(movedUp, { action: "reorderGoal", id: "g3", parentId: null, beforeId: "g1" }),
    ).toBe(movedUp);
    expect(
      write(movedUp, { action: "reorderGoal", id: "g2", parentId: null, beforeId: null }),
    ).toBe(movedUp);

    // Move g2 into g1 as a subgoal -> inherits g1's spaceId ("s1").
    const nested = write(
      movedUp,
      { action: "reorderGoal", id: "g2", parentId: "g1", beforeId: null },
      first,
    );
    const g2Nested = nested.find((g) => g.id === "g2")!;
    expect(g2Nested.parentId).toBe("g1");
    expect(g2Nested.spaceId).toBe("s1");
    expect(g2Nested.updatedAt).toBe(first);

    // Cannot nest into a subgoal, into self, or nest a goal that already has children.
    for (const invalid of [
      { action: "reorderGoal" as const, id: "g3", parentId: "g2", beforeId: null },
      { action: "reorderGoal" as const, id: "g3", parentId: "g3", beforeId: null },
      { action: "reorderGoal" as const, id: "g1", parentId: "g3", beforeId: null },
      { action: "reorderGoal" as const, id: "g3", parentId: null, beforeId: "g3" },
      { action: "reorderGoal" as const, id: "g3", parentId: null, beforeId: "g2" },
      { action: "reorderGoal" as const, id: "missing", parentId: null, beforeId: null },
    ]) {
      expect(updateGoals(nested, invalid, owner, now).ok).toBe(false);
    }

    // Cannot nest an active goal under a completed parent.
    const completedG3 = write(nested, {
      ...root,
      id: "g3",
      title: "三",
      spaceId: "s1",
      completed: true,
    });
    expect(
      updateGoals(
        completedG3,
        { action: "reorderGoal", id: "g2", parentId: "g3", beforeId: null },
        owner,
        now,
      ).ok,
    ).toBe(false);

    // Reject cross-completion-group beforeId on top-level reorder.
    expect(
      updateGoals(
        completedG3,
        { action: "reorderGoal", id: "g2", parentId: null, beforeId: "g3" },
        owner,
        now,
      ).ok,
    ).toBe(false);

    // Promote subgoal back to top-level before g1.
    const promoted = write(
      nested,
      { action: "reorderGoal", id: "g2", parentId: null, beforeId: "g1" },
      first,
    );
    expect(promoted.find((g) => g.id === "g2")?.parentId).toBeUndefined();
    expect(promoted.map((g) => g.id)).toEqual(["g3", "g2", "g1"]);

    // Repeating an already-satisfied reorder is an idempotent no-op.
    const repeated = updateGoals(
      promoted,
      { action: "reorderGoal", id: "g2", parentId: null, beforeId: "g1" },
      owner,
      now,
    );
    expect(repeated.ok).toBe(true);
    if (repeated.ok) expect(repeated.goals).toBe(promoted);
  });
});
