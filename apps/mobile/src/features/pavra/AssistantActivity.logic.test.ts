import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraGoalTaskLink,
  PavraPlanProposal,
  PavraWorkspace,
} from "@t3tools/contracts/pavraWorkspace";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluatePlanProposal,
  formatProposalSchedule,
  scheduleInDeviceTime,
} from "@t3tools/client-runtime/pavra/planReview";
import {
  activeTasksByMachine,
  linkedGoalsForTask,
  linkedTasksForGoal,
  resolveActivitySheetTab,
  resolveProposalViewSelection,
  unlinkedGoalsForTask,
} from "./AssistantActivity.logic";

const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const GOAL_1 = "11111111-1111-4111-8111-111111111111";
const GOAL_2 = "22222222-2222-4222-8222-222222222222";
const SUBGOAL_1 = "33333333-3333-4333-8333-333333333333";
const SPACE_1 = "44444444-4444-4444-8444-444444444444";
const TASK_1 = "a".repeat(64);
const TASK_2 = "b".repeat(64);
const PROPOSAL_1 = "c".repeat(64);
const PROPOSAL_2 = "d".repeat(64);
const NOW_MS = Date.parse("2026-12-15T12:00:00.000Z");

function makeWorkspace(overrides: Partial<PavraWorkspace> = {}): PavraWorkspace {
  return {
    version: 1,
    revision: 4,
    mainThreadId: MAIN_THREAD,
    goalTracking: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [
      { id: SPACE_1, title: "Travel", projectId: null, updatedAt: "2026-12-14T10:00:00.000Z" },
    ],
    chats: [
      {
        threadId: SIDE_THREAD,
        title: "Trip prep",
        spaceId: SPACE_1,
        archived: false,
        updatedAt: "2026-12-14T10:00:00.000Z",
      },
    ],
    goals: [
      {
        id: GOAL_1,
        title: "Book train tickets",
        detail: "Check morning departures",
        spaceId: SPACE_1,
        completed: false,
        source: null,
        updatedAt: "2026-12-14T10:00:00.000Z",
        followUp: {
          startAt: "2026-12-16T09:00:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "once",
          threadId: MAIN_THREAD,
          state: "scheduled",
          nextAt: "2026-12-16T09:00:00.000Z",
        },
      },
      {
        id: GOAL_2,
        title: "Pack adapter",
        detail: "",
        spaceId: null,
        completed: false,
        source: null,
        updatedAt: "2026-12-14T11:00:00.000Z",
      },
    ],
    saved: [],
    activity: {
      threadId: MAIN_THREAD,
      proposals: [],
      events: [],
      links: [{ goalId: GOAL_1, taskId: TASK_1, title: "Check ticket prices" }],
    },
    ...overrides,
  };
}

function makeProposal(overrides: Partial<PavraPlanProposal> = {}): PavraPlanProposal {
  return {
    id: PROPOSAL_1,
    action: "update",
    createdAt: "2026-12-15T11:30:00.000Z",
    goalId: GOAL_1,
    title: "Book high-speed train tickets",
    detail: "Compare 08:00 and 09:00 trains",
    ...overrides,
  };
}

describe("AssistantActivity.logic", () => {
  it("evaluates before/after updates including clearing descriptions and resolving context", () => {
    const workspace = makeWorkspace();
    const updated = evaluatePlanProposal(makeProposal(), workspace, MAIN_THREAD, false, NOW_MS);
    expect(updated).toMatchObject({
      titleChanged: true,
      detailChange: "updated",
      blockReason: null,
      canAccept: true,
      canDismiss: true,
      hasReminderRisk: false,
      isLinkAction: false,
      showSharedScope: true,
    });
    expect(updated.currentGoal?.title).toBe("Book train tickets");
    expect(updated.space?.title).toBe("Travel");

    const cleared = evaluatePlanProposal(
      makeProposal({ title: "Book train tickets", detail: "" }),
      workspace,
      MAIN_THREAD,
      false,
      NOW_MS,
    );
    expect(cleared.titleChanged).toBe(false);
    expect(cleared.detailChange).toBe("cleared");
    expect(cleared.canAccept).toBe(true);
  });

  it("blocks confirming stale, expired, and archived proposals while keeping dismiss allowed", () => {
    const workspace = makeWorkspace();

    const stale = evaluatePlanProposal(
      makeProposal({ stale: true }),
      workspace,
      MAIN_THREAD,
      false,
      NOW_MS,
    );
    expect(stale).toMatchObject({ blockReason: "stale", canAccept: false, canDismiss: true });

    const expired = evaluatePlanProposal(
      makeProposal({
        action: "setReminder",
        title: "Book train tickets",
        detail: undefined,
        schedule: {
          startAt: "2026-12-15T11:59:00.000Z",
          timeZone: "Asia/Shanghai",
          repeat: "once",
        },
      }),
      workspace,
      MAIN_THREAD,
      false,
      NOW_MS,
    );
    expect(expired).toMatchObject({ blockReason: "expired", canAccept: false, canDismiss: true });

    const archived = evaluatePlanProposal(makeProposal(), workspace, MAIN_THREAD, true, NOW_MS);
    expect(archived).toMatchObject({ blockReason: "archived", canAccept: false, canDismiss: true });

    const lockedComplete = evaluatePlanProposal(
      makeProposal({ action: "complete", title: "Book train tickets", detail: undefined }),
      makeWorkspace({
        goals: [
          ...workspace.goals,
          {
            id: SUBGOAL_1,
            parentId: GOAL_1,
            title: "Choose seat",
            detail: "",
            spaceId: SPACE_1,
            completed: false,
            source: null,
            updatedAt: "2026-12-14T12:00:00.000Z",
          },
        ],
      }),
      MAIN_THREAD,
      false,
      NOW_MS,
    );
    expect(lockedComplete).toMatchObject({
      blockReason: "stale",
      canAccept: false,
      canDismiss: true,
      hasReminderRisk: true,
    });
  });

  it("formats proposal schedules and falls back safely for unknown time zones", () => {
    const valid = formatProposalSchedule(
      { startAt: "2026-12-16T09:30:00.000Z", timeZone: "UTC", repeat: "daily" },
      "Daily",
      "en-US",
    );
    expect(valid.timeZone).toBe("UTC");
    expect(valid.repeatLabel).toBe("Daily");
    expect(valid.formattedTime).toContain("2026");

    const weekly = formatProposalSchedule(
      { startAt: "2026-12-16T23:30:00.000Z", timeZone: "Asia/Shanghai", repeat: "weekly" },
      "Weekly",
      "en-US",
    );
    expect(weekly.formattedTime).toContain("Thu");
    expect(weekly.formattedTime).toContain("7:30");
    const schedule = {
      startAt: "2026-12-16T23:30:00.000Z",
      timeZone: "Asia/Shanghai",
      repeat: "weekly",
    } as const;
    expect(scheduleInDeviceTime(schedule, "en-US", "America/Los_Angeles")).toContain("Wed");
    expect(scheduleInDeviceTime(schedule, "en-US", "Asia/Shanghai")).toBeNull();
    expect(scheduleInDeviceTime(schedule, "en-US", "Mars/Olympus_Mons")).toBeNull();

    const fallback = formatProposalSchedule(
      { startAt: "2026-12-16T09:30:00.000Z", timeZone: "Mars/Olympus_Mons", repeat: "once" },
      "Once",
      "en-US",
    );
    expect(fallback.formattedTime).toBe("2026-12-16T09:30:00.000Z");
    expect(fallback.timeZone).toBe("Mars/Olympus_Mons");
  });

  it("supports multiple linked tasks per goal and transitions proposal view cleanly", () => {
    const workspace = makeWorkspace();
    const links: readonly PavraGoalTaskLink[] = [
      { goalId: GOAL_1, taskId: TASK_1, title: "Check ticket prices" },
      { goalId: GOAL_1, taskId: TASK_2, title: "Confirm hotel checkout" },
      { goalId: GOAL_2, taskId: TASK_1, title: "Check ticket prices" },
    ];
    expect(linkedTasksForGoal(links, GOAL_1).map((item) => item.taskId)).toEqual([TASK_1, TASK_2]);
    expect(linkedGoalsForTask(links, workspace.goals, TASK_1).map((item) => item.id)).toEqual([
      GOAL_1,
      GOAL_2,
    ]);
    expect(unlinkedGoalsForTask(links, workspace.goals, TASK_2).map((item) => item.id)).toEqual([
      GOAL_2,
    ]);

    const remaining = [makeProposal({ id: PROPOSAL_2 })];
    expect(
      resolveProposalViewSelection(remaining, { mode: "proposal", proposalId: PROPOSAL_1 }),
    ).toEqual({ mode: "status", tab: "activity", proposalId: null });
    expect(
      resolveProposalViewSelection([], { mode: "proposal", proposalId: PROPOSAL_1 }),
    ).toBeNull();
    expect(
      resolveProposalViewSelection(remaining, {
        mode: "status",
        tab: "activity",
        proposalId: PROPOSAL_1,
      }),
    ).toEqual({ mode: "status", tab: "activity", proposalId: null });
  });

  it("groups only active tasks by machine and falls back when machine overview access is revoked", () => {
    const machineA = "e".repeat(64);
    const machineB = "f".repeat(64);
    const machineMissing = "9".repeat(64);
    const grouped = activeTasksByMachine(
      [
        { id: machineA, name: "Spark", state: "local", lastContactAt: null },
        {
          id: machineB,
          name: "Mac",
          state: "contacted",
          lastContactAt: "2026-12-15T11:00:00.000Z",
        },
      ],
      [
        {
          id: TASK_1,
          machineId: machineB,
          machineName: "Mac",
          title: "Run Android check",
          status: "waiting",
          updatedAt: "2026-12-15T11:30:00.000Z",
          unreachable: false,
        },
        {
          id: TASK_2,
          machineId: machineB,
          machineName: "Mac",
          title: "Finished build",
          status: "completed",
          updatedAt: "2026-12-15T10:00:00.000Z",
          unreachable: false,
        },
        {
          id: PROPOSAL_1,
          machineId: machineMissing,
          machineName: "Old laptop",
          title: "Legacy sync",
          status: "working",
          updatedAt: "2026-12-15T11:45:00.000Z",
          unreachable: true,
        },
      ],
    );
    expect(grouped.totalActive).toBe(2);
    expect(grouped.groups[0]?.active).toEqual([]);
    expect(grouped.groups[1]?.active.map((task) => task.id)).toEqual([TASK_1]);
    expect(grouped.groups[1]?.attentionCount).toBe(1);
    expect(grouped.unassignedActive.map((task) => task.id)).toEqual([PROPOSAL_1]);

    expect(resolveActivitySheetTab("machines", true)).toBe("machines");
    expect(resolveActivitySheetTab("machines", false)).toBe("activity");
    expect(resolveActivitySheetTab("profile", false)).toBe("profile");
  });
});
