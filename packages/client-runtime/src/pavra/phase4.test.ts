import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { pavraMemoryCopy } from "@t3tools/shared/pavra/memoryCopy";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import { describe, expect, it } from "vite-plus/test";
import {
  isPavraExecutableIdeasSupported,
  isPavraGoalBookkeepingSupported,
  isPavraInteractiveSpacesSupported,
  isPavraMemorySupported,
  isPavraMuseSupported,
  isPavraProactiveOutreachSupported,
  isPavraProactiveSupported,
  pavraHostCapabilities,
} from "./capabilities.ts";
import { applyGoalStarterToDraft, goalStarterCategories } from "./goalStarters.ts";
import { memoryEvidenceSourceLabel, memoryVersionStatsLabel } from "./memory.ts";
import { groupCompletedGoalsByMonth } from "./pavraDateGrouping.ts";
import { buildGoalProgressSummary, goalTrackingFor } from "./tracking.ts";
import {
  partitionedSidebarChats,
  workspaceDrawerRows,
  type AssistantSession,
} from "./workspace.ts";

const identityResolve = ((value: unknown) =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && "d" in value
      ? String((value as { d: unknown }).d)
      : "") as Parameters<typeof pavraProactiveCopy>[0];

describe("Pavra Phase 4 client helpers", () => {
  it("provides all 7 Muse goal starter categories in exact Muse order with templates and discuss prompts", () => {
    const copy = pavraProactiveCopy(identityResolve);
    const starters = goalStarterCategories(copy);
    expect(starters.map((s) => s.id)).toEqual([
      "health",
      "relationships",
      "finance",
      "career",
      "interests",
      "productivity",
      "custom",
    ]);
    expect(starters.find((s) => s.id === "interests")?.label).toBe("Interests");
    expect(starters.find((s) => s.id === "custom")?.label).toBe("Something else");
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

  it("centralizes pavraMemory, pavraProactive, and pavraMuse capability negotiation with legacy host fallback (Astra P3-22)", () => {
    // Modern coordinator host with Muse strict alignment
    expect(
      pavraHostCapabilities({
        pavraAssistant: true,
        pavraWorkspace: true,
        pavraJournal: true,
        pavraMemory: true,
        pavraProactive: true,
        pavraMuse: true,
      }),
    ).toEqual({
      assistant: true,
      workspace: true,
      journal: true,
      memory: true,
      proactive: true,
      proactiveOutreach: false,
      executableIdeas: false,
      goalBookkeeping: false,
      interactiveSpaces: false,
      muse: true,
    });

    // Older 2.12/2.13/2.16 host lacking pavraMuse
    const legacy213 = {
      pavraAssistant: true as const,
      pavraWorkspace: true as const,
      pavraJournal: true as const,
    };
    expect(isPavraMemorySupported(legacy213)).toBe(false);
    expect(isPavraProactiveSupported(legacy213)).toBe(false);
    expect(isPavraMuseSupported(legacy213)).toBe(false);

    // Member machine never advertises personal assistant memory/proactive/muse
    expect(
      isPavraProactiveSupported({
        pavraProactive: true,
        pavraMachine: { role: "member" } as never,
      }),
    ).toBe(false);
    expect(
      isPavraMuseSupported({
        pavraMuse: true,
        pavraMachine: { role: "member" } as never,
      }),
    ).toBe(false);
    expect(isPavraMemorySupported(null)).toBe(false);
    expect(isPavraProactiveSupported(undefined)).toBe(false);
  });

  it("groups completed goals by month and partitions pinned/active/archived sidebar chats", () => {
    const groups = groupCompletedGoalsByMonth(
      [
        { id: "g1", completedAt: "2026-12-20T08:00:00.000Z" },
        { id: "g2", completedAt: "2026-11-05T08:00:00.000Z" },
        { id: "g3", completedAt: "2026-12-02T08:00:00.000Z" },
      ],
      (g) => g.completedAt,
      { locale: "en-US", timeZone: "UTC", undatedLabel: "Earlier" },
    );
    expect(groups.map((g) => g.key)).toEqual(["2026-12", "2026-11"]);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["g1", "g3"]);

    const c1 = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
    const c2 = ThreadId.make("pavra-assistant-side-22222222-2222-4222-8222-222222222222");
    const c3 = ThreadId.make("pavra-assistant-side-33333333-3333-4333-8333-333333333333");
    const parts = partitionedSidebarChats([
      {
        threadId: c1,
        title: "Pin 2",
        spaceId: null,
        archived: false,
        updatedAt: "2026-12-25T00:00:00.000Z",
        pinned: true,
        pinOrder: 1,
      },
      {
        threadId: c2,
        title: "Pin 1",
        spaceId: null,
        archived: false,
        updatedAt: "2026-12-24T00:00:00.000Z",
        pinned: true,
        pinOrder: 0,
      },
      {
        threadId: c3,
        title: "Archived",
        spaceId: null,
        archived: true,
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
    ]);
    expect(parts.pinned.map((c) => c.threadId)).toEqual([c2, c1]);
    expect(parts.active.length).toBe(0);
    expect(parts.archived.map((c) => c.threadId)).toEqual([c3]);
  });

  it("never overwrites user-typed goal fields when applying starter templates (Opus UI #7)", () => {
    const copy = pavraProactiveCopy(identityResolve);
    const starters = goalStarterCategories(copy);
    const health = starters.find((s) => s.id === "health")!;
    const career = starters.find((s) => s.id === "career")!;
    const custom = starters.find((s) => s.id === "custom")!;

    // Empty fields get prefilled.
    const step1 = applyGoalStarterToDraft({ title: "", detail: "" }, health, null);
    expect(step1.nextForm.title).toBe(health.title);
    expect(step1.nextForm.detail).toBe(health.detail);

    // Untouched template swaps cleanly to next category.
    const step2 = applyGoalStarterToDraft(step1.nextForm, career, step1.nextTemplate);
    expect(step2.nextForm.title).toBe(career.title);
    expect(step2.nextForm.detail).toBe(career.detail);

    // User-edited title is preserved while untouched detail still updates.
    const step3 = applyGoalStarterToDraft(
      { title: "My custom plan", detail: step2.nextForm.detail },
      health,
      step2.nextTemplate,
    );
    expect(step3.nextForm.title).toBe("My custom plan");
    expect(step3.nextForm.detail).toBe(health.detail);

    // Picking Custom clears only untouched template fields and preserves user edits.
    const step4 = applyGoalStarterToDraft(
      { title: "My custom plan", detail: step3.nextForm.detail },
      custom,
      step3.nextTemplate,
    );
    expect(step4.nextForm.title).toBe("My custom plan");
    expect(step4.nextForm.detail).toBe("");
  });

  it("localizes memory evidence source kinds and version line/char stats (Opus UI #4)", () => {
    const mcopy = pavraMemoryCopy(identityResolve);
    expect(memoryEvidenceSourceLabel("message", mcopy)).toBe("Chat message");
    expect(memoryEvidenceSourceLabel("note", mcopy)).toBe("Private note");
    expect(memoryEvidenceSourceLabel("task", mcopy)).toBe("Task");
    expect(memoryEvidenceSourceLabel("memory", mcopy)).toBe("Memory notes");
    expect(memoryEvidenceSourceLabel("summary", mcopy)).toBe("Shared summary");
    expect(memoryVersionStatsLabel(12, 420, mcopy)).toBe("12 lines · 420 chars");
  });

  it("negotiates pavraProactiveOutreach capability cleanly for Phase 2A and legacy 2.18.1 hosts", () => {
    expect(isPavraProactiveOutreachSupported(null)).toBe(false);
    expect(isPavraProactiveOutreachSupported({ pavraJournal: true })).toBe(false);
    expect(isPavraProactiveOutreachSupported({ pavraProactiveOutreach: true })).toBe(true);
    expect(
      pavraHostCapabilities({
        pavraJournal: true,
        pavraMemory: true,
        pavraProactive: true,
        pavraMuse: true,
        pavraProactiveOutreach: true,
      }),
    ).toMatchObject({
      proactive: true,
      memory: true,
      muse: true,
      proactiveOutreach: true,
    });
    expect(
      pavraHostCapabilities({
        pavraJournal: true,
        pavraMemory: true,
        pavraProactive: true,
        pavraMuse: true,
      }),
    ).toMatchObject({
      proactive: true,
      memory: true,
      muse: true,
      proactiveOutreach: false,
      executableIdeas: false,
      goalBookkeeping: false,
    });
  });

  it("negotiates Phase 2B pavraExecutableIdeas and pavraGoalBookkeeping capabilities cleanly across coordinator, v2.18.1, and member hosts", () => {
    expect(isPavraExecutableIdeasSupported(null)).toBe(false);
    expect(isPavraGoalBookkeepingSupported(null)).toBe(false);
    expect(isPavraExecutableIdeasSupported({ pavraJournal: true })).toBe(false);
    expect(isPavraGoalBookkeepingSupported({ pavraWorkspace: true })).toBe(false);

    const phase2bCoordinator = {
      pavraAssistant: true,
      pavraWorkspace: true,
      pavraJournal: true,
      pavraExecutableIdeas: true,
      pavraGoalBookkeeping: true,
      pavraMachine: {
        role: "coordinator",
        id: "a".repeat(64),
        name: "Spark",
        supervisorThreadId: ThreadId.make("pavra-supervisor-spark"),
      },
    } as const;
    expect(isPavraExecutableIdeasSupported(phase2bCoordinator)).toBe(true);
    expect(isPavraGoalBookkeepingSupported(phase2bCoordinator)).toBe(true);
    expect(pavraHostCapabilities(phase2bCoordinator)).toMatchObject({
      executableIdeas: true,
      goalBookkeeping: true,
    });

    const memberHost = {
      pavraExecutableIdeas: true,
      pavraGoalBookkeeping: true,
      pavraMachine: {
        role: "member",
        id: "b".repeat(64),
        name: "Mac",
        supervisorThreadId: ThreadId.make("pavra-supervisor-mac"),
      },
    } as const;
    expect(isPavraExecutableIdeasSupported(memberHost)).toBe(false);
    expect(isPavraGoalBookkeepingSupported(memberHost)).toBe(false);
    expect(pavraHostCapabilities(memberHost)).toMatchObject({
      executableIdeas: false,
      goalBookkeeping: false,
      interactiveSpaces: false,
    });
  });

  it("negotiates Phase 3B pavraInteractiveSpaces cleanly across coordinator, v2.18.1, and member hosts", () => {
    expect(isPavraInteractiveSpacesSupported(null)).toBe(false);
    expect(isPavraInteractiveSpacesSupported(undefined)).toBe(false);
    expect(isPavraInteractiveSpacesSupported({ pavraJournal: true, pavraWorkspace: true })).toBe(
      false,
    );

    const coordinator = {
      pavraAssistant: true,
      pavraWorkspace: true,
      pavraJournal: true,
      pavraInteractiveSpaces: true,
      pavraMachine: {
        role: "coordinator",
        id: "a".repeat(64),
        name: "Spark",
        supervisorThreadId: ThreadId.make("pavra-supervisor-spark"),
      },
    } as const;
    expect(isPavraInteractiveSpacesSupported(coordinator)).toBe(true);
    expect(pavraHostCapabilities(coordinator).interactiveSpaces).toBe(true);

    const member = {
      pavraInteractiveSpaces: true,
      pavraMachine: {
        role: "member",
        id: "b".repeat(64),
        name: "Mac",
        supervisorThreadId: ThreadId.make("pavra-supervisor-mac"),
      },
    } as const;
    expect(isPavraInteractiveSpacesSupported(member)).toBe(false);
    expect(pavraHostCapabilities(member).interactiveSpaces).toBe(false);
  });
});
