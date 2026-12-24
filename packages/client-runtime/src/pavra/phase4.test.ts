import {
  EnvironmentId,
  ThreadId,
  type PavraTaskSummary,
  type PavraWorkspace,
} from "@t3tools/contracts";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { describe, expect, it } from "vite-plus/test";
import { goalStarterCategories } from "./goalStarters.ts";
import { buildGoalProgressSummary, goalTrackingFor } from "./tracking.ts";
import { workspaceDrawerRows, type AssistantSession } from "./workspace.ts";

const identityResolve = ((value: unknown) =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && "d" in value
      ? String((value as { d: unknown }).d)
      : "") as Parameters<typeof pavraProactiveCopy>[0];

describe("Pavra Phase 4 client helpers", () => {
  it("provides all 7 Muse goal starter categories with templates and discuss prompts", () => {
    const copy = pavraProactiveCopy(identityResolve);
    const starters = goalStarterCategories(copy);
    expect(starters.map((s) => s.id)).toEqual([
      "health",
      "career",
      "finance",
      "relationships",
      "learning",
      "productivity",
      "custom",
    ]);
    for (const starter of starters) {
      expect(starter.label.length).toBeGreaterThan(0);
      expect(starter.discussPrompt.length).toBeGreaterThan(0);
      if (starter.id !== "custom") {
        expect(starter.title.length).toBeGreaterThan(0);
        expect(starter.detail.length).toBeGreaterThan(0);
      } else {
        expect(starter.title).toBe("");
      }
    }
  });

  it("builds a deterministic Goal Progress Summary without LLM calls", () => {
    const mainId = ThreadId.make("pavra-assistant-main");
    const goalId = "11111111-1111-4111-8111-111111111111";
    const child1 = "22222222-2222-4222-8222-222222222222";
    const child2 = "33333333-3333-4333-8333-333333333333";
    const task1 = "a".repeat(64);
    const task2 = "b".repeat(64);

    const workspace: PavraWorkspace = {
      version: 1,
      revision: 3,
      mainThreadId: mainId,
      goalTracking: true,
      displayName: "Pavra",
      preferences: "",
      reactions: [],
      spaces: [],
      chats: [],
      saved: [],
      goals: [
        {
          id: goalId,
          title: "Ship Pavra 2.14",
          detail: "Complete Phase 3 and Phase 4 cleanly",
          spaceId: null,
          completed: false,
          source: null,
          updatedAt: "2026-12-25T00:00:00.000Z",
          followUp: {
            startAt: "2026-12-26T09:00:00.000Z",
            timeZone: "Asia/Shanghai",
            repeat: "daily",
            threadId: mainId,
            state: "scheduled",
            nextAt: "2026-12-26T09:00:00.000Z",
          },
        },
        {
          id: child1,
          parentId: goalId,
          title: "Finish Phase 3",
          detail: "",
          spaceId: null,
          completed: true,
          source: null,
          updatedAt: "2026-12-25T00:01:00.000Z",
        },
        {
          id: child2,
          parentId: goalId,
          title: "Finish Phase 4",
          detail: "",
          spaceId: null,
          completed: false,
          source: null,
          updatedAt: "2026-12-25T00:02:00.000Z",
        },
      ],
      activity: {
        threadId: mainId,
        proposals: [],
        events: [],
        links: [
          { goalId, taskId: task1, title: "Verify memory tests" },
          { goalId, taskId: task2, title: "Build Android APK" },
        ],
      },
      tracking: {
        threadId: mainId,
        watches: [
          {
            goalId,
            schedule: {
              startAt: "2026-12-25T18:00:00.000Z",
              timeZone: "Asia/Shanghai",
              repeat: "daily",
            },
            nextAt: "2026-12-25T18:00:00.000Z",
            paused: false,
            staleDays: 3,
          },
        ],
        checks: [
          {
            goalId,
            at: "2026-12-25T01:00:00.000Z",
            scheduledFor: null,
            progress: "atRisk",
            waiting: 1,
            failed: 0,
            stalled: 0,
            openChildren: 1,
            totalChildren: 2,
            reminderDue: false,
          },
        ],
      },
    };

    const session = {
      threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: mainId },
      workspace,
      tasksSupported: true,
    } as unknown as AssistantSession;

    const tasks: readonly PavraTaskSummary[] = [
      {
        id: task1,
        machineId: "1".repeat(64),
        machineName: "Mac",
        workerName: "mem-check",
        title: "Verify memory tests",
        reportPreview: "All 125 tests passed",
        status: "completed",
        updatedAt: "2026-12-25T00:50:00.000Z",
        unreachable: false,
      },
      {
        id: task2,
        machineId: "2".repeat(64),
        machineName: "Mac",
        workerName: "android-apk",
        title: "Build Android APK",
        status: "waiting",
        pendingAttention: "approval",
        updatedAt: "2026-12-25T01:05:00.000Z",
        unreachable: false,
      },
    ];

    const tracking = goalTrackingFor(session, goalId);
    const summary = buildGoalProgressSummary({
      goal: workspace.goals[0]!,
      tracking,
      tasks,
    });

    expect(summary.subgoals).toEqual({ done: 1, total: 2, percent: 50 });
    expect(summary.verdict).toBe("atRisk");
    expect(summary.checkedAt).toBe("2026-12-25T01:00:00.000Z");
    // Picks earlier upcoming reminder/watch timestamp (watch at 18:00 vs reminder next day 09:00)
    expect(summary.upcomingReminderAt).toBe("2026-12-25T18:00:00.000Z");
    expect(summary.linkedTasks.total).toBe(2);
    expect(summary.linkedTasks.completed).toBe(1);
    expect(summary.linkedTasks.waiting).toBe(1);
    expect(summary.linkedTasks.recent[0]?.workerName).toBe("android-apk");
  });

  it("filters unread side chats cleanly in workspaceDrawerRows", () => {
    const mainId = ThreadId.make("pavra-assistant-main");
    const sideUnread = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
    const sideRead = ThreadId.make("pavra-assistant-side-22222222-2222-4222-8222-222222222222");
    const workspace: PavraWorkspace = {
      version: 1,
      revision: 1,
      mainThreadId: mainId,
      displayName: "Pavra",
      preferences: "",
      reactions: [],
      spaces: [],
      goals: [],
      saved: [],
      chats: [
        {
          threadId: sideUnread,
          title: "Unread build chat",
          spaceId: null,
          archived: false,
          updatedAt: "2026-12-25T00:00:00.000Z",
          unread: true,
          unreadCount: 1,
        },
        {
          threadId: sideRead,
          title: "Read planning chat",
          spaceId: null,
          archived: false,
          updatedAt: "2026-12-25T00:00:00.000Z",
        },
      ],
    };

    const all = workspaceDrawerRows(workspace, null, "", false, false);
    expect(all.unreadChatCount).toBe(1);
    expect(all.unreadOnly).toBe(false);
    expect(all.chats.length).toBe(2);

    const onlyUnread = workspaceDrawerRows(workspace, null, "", false, true);
    expect(onlyUnread.unreadChatCount).toBe(1);
    expect(onlyUnread.unreadOnly).toBe(true);
    expect(onlyUnread.chats.map((c) => c.threadId)).toEqual([sideUnread]);
  });
});
