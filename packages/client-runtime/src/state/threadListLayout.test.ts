import { EnvironmentId, ProviderInstanceId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  isAssistantDispatchedWorkerThread,
  partitionThreadList,
  threadsAlongsidePavraShortcuts,
  resolveThreadSwipeButtons,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("keeps project work, pinned chats and pending decisions visible beside Pavra shortcuts", () => {
  const assistant = {
    ...active!,
    id: ThreadId.make("pavra-assistant-first"),
    projectId: ProjectId.make("pavra-home-first"),
    group: null,
    pinnedAt: null,
    hasPendingUserInput: false,
    hasPendingApprovals: false,
    hasActionableProposedPlan: false,
    pendingSubagentRequest: null,
  };
  const supervisor = { ...assistant, id: ThreadId.make("pavra-supervisor-machine") };
  const worker = {
    ...assistant,
    id: ThreadId.make("pavra-worker-project"),
    projectId: ProjectId.make("project"),
  };
  const rows = [assistant, supervisor, worker];
  expect(threadsAlongsidePavraShortcuts(rows, "")).toEqual([worker]);
  expect(threadsAlongsidePavraShortcuts(rows, "note")).toBe(rows);
  for (const change of [
    { hasPendingApprovals: true },
    { hasPendingUserInput: true },
    { pinnedAt: NOW },
    { projectId: worker.projectId },
  ]) {
    const visible = { ...supervisor, ...change };
    expect(threadsAlongsidePavraShortcuts([visible], "")).toEqual([visible]);
  }
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("folds assistant-dispatched named child threads into a default-collapsed shelf while keeping ordinary threads and selected workers visible", () => {
    const idleWorkerBase = {
      ...active!,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingSubagentRequest: null,
    };
    const workerA = {
      ...idleWorkerBase,
      id: ThreadId.make("pavra-worker-alpha"),
      pavraWorker: {
        workerName: "release-bot",
        taskId: "a".repeat(64),
        machineId: "b".repeat(64),
        kind: "project" as const,
      },
    };
    const workerB = {
      ...working!,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingSubagentRequest: null,
      id: ThreadId.make("pavra-worker-beta"),
      pavraWorker: {
        workerName: "sandbox-helper",
        taskId: "c".repeat(64),
        machineId: "b".repeat(64),
        kind: "sandbox" as const,
      },
    };
    expect(isAssistantDispatchedWorkerThread(active!)).toBe(false);
    expect(isAssistantDispatchedWorkerThread(workerA)).toBe(true);
    expect(isAssistantDispatchedWorkerThread(workerB)).toBe(true);

    // Collapsed by default: hides unselected assistant-dispatched workers under the shelf,
    // while keeping the selected worker inspectable and ordinary threads untouched.
    const collapsedLayout = buildThreadListItems({
      threads: [active!, workerA, workerB],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      assistantTasksShelfExpanded: false,
      selectedThreadKey: `${workerA.environmentId}:${workerA.id}`,
    });
    expect(collapsedLayout.assistantWorkerCount).toBe(2);
    expect(collapsedLayout.assistantWorkerNeedsAttention).toBe(false);
    expect(collapsedLayout.items.map((item) => item.thread.id)).toEqual([active!.id, workerA.id]);
    const collapsedRows = buildThreadListRowItems({
      ...collapsedLayout,
      pendingTasks: [],
      assistantTasksShelfExpanded: false,
    });
    expect(
      collapsedRows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type)),
    ).toEqual([active!.id, "list-assistant-tasks-shelf", workerA.id]);
    const collapsedShelf = collapsedRows.find((row) => row.type === "list-assistant-tasks-shelf");
    expect(collapsedShelf?.type === "list-assistant-tasks-shelf" && collapsedShelf.attention).toBe(
      undefined,
    );

    // Expanded: shows all assistant-dispatched workers under the shelf.
    const expandedLayout = buildThreadListItems({
      threads: [active!, workerA, workerB],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      assistantTasksShelfExpanded: true,
    });
    const expandedRows = buildThreadListRowItems({
      ...expandedLayout,
      pendingTasks: [],
      assistantTasksShelfExpanded: true,
    });
    expect(
      expandedRows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type)),
    ).toEqual([active!.id, "list-assistant-tasks-shelf", workerA.id, workerB.id]);
  });

  it("never folds workers needing approval or input into the collapsed Assistant tasks shelf and flags the shelf header", () => {
    const baseWorker = {
      ...working!,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingSubagentRequest: null,
    };
    const approvalWorker = {
      ...baseWorker,
      id: ThreadId.make("pavra-worker-approval"),
      hasPendingApprovals: true,
      pavraWorker: {
        workerName: "deploy-worker",
        taskId: "a".repeat(64),
        machineId: "b".repeat(64),
        kind: "project" as const,
      },
    };
    const inputWorker = {
      ...baseWorker,
      id: ThreadId.make("pavra-worker-input"),
      hasPendingUserInput: true,
      pavraWorker: {
        workerName: "review-worker",
        taskId: "c".repeat(64),
        machineId: "b".repeat(64),
        kind: "sandbox" as const,
      },
    };
    const quietWorker = {
      ...baseWorker,
      id: ThreadId.make("pavra-worker-quiet"),
      pavraWorker: {
        workerName: "quiet-worker",
        taskId: "d".repeat(64),
        machineId: "b".repeat(64),
        kind: "sandbox" as const,
      },
    };

    const partition = partitionThreadList({
      threads: [approvalWorker, inputWorker, quietWorker],
      now: NOW,
      isWorking: () => false,
    });
    expect(partition.activeThreads.map((t) => t.id)).toEqual(
      expect.arrayContaining([approvalWorker.id, inputWorker.id]),
    );
    expect(partition.assistantWorkerThreads.map((t) => t.id)).toEqual([quietWorker.id]);
    expect(partition.assistantWorkerNeedsAttention).toBe(true);

    const layout = buildThreadListItems({
      threads: [approvalWorker, inputWorker, quietWorker],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      assistantTasksShelfExpanded: false,
    });
    expect(layout.assistantWorkerCount).toBe(1);
    expect(layout.assistantWorkerNeedsAttention).toBe(true);
    expect(layout.items.map((item) => item.thread.id)).toEqual(
      expect.arrayContaining([approvalWorker.id, inputWorker.id]),
    );
    expect(layout.items.map((item) => item.thread.id)).not.toContain(quietWorker.id);

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      assistantTasksShelfExpanded: false,
    });
    const shelfRow = rows.find((row) => row.type === "list-assistant-tasks-shelf");
    expect(shelfRow).toMatchObject({
      type: "list-assistant-tasks-shelf",
      count: 1,
      attention: true,
    });
  });
});
