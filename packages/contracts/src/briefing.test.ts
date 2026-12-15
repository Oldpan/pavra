import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "./baseSchemas.ts";
import {
  PAVRA_BRIEF_FOCUS_CHARS,
  PavraJournal,
  PavraJournalChange,
  activeFeedbackKind,
  buildBriefSignal,
  dedupeBriefIdeas,
  matchesBriefFocus,
  matchesBriefSignal,
  normalizeBriefFocus,
  parseBriefFocusTerms,
  rankBriefItems,
  type PavraJournalItem,
} from "./pavraJournal.ts";

const THREAD = ThreadId.make("pavra-assistant-main");
const TOPIC_A = "10000000-0000-4000-8000-000000000001";
const TOPIC_B = "10000000-0000-4000-8000-000000000002";
const REV = "a".repeat(64);
const ID_1 = "1".repeat(64);
const ID_2 = "2".repeat(64);
const ID_3 = "3".repeat(64);
const ID_4 = "4".repeat(64);
const TASK_1 = "b".repeat(64);
const ISO_1 = "2026-12-15T08:00:00.000Z";
const ISO_2 = "2026-12-15T09:00:00.000Z";
const ISO_3 = "2026-12-15T10:00:00.000Z";

const decodeJournal = Schema.decodeUnknownSync(PavraJournal);
const decodeChange = Schema.decodeUnknownSync(PavraJournalChange);

function messageItem(
  id: string,
  title: string,
  detail: string,
  updatedAt = ISO_2,
  reason: PavraJournalItem["reason"] = "conversation",
  messageId = "msg-" + id.slice(0, 4),
): PavraJournalItem {
  return {
    id,
    title,
    detail,
    updatedAt,
    reason,
    source: { kind: "message", threadId: THREAD, messageId },
  };
}

function newsItem(
  id: string,
  topicId: string,
  publisher: string,
  title: string,
  detail: string,
  updatedAt = ISO_2,
  url = "https://news.google.com/rss/articles/" + id.slice(0, 8),
): PavraJournalItem {
  return {
    id,
    title,
    detail,
    updatedAt,
    reason: "topic",
    source: { kind: "news", topicId, url, publisher, publishedAt: updatedAt },
  };
}

function taskItem(
  id: string,
  reason: "waiting" | "failed" | "report",
  title: string,
  detail = "",
  updatedAt = ISO_1,
  taskId = TASK_1,
): PavraJournalItem {
  return {
    id,
    title,
    detail,
    updatedAt,
    reason,
    source: { kind: "task", taskId },
  };
}

describe("pavra journal briefing contracts", () => {
  it("decodes both legacy v1 snapshots without briefing and new snapshots with minimal or full briefing", () => {
    const base = {
      threadId: THREAD,
      revision: REV,
      preferences: {
        autoNotes: true,
        autoBriefs: true,
        importantReminders: false,
        quietFrom: 22 * 60,
        quietUntil: 8 * 60,
      },
      notes: [],
      shared: [],
      topics: [],
      feed: [],
      ideas: [],
      reminders: [],
    };
    const legacy = decodeJournal(base);
    expect(legacy.briefing).toBeUndefined();

    const minimal = decodeJournal({
      ...base,
      briefing: {
        focus: "Android, 高铁\n打包",
        read: [ID_1],
        feedback: [{ itemId: ID_2, kind: "later", until: ISO_3 }],
      },
    });
    expect(minimal.briefing?.focus).toBe("Android, 高铁\n打包");
    expect(minimal.briefing?.feedback).toEqual([{ itemId: ID_2, kind: "later", until: ISO_3 }]);
  });

  it("validates briefFocus, briefRead, and briefFeedback bounds and characters", () => {
    expect(decodeChange({ action: "briefFocus", focus: "" })).toEqual({
      action: "briefFocus",
      focus: "",
    });
    expect(decodeChange({ action: "briefFocus", focus: "Android, 高铁\n发布" })).toMatchObject({
      action: "briefFocus",
    });
    expect(() =>
      decodeChange({ action: "briefFocus", focus: "a".repeat(PAVRA_BRIEF_FOCUS_CHARS + 1) }),
    ).toThrow();
    expect(() => decodeChange({ action: "briefFocus", focus: "safe\u202Ebidi" })).toThrow();
    expect(normalizeBriefFocus("  Android,\r\n 高铁  ")).toBe("Android,\n 高铁");
    expect(normalizeBriefFocus("bad\u0000char")).toBeNull();

    expect(decodeChange({ action: "briefRead", itemIds: [ID_1, ID_2], read: true })).toEqual({
      action: "briefRead",
      itemIds: [ID_1, ID_2],
      read: true,
    });
    expect(() => decodeChange({ action: "briefRead", itemIds: [], read: true })).toThrow();
    expect(() => decodeChange({ action: "briefRead", itemIds: ["not-hex"], read: true })).toThrow();

    for (const kind of ["later", "hide", "irrelevant", "repetitive", "undo"] as const) {
      expect(decodeChange({ action: "briefFeedback", itemId: ID_1, kind })).toEqual({
        action: "briefFeedback",
        itemId: ID_1,
        kind,
      });
    }
    expect(() =>
      decodeChange({ action: "briefFeedback", itemId: "short", kind: "hide" }),
    ).toThrow();
  });

  it("matches bilingual focus keywords locally without substring false positives on short tokens", () => {
    const terms = parseBriefFocusTerms("  AI, 高铁，\nAndroid；Rust  , ai ");
    expect(terms).toEqual(["ai", "高铁", "android", "rust"]);

    expect(matchesBriefFocus(messageItem(ID_1, "AI大模型发布", ""), terms)).toBe(true);
    expect(matchesBriefFocus(messageItem(ID_2, "Email reminder", "Daily summary"), terms)).toBe(
      false,
    );
    expect(matchesBriefFocus(messageItem(ID_3, "检查周末高铁班次", ""), terms)).toBe(true);
    expect(
      matchesBriefFocus(
        newsItem(ID_4, TOPIC_A, "Rust Weekly", "Release notes", "Compiler update"),
        terms,
      ),
    ).toBe(true);
    expect(
      matchesBriefFocus(
        newsItem(
          ID_4,
          TOPIC_A,
          "Metro",
          "Service alert",
          "Schedule",
          ISO_2,
          "https://news.google.com/rss/articles/android-url-only",
        ),
        ["android"],
      ),
    ).toBe(false);
  });

  it("strips template boilerplate when building signals and never reduces waiting or failed tasks", () => {
    const aiIdea = newsItem(ID_1, TOPIC_A, "科技报", "核对「AI芯片」的新进展", "AI芯片制造突破");
    const signal = buildBriefSignal(aiIdea, "irrelevant", ISO_2, "AI芯片");
    const railIdea = newsItem(ID_2, TOPIC_B, "交通报", "核对「周末高铁」的新进展", "高铁调图");
    const relatedConv = messageItem(ID_3, "AI芯片采购评估", "对比两款芯片");
    const unrelatedDaily = messageItem(ID_4, "写一份科技报式总结", "仅汇总本周进度");

    expect(matchesBriefSignal(railIdea, signal, "周末高铁")).toBe(false);
    expect(matchesBriefSignal(relatedConv, signal)).toBe(true);
    // Publisher text is matched only for news items, not unrelated conversation prose.
    expect(matchesBriefSignal(unrelatedDaily, signal)).toBe(false);

    const report = taskItem(ID_1, "report", "Mac · Build APK", "Succeeded");
    const taskSignal = buildBriefSignal(report, "repetitive", ISO_2);
    expect(matchesBriefSignal(taskItem(ID_2, "waiting", "Mac · Build APK"), taskSignal)).toBe(
      false,
    );
    expect(matchesBriefSignal(taskItem(ID_3, "failed", "Mac · Build APK"), taskSignal)).toBe(false);
    expect(matchesBriefSignal(taskItem(ID_4, "report", "Mac · Build APK"), taskSignal)).toBe(true);
  });

  it("ranks urgent tasks first, boosts focus, spaces repeated sources, and keeps reduced strictly feedback-driven", () => {
    const waiting = taskItem(ID_1, "waiting", "Mac · Signing check", "", ISO_1);
    const topicNewest = newsItem(ID_2, TOPIC_A, "日报", "芯片动态一", "最新进展", ISO_3);
    const topicOlder = newsItem(ID_3, TOPIC_A, "日报", "芯片动态二", "补充报道", ISO_2);
    const conv = messageItem(ID_4, "会议纪要", "下周计划", ISO_1);

    const noFeedback = rankBriefItems({
      items: [topicOlder, conv, topicNewest, waiting],
      focusTerms: [],
      signals: [],
      topicQueries: new Map([[TOPIC_A, "芯片"]]),
    });
    expect(noFeedback.items.map((item) => item.id)).toEqual([ID_1, ID_2, ID_4, ID_3]);
    expect([...noFeedback.reduced]).toEqual([]);

    const repSignal = buildBriefSignal(topicNewest, "repetitive", ISO_3, "芯片");
    const withFeedback = rankBriefItems({
      items: [topicOlder, conv, waiting],
      focusTerms: ["会议"],
      signals: [repSignal],
      topicQueries: new Map([[TOPIC_A, "芯片"]]),
    });
    expect(withFeedback.items.map((item) => item.id)).toEqual([ID_1, ID_4, ID_3]);
    expect([...withFeedback.focused]).toEqual([ID_4]);
    expect([...withFeedback.reduced]).toEqual([ID_3]);
  });

  it("deduplicates identical ideas while preserving distinct saved excerpts and failed tasks", () => {
    const dupNew = messageItem(ID_1, "准备验证!", "用户尚未验收", ISO_3, "followUp", "m-2");
    const dupOld = messageItem(ID_2, "准备验证", "用户尚未验收", ISO_1, "followUp", "m-1");
    const savedA = messageItem(
      ID_3,
      "把收藏整理成可执行的下一步",
      "周末订火车票",
      ISO_2,
      "saved",
      "m-3",
    );
    const savedB = messageItem(
      ID_4,
      "把收藏整理成可执行的下一步",
      "升级打包脚本",
      ISO_1,
      "saved",
      "m-4",
    );
    const deduped = dedupeBriefIdeas([dupNew, dupOld, savedA, savedB]);
    expect(deduped).toEqual([dupNew, savedA, savedB]);
    expect(deduped[0]?.updatedAt).toBe(ISO_3);
    expect(deduped[0]?.source).toEqual(dupNew.source);

    expect(
      activeFeedbackKind({ itemId: ID_1, kind: "later", until: ISO_3 }, Date.parse(ISO_2)),
    ).toBe("later");
    expect(
      activeFeedbackKind({ itemId: ID_1, kind: "later", until: ISO_3 }, Date.parse(ISO_3)),
    ).toBe(null);
    expect(
      activeFeedbackKind({ itemId: ID_1, kind: "later", until: null }, Date.parse(ISO_2)),
    ).toBe(null);
  });
});
