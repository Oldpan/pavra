import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PAVRA_BRIEF_LATER_MS,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { pavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  briefingForChat,
  journalEntries,
  journalGoal,
  mergeFilteredFeedReorder,
  resolveJournalItemPresentation,
  searchLibrary,
  visibleReminder,
} from "./journal.ts";
import {
  collectCompletedGoalsWithContext,
  groupCompletedGoalsByMonth,
  sortGoalNodesRecent,
} from "./pavraDateGrouping.ts";
import {
  buildStarterDiscussPrompt,
  formChange,
  initialWorkspaceForm,
  saveWorkspaceChange,
} from "./workspace.ts";

const MAIN = ThreadId.make("pavra-assistant-main");
const SIDE = ThreadId.make("pavra-assistant-side-00000000-0000-4000-8000-000000000001");
const OTHER = ThreadId.make("pavra-assistant-side-00000000-0000-4000-8000-000000000002");
const TOPIC_A = "10000000-0000-4000-8000-000000000001";
const TOPIC_B = "10000000-0000-4000-8000-000000000002";
const REV = "a".repeat(64);
const TASK_ID = "d".repeat(64);
const TASK_ID_2 = "e".repeat(64);
const T0 = "2026-12-15T08:00:00.000Z";
const T1 = "2026-12-15T09:00:00.000Z";
const T2 = "2026-12-15T10:00:00.000Z";
const T_LATER = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(T2) + PAVRA_BRIEF_LATER_MS));

const hexId = (digit: string) => digit.repeat(64);

function baseJournal(overrides: Partial<PavraJournal> = {}): PavraJournal {
  return {
    threadId: SIDE,
    revision: REV,
    preferences: {
      autoNotes: true,
      autoBriefs: true,
      importantReminders: true,
      quietFrom: 22 * 60,
      quietUntil: 8 * 60,
    },
    notes: [],
    shared: [],
    topics: [
      {
        id: TOPIC_A,
        query: "芯片动态",
        enabled: true,
        lastCheckedAt: T0,
        failed: false,
      },
      {
        id: TOPIC_B,
        query: "周末高铁",
        enabled: true,
        lastCheckedAt: T0,
        failed: false,
      },
    ],
    feed: [],
    ideas: [],
    reminders: [],
    briefing: { focus: "", read: [], feedback: [] },
    ...overrides,
  };
}

function makeWorkspace(threadId: ThreadId = SIDE): PavraWorkspace {
  return {
    version: 1,
    mainThreadId: MAIN,
    revision: 2,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    saved: [],
    spaces: [],
    chats:
      threadId === MAIN
        ? []
        : [{ threadId, title: "Side chat", spaceId: null, archived: false, updatedAt: T0 }],
    goals: [],
  };
}

const sampleTask: PavraTaskSummary = {
  id: TASK_ID,
  machineId: "f".repeat(64),
  machineName: "Mac",
  status: "waiting",
  updatedAt: T0,
  title: "Build release APK",
  reportPreview: "Waiting for approval",
  unreachable: false,
};

describe("client-runtime briefingForChat and journal compatibility", () => {
  it("stays compatible with legacy snapshots that omit briefing", () => {
    const feedItem: PavraJournalItem = {
      id: hexId("1"),
      title: "等待确认打包",
      detail: "需要确认签名",
      updatedAt: T1,
      reason: "waiting",
      source: { kind: "task", taskId: TASK_ID },
    };
    const ideaA: PavraJournalItem = {
      id: hexId("2"),
      title: "检查发布清单",
      detail: "核对版本号",
      updatedAt: T2,
      reason: "followUp",
      source: { kind: "message", threadId: SIDE, messageId: "m2" },
    };
    const ideaDup: PavraJournalItem = {
      id: hexId("3"),
      title: "检查发布清单!",
      detail: "核对版本号",
      updatedAt: T0,
      reason: "followUp",
      source: { kind: "message", threadId: SIDE, messageId: "m1" },
    };
    const legacy = baseJournal({
      feed: [feedItem],
      ideas: [ideaDup, ideaA],
      reminders: [feedItem.id],
    });
    delete (legacy as { briefing?: unknown }).briefing;

    const view = briefingForChat(legacy, Date.parse(T2));
    expect(view.feed).toEqual([feedItem]);
    expect(view.ideas).toEqual([ideaA]);
    expect(view.unread.size).toBe(0);
    expect(view.later).toEqual([]);
    expect(view.hidden).toEqual([]);
    expect(view.focused.size).toBe(0);
    expect(view.reduced.size).toBe(0);

    expect(journalEntries(legacy, "feed", false, [])).toEqual([
      { kind: "journal", item: feedItem, saved: false },
    ]);
    expect(visibleReminder(legacy, 10 * 60)).toBe(feedItem);
  });

  it("filters later/hidden across default streams, search and reminders, and revives at 24h expiry or undo", () => {
    const waitingTask: PavraJournalItem = {
      id: hexId("1"),
      title: "Mac · Build release APK",
      detail: "Waiting for approval",
      updatedAt: T0,
      reason: "waiting",
      source: { kind: "task", taskId: TASK_ID },
    };
    const snoozedConv: PavraJournalItem = {
      id: hexId("2"),
      title: "明天确认机票",
      detail: "核对航班时间",
      updatedAt: T1,
      reason: "conversation",
      source: { kind: "message", threadId: SIDE, messageId: "m-flight" },
    };
    const hiddenIdea: PavraJournalItem = {
      id: hexId("3"),
      title: "整理旧文档",
      detail: "归档会议记录",
      updatedAt: T1,
      reason: "followUp",
      source: { kind: "message", threadId: SIDE, messageId: "m-doc" },
    };
    const visibleIdea: PavraJournalItem = {
      id: hexId("4"),
      title: "确认航班行李额",
      detail: "带上充电器",
      updatedAt: T2,
      reason: "followUp",
      source: { kind: "message", threadId: SIDE, messageId: "m-bag" },
    };

    const journal = baseJournal({
      feed: [waitingTask, snoozedConv],
      ideas: [hiddenIdea, visibleIdea],
      reminders: [waitingTask.id],
      briefing: {
        focus: "",
        read: [visibleIdea.id],
        feedback: [
          { itemId: waitingTask.id, kind: "later", until: T_LATER, updatedAt: T2 },
          { itemId: snoozedConv.id, kind: "later", until: T_LATER, updatedAt: T2 },
          { itemId: hiddenIdea.id, kind: "hide", until: null, updatedAt: T2 },
        ],
      },
    });

    const beforeExpiry = Date.parse(T_LATER) - 1_000;
    const activeView = briefingForChat(journal, beforeExpiry);
    expect(activeView.feed).toEqual([]);
    expect(activeView.ideas).toEqual([visibleIdea]);
    expect(activeView.later).toEqual([snoozedConv, waitingTask]);
    expect(activeView.hidden).toEqual([hiddenIdea]);
    // Hidden/later items are not counted as unread; visibleIdea was explicitly read.
    expect([...activeView.unread]).toEqual([]);
    expect(journalEntries(journal, "feed", false, [], beforeExpiry)).toEqual([]);
    expect(visibleReminder(journal, 10 * 60, beforeExpiry)).toBeNull();

    const searchInput = {
      session: {
        threadRef: { environmentId: EnvironmentId.make("env"), threadId: SIDE },
        workspace: makeWorkspace(SIDE),
        journalSupported: true,
        tasksSupported: true,
      },
      messages: [],
      tasks: [sampleTask],
    };
    expect(searchLibrary(searchInput, journal, "机票", beforeExpiry)).toEqual([]);
    expect(searchLibrary(searchInput, journal, "旧文档", beforeExpiry)).toEqual([]);
    expect(searchLibrary(searchInput, journal, "行李额", beforeExpiry).map((h) => h.kind)).toEqual([
      "ideas",
    ]);

    // At 24h expiry, snoozed items automatically revive into default streams, search, unread and reminders.
    const atExpiry = Date.parse(T_LATER);
    const revivedView = briefingForChat(journal, atExpiry);
    expect(revivedView.feed).toEqual([waitingTask, snoozedConv]);
    expect(revivedView.later).toEqual([]);
    expect(revivedView.hidden).toEqual([hiddenIdea]);
    expect([...revivedView.unread].sort()).toEqual([waitingTask.id, snoozedConv.id]);
    expect(revivedView.feed[1]?.updatedAt).toBe(T1);
    expect(revivedView.feed[1]?.source).toEqual(snoozedConv.source);
    expect(visibleReminder(journal, 10 * 60, atExpiry)).toBe(waitingTask);
    expect(searchLibrary(searchInput, journal, "机票", atExpiry).map((h) => h.kind)).toEqual([
      "feed",
    ]);

    // Explicitly marking the reminder item read must NOT clear the important reminder.
    const readReminderJournal: PavraJournal = {
      ...journal,
      briefing: {
        focus: "",
        read: [waitingTask.id, visibleIdea.id],
        feedback: [{ itemId: hiddenIdea.id, kind: "hide", until: null, updatedAt: T2 }],
      },
    };
    const afterRead = briefingForChat(readReminderJournal, atExpiry);
    expect(afterRead.unread.has(waitingTask.id)).toBe(false);
    expect(afterRead.unread.has(snoozedConv.id)).toBe(true);
    expect(visibleReminder(readReminderJournal, 10 * 60, atExpiry)).toBe(waitingTask);
  });

  it("ranks focus matches, downranks feedback-similar items, and never reduces failed/waiting tasks", () => {
    const failedTask: PavraJournalItem = {
      id: hexId("1"),
      title: "Mac · Android build",
      detail: "Gradle failed",
      updatedAt: T0,
      reason: "failed",
      source: { kind: "task", taskId: TASK_ID },
    };
    const repSourceA: PavraJournalItem = {
      id: hexId("2"),
      title: "芯片动态第一条",
      detail: "晶圆厂消息",
      updatedAt: T2,
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_A,
        url: "https://news.google.com/rss/articles/chip-1",
        publisher: "科技报",
        publishedAt: T2,
      },
    };
    const repSourceB: PavraJournalItem = {
      id: hexId("3"),
      title: "芯片动态第二条",
      detail: "封装进度",
      updatedAt: T2,
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_A,
        url: "https://news.google.com/rss/articles/chip-2",
        publisher: "科技报",
        publishedAt: T2,
      },
    };
    const focusedRail: PavraJournalItem = {
      id: hexId("4"),
      title: "周末高铁调图",
      detail: "车次更新",
      updatedAt: T0,
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_B,
        url: "https://news.google.com/rss/articles/rail-1",
        publisher: "交通报",
        publishedAt: T0,
      },
    };
    const normalConv: PavraJournalItem = {
      id: hexId("5"),
      title: "本周例会纪要",
      detail: "安排测试",
      updatedAt: T1,
      reason: "conversation",
      source: { kind: "message", threadId: SIDE, messageId: "m-meeting" },
    };
    const taskReport: PavraJournalItem = {
      id: hexId("6"),
      title: "Mac · Android build",
      detail: "Old report",
      updatedAt: T1,
      reason: "report",
      source: { kind: "task", taskId: TASK_ID },
    };

    // Works even with a minimal briefing snapshot lacking precomputed server signals.
    const journal = baseJournal({
      feed: [repSourceA, repSourceB, normalConv, focusedRail, failedTask, taskReport],
      briefing: {
        focus: "高铁",
        read: [],
        feedback: [
          { itemId: repSourceA.id, kind: "repetitive", until: null },
          { itemId: taskReport.id, kind: "irrelevant", until: null },
        ],
      },
    });

    const view = briefingForChat(journal, Date.parse(T2));
    expect(view.hidden.map((item) => item.id).sort()).toEqual([repSourceA.id, taskReport.id]);
    expect(view.feed.map((item) => item.id)).toEqual([
      failedTask.id,
      focusedRail.id,
      normalConv.id,
      repSourceB.id,
    ]);
    expect([...view.focused]).toEqual([focusedRail.id]);
    expect([...view.reduced]).toEqual([repSourceB.id]);
    expect(view.reduced.has(failedTask.id)).toBe(false);
  });

  it("blocks cross-chat stale snapshots, invalid sources, and malformed later timestamps", () => {
    const foreignMsg: PavraJournalItem = {
      id: hexId("1"),
      title: "Main private note",
      detail: "Secret",
      updatedAt: T2,
      reason: "conversation",
      source: { kind: "message", threadId: MAIN, messageId: "m-secret" },
    };
    const savedCrossChat: PavraJournalItem = {
      id: hexId("2"),
      title: "Explicit bookmark",
      detail: "Shared by user",
      updatedAt: T1,
      reason: "saved",
      source: { kind: "message", threadId: MAIN, messageId: "m-saved" },
    };
    const disabledTopicNews: PavraJournalItem = {
      id: hexId("3"),
      title: "Revoked news",
      detail: "Should vanish",
      updatedAt: T2,
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_A,
        url: "https://news.google.com/rss/articles/revoked",
        publisher: "日报",
        publishedAt: T2,
      },
    };
    const evilUrlNews: PavraJournalItem = {
      id: hexId("4"),
      title: "Evil link",
      detail: "Should vanish",
      updatedAt: T2,
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_B,
        url: "https://evil.example/phish",
        publisher: "日报",
        publishedAt: T2,
      },
    };
    const malformedLaterItem: PavraJournalItem = {
      id: hexId("5"),
      title: "Still visible on malformed until",
      detail: "OK",
      updatedAt: T1,
      reason: "report",
      source: { kind: "task", taskId: TASK_ID_2 },
    };

    const journal = baseJournal({
      topics: [
        { id: TOPIC_A, query: "已关闭", enabled: false, lastCheckedAt: T0, failed: false },
        { id: TOPIC_B, query: "开启中", enabled: true, lastCheckedAt: T0, failed: false },
      ],
      feed: [foreignMsg, savedCrossChat, disabledTopicNews, evilUrlNews, malformedLaterItem],
      reminders: [malformedLaterItem.id],
      briefing: {
        focus: "",
        read: [],
        feedback: [
          { itemId: disabledTopicNews.id, kind: "hide", until: null },
          { itemId: malformedLaterItem.id, kind: "later", until: null },
        ],
      },
    });

    // Wrong expectedThreadId prevents cross-chat leakage on chat switch.
    expect(briefingForChat(journal, Date.parse(T2), OTHER).feed).toEqual([]);
    expect(journalEntries(journal, "feed", false, [], Date.parse(T2), OTHER)).toEqual([]);
    expect(visibleReminder(journal, 10 * 60, Date.parse(T2), OTHER)).toBeNull();

    // Valid thread strips foreign non-saved message, disabled topic news, and untrusted URLs;
    // malformed later(until: null) never hides an item forever, and reminder stays ranked first.
    const view = briefingForChat(journal, Number.NaN, SIDE);
    expect(view.feed.map((item) => item.id)).toEqual([malformedLaterItem.id, savedCrossChat.id]);
    expect(view.hidden).toEqual([]);
    expect(view.later).toEqual([]);
  });

  it("Astra R1 #20: preserves user feedOrder after ranking while keeping fresh arrivals above ordered items", () => {
    const itemA: PavraJournalItem = {
      id: hexId("a"),
      title: "Earlier A",
      detail: "First item",
      updatedAt: T1,
      reason: "conversation",
      source: { kind: "message", threadId: SIDE, messageId: "m-a" },
    };
    const itemB: PavraJournalItem = {
      id: hexId("b"),
      title: "Earlier B",
      detail: "Second item",
      updatedAt: T0,
      reason: "conversation",
      source: { kind: "message", threadId: SIDE, messageId: "m-b" },
    };
    const itemFresh: PavraJournalItem = {
      id: hexId("c"),
      title: "Brand New Arrival",
      detail: "Newest arrival not in custom order",
      updatedAt: T2,
      reason: "conversation",
      source: { kind: "message", threadId: SIDE, messageId: "m-fresh" },
    };

    const journal = baseJournal({
      feed: [itemA, itemB, itemFresh],
      feedOrder: [itemB.id, itemA.id],
      briefing: { focus: "", read: [], feedback: [] },
    });

    const view = briefingForChat(journal, Date.parse(T2), SIDE);
    expect(view.feed.map((item) => item.id)).toEqual([itemFresh.id, itemB.id, itemA.id]);
  });

  it("UI Round 1 regressions: filtered reorder, idea goal prefill, starter discuss edits, completed subgoal context, recursive recent sort, seed/kicker localization, and setGoalMeta conflict guard", async () => {
    // P2 #9: Filtered reorder preserves non-filtered slots exactly ([A,B,C,D] + unread [A,C] move C before A -> [C,B,A,D])
    expect(mergeFilteredFeedReorder(["A", "B", "C", "D"], ["A", "C"], 1, 0)).toEqual([
      "C",
      "B",
      "A",
      "D",
    ]);

    // P2 #8: Unsaved message-backed idea prefills title/detail when prefillIdea: true, while legacy journalGoal stays empty
    const ideaItem: PavraJournalItem = {
      id: hexId("9"),
      title: "Draft quarterly plan",
      detail: "Break into three weekly milestones.",
      updatedAt: T2,
      reason: "followUp",
      source: { kind: "message", threadId: SIDE, messageId: "m-idea" },
    };
    const ws = makeWorkspace(SIDE);
    expect(initialWorkspaceForm(ws, journalGoal(ideaItem, false))).toMatchObject({
      title: "",
      detail: "",
    });
    expect(
      initialWorkspaceForm(ws, journalGoal(ideaItem, false, { prefillIdea: true })),
    ).toMatchObject({
      title: "Draft quarterly plan",
      detail: "Break into three weekly milestones.",
    });

    // P2 #10: Starter discuss prompt respects deliberate detail deletion and custom detail with empty title
    const starter = {
      title: "Advance a key work milestone",
      detail: "Milestone outcome and target date.",
      discussPrompt: "Default career discuss prompt",
    };
    expect(
      buildStarterDiscussPrompt({
        title: starter.title,
        detail: starter.detail,
        starter,
        fallbackPrompt: "Help me shape:",
      }),
    ).toBe(starter.discussPrompt);
    expect(
      buildStarterDiscussPrompt({
        title: starter.title,
        detail: "",
        starter,
        fallbackPrompt: "Help me shape:",
      }),
    ).toBe(`Help me shape:\n\n> ${starter.title}`);
    expect(
      buildStarterDiscussPrompt({
        title: "",
        detail: "Only custom details here",
        starter,
        fallbackPrompt: "Help me shape:",
      }),
    ).toBe("Help me shape:\n\n> Only custom details here");

    // P2 #11: Atomic category + origin on scheduled planGoal creation
    const planChange = formChange(
      { type: "goal" },
      { title: "Run 5k", detail: "3x/week", projectId: null, spaceId: null },
      "goal-sched-1",
      { startAt: T2, repeat: "weekly", timeZone: "UTC" },
      { category: "health", origin: "user_goal" },
    );
    expect(planChange).toMatchObject({
      action: "planGoal",
      category: "health",
      origin: "user_goal",
    });

    // P2 #12: Completed subgoal under active parent is collected with ancestor context and sorted newest-first in month
    const goals: PavraWorkspace["goals"] = [
      {
        id: "parent-active",
        title: "Active Parent",
        spaceId: null,
        completed: false,
        detail: "",
        source: null,
        updatedAt: T0,
      },
      {
        id: "child-done-early",
        parentId: "parent-active",
        title: "Completed Child Early",
        spaceId: null,
        completed: true,
        detail: "",
        source: null,
        updatedAt: T0,
        completedAt: T0,
      },
      {
        id: "child-done-late",
        parentId: "parent-active",
        title: "Completed Child Late",
        spaceId: null,
        completed: true,
        detail: "",
        source: null,
        updatedAt: T2,
        completedAt: T2,
      },
    ];
    const completed = collectCompletedGoalsWithContext(goals);
    expect(completed.map((entry) => entry.goal.id)).toEqual([
      "child-done-early",
      "child-done-late",
    ]);
    expect(completed[0]?.parentTitle).toBe("Active Parent");
    const byMonth = groupCompletedGoalsByMonth(
      completed,
      ({ goal }) => goal.completedAt ?? goal.updatedAt,
      { locale: "en-US", timeZone: "UTC", undatedLabel: "Earlier" },
    );
    expect(byMonth[0]?.items.map((e) => e.goal.id)).toEqual([
      "child-done-late",
      "child-done-early",
    ]);
    const sortedRecent = sortGoalNodesRecent([
      {
        goal: { id: "g1", updatedAt: T0 },
        subgoals: [
          { id: "s1", updatedAt: T0 },
          { id: "s2", updatedAt: T2 },
        ],
      },
      {
        goal: { id: "g2", updatedAt: T1 },
        subgoals: [],
      },
    ]);
    expect(sortedRecent[0]?.goal.id).toBe("g1");
    expect(sortedRecent[0]?.subgoals.map((s) => s.id)).toEqual(["s2", "s1"]);

    // P2 #22: Built-in onboarding seed and default kicker/why localization
    const pcopy = pavraProactiveCopy(mSource);
    const seedPres = resolveJournalItemPresentation(
      {
        id: hexId("7"),
        title: "Shape your daily Feed instructions",
        detail: "Old English",
        updatedAt: T0,
        reason: "followUp",
        origin: "onboarding",
        kicker: "Next step",
        whyDidISeeThis: "Created as a concrete next step from recent activity.",
        source: { kind: "message", threadId: MAIN, messageId: "pavra-starter:daily-brief" },
      },
      { pcopy, fallbackWhy: "Localized fallback why" },
    );
    expect(seedPres.syntheticSource).toBe(true);
    expect(seedPres.title).toBe(pcopy.starterIdeaDailyBriefTitle);
    expect(seedPres.kicker).toBe(pcopy.kickerNextStep);

    const customPres = resolveJournalItemPresentation(
      {
        id: hexId("8"),
        title: "Custom headline",
        detail: "Custom detail",
        updatedAt: T0,
        reason: "conversation",
        kicker: "Highlight",
        whyDidISeeThis: "Created from a recent highlight in this conversation.",
        source: { kind: "message", threadId: SIDE, messageId: "m-real" },
      },
      { pcopy, fallbackWhy: "Localized fallback why" },
    );
    expect(customPres.syntheticSource).toBe(false);
    expect(customPres.whyText).toBe("Localized fallback why");
    expect(customPres.kicker).toBe(pcopy.kickerHighlight);

    // Backend R3 P2 #8: setGoalMeta does not blindly replay on same-goal conflict
    const beforeWs = { ...ws, goals: [goals[0]!] };
    const afterWs = {
      ...ws,
      revision: 3,
      goals: [{ ...goals[0]!, category: "career", updatedAt: T2 }],
    };
    const writeAttempts: number[] = [];
    const replayed = await saveWorkspaceChange(
      beforeWs,
      { action: "setGoalMeta", id: "parent-active", category: "health" },
      () => afterWs,
      async (rev) => {
        writeAttempts.push(rev);
        return false;
      },
    );
    expect(replayed).toBe(false);
    expect(writeAttempts).toEqual([2]);

    // Round 3 P2 #22: searchLibrary localizes onboarding starters and omits synthetic openSource targets
    const zhCopy = {
      ...pcopy,
      starterIdeaFirstGoalTitle: "先设一个想稳步推进的小目标",
      starterIdeaFirstGoalDetail: "告诉我你这周最在意的一件事。",
    };
    const starterJournal: PavraJournal = {
      threadId: MAIN,
      revision: "j-starter-1",
      preferences: {
        autoNotes: true,
        autoBriefs: true,
        importantReminders: true,
        quietFrom: 1320,
        quietUntil: 480,
      },
      notes: [],
      shared: [],
      feed: [],
      ideas: [
        {
          id: hexId("9"),
          title: "Pick one thing to move steadily this week",
          detail: "Raw English starter body",
          updatedAt: T0,
          reason: "followUp",
          origin: "onboarding",
          source: { kind: "message", threadId: MAIN, messageId: "pavra-starter:first-goal" },
        },
      ],
      reminders: [],
      topics: [],
    };
    const searchInput = {
      session: {
        threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: MAIN },
        workspace: ws,
        journalSupported: true,
        tasksSupported: false,
      },
      messages: [],
      tasks: [],
      pcopy: zhCopy,
    };
    expect(searchLibrary(searchInput, starterJournal, "steadily")).toEqual([]);
    const zhHits = searchLibrary(searchInput, starterJournal, "稳步推进");
    expect(zhHits).toHaveLength(1);
    expect(zhHits[0]?.target).toBeNull();
  });
});
