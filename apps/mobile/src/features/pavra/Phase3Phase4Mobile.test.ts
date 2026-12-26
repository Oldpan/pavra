import { computeAssistantTabBadges } from "@t3tools/client-runtime/pavra/assistantTabBadges";
import { groupCompletedGoalsByMonth } from "@t3tools/client-runtime/pavra/pavraDateGrouping";
import { MessageId, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  clearThreadMessageHighlight,
  highlightedThreadMessage,
  highlightThreadMessage,
  subscribeThreadMessageHighlight,
} from "@t3tools/client-runtime/thread-message-jump";
import { resolveActivitySheetTab } from "./AssistantActivity.logic";
import { buildBriefMenuActions } from "./AssistantBrief.logic";
import {
  resolveMobileChatSearchState,
  resolveMobileHeaderLayout,
  shouldShowMobileHeaderSearch,
  stepMobileSearchIndex,
} from "./personalChatSearch.logic";

describe("Pavra Phase 3 & Phase 4 Mobile search, highlight, and header layout (Opus UI-P1-2 & UI-P1-3)", () => {
  afterEach(() => {
    clearThreadMessageHighlight();
    vi.useRealTimers();
  });

  it("uses server full-history search so older unloaded messages are found without false 'No matches'", () => {
    const loadedMessages = [{ id: "msg-latest", text: "Recent check-in message" }];
    const resolved = resolveMobileChatSearchState({
      query: "kyoto",
      requestedIndex: 0,
      serverSupported: true,
      serverState: {
        _tag: "Success",
        value: {
          complete: true,
          snapshotSequence: NonNegativeInt.make(42),
          totalMatches: NonNegativeInt.make(3),
          activeIndex: NonNegativeInt.make(0),
          match: {
            entryId: "msg-older-unloaded",
            runId: null,
            occurrence: NonNegativeInt.make(0),
          },
        },
      },
      localMessages: loadedMessages,
    });

    expect(resolved.source).toBe("server");
    expect(resolved.totalMatches).toBe(3);
    expect(resolved.activeIndex).toBe(0);
    expect(resolved.activeMessageId).toBe(MessageId.make("msg-older-unloaded"));
    expect(resolved.searching).toBe(false);
  });

  it("marks searching=true while server search is in-flight so UI never flashes 'No matches' prematurely", () => {
    const resolved = resolveMobileChatSearchState({
      query: "archived phrase",
      requestedIndex: 0,
      serverSupported: true,
      serverState: { _tag: "Initial" },
      localMessages: [{ id: "m1", text: "Unrelated loaded message" }],
    });
    expect(resolved.totalMatches).toBe(0);
    expect(resolved.searching).toBe(true);
  });

  it("falls back cleanly to local loaded messages on legacy servers lacking threadFind", () => {
    const resolved = resolveMobileChatSearchState({
      query: "tokyo",
      requestedIndex: 1,
      serverSupported: false,
      serverState: { _tag: "Initial" },
      localMessages: [
        { id: "m1", text: "Fly to Tokyo on Friday" },
        { id: "m2", text: "Book Tokyo hotel near station" },
      ],
    });
    expect(resolved.source).toBe("local");
    expect(resolved.totalMatches).toBe(2);
    expect(resolved.activeIndex).toBe(1);
    expect(resolved.activeMessageId).toBe(MessageId.make("m2"));
    expect(resolved.activeSnippet).toContain("Tokyo hotel");
    expect(resolved.searching).toBe(false);
  });

  it("wraps search stepping cleanly and keeps single-match re-jump valid", () => {
    expect(stepMobileSearchIndex(0, 1, 1)).toBe(0);
    expect(stepMobileSearchIndex(0, -1, 1)).toBe(0);
    expect(stepMobileSearchIndex(0, -1, 3)).toBe(2);
    expect(stepMobileSearchIndex(2, 1, 3)).toBe(0);
    expect(stepMobileSearchIndex(0, 1, 0)).toBe(0);
  });

  it("highlights jumped search matches per thread, notifies subscribers, auto-clears, and resets on thread switch", () => {
    vi.useFakeTimers();
    const notifications: Array<MessageId | null> = [];
    const unsub = subscribeThreadMessageHighlight(() => {
      notifications.push(highlightedThreadMessage("env-1:thread-a"));
    });

    highlightThreadMessage("env-1:thread-a", MessageId.make("msg-1"), 2000);
    expect(highlightedThreadMessage("env-1:thread-a")).toBe(MessageId.make("msg-1"));
    expect(highlightedThreadMessage("env-1:thread-b")).toBeNull();

    // Thread switch / close clears highlight immediately.
    clearThreadMessageHighlight("env-1:thread-a");
    expect(highlightedThreadMessage("env-1:thread-a")).toBeNull();

    // Auto-clear timer removes highlight cleanly after duration.
    highlightThreadMessage("env-1:thread-a", MessageId.make("msg-2"), 1500);
    expect(highlightedThreadMessage("env-1:thread-a")).toBe(MessageId.make("msg-2"));
    vi.advanceTimersByTime(1600);
    expect(highlightedThreadMessage("env-1:thread-a")).toBeNull();

    unsub();
    expect(notifications).toEqual([MessageId.make("msg-1"), null, MessageId.make("msg-2"), null]);
  });

  it("gates mobile header search button to the chat tab, enforces symmetric header slots, and eliminates duplicate menu entry", () => {
    expect(shouldShowMobileHeaderSearch("chat", true)).toBe(true);
    expect(shouldShowMobileHeaderSearch("feed", true)).toBe(false);
    expect(shouldShowMobileHeaderSearch("ideas", true)).toBe(false);
    expect(shouldShowMobileHeaderSearch("goals", true)).toBe(false);
    expect(shouldShowMobileHeaderSearch("library", true)).toBe(false);
    expect(shouldShowMobileHeaderSearch("chat", false)).toBe(false);

    const chatLayout = resolveMobileHeaderLayout({
      showSearchButton: true,
      slotSize: 48,
      circleSize: 44,
    });
    expect(chatLayout.leftWidth).toBe(chatLayout.rightWidth);
    expect(chatLayout.showSearchInMenu).toBe(false);

    const nonChatLayout = resolveMobileHeaderLayout({
      showSearchButton: false,
      slotSize: 48,
      circleSize: 44,
    });
    expect(nonChatLayout.leftWidth).toBe(nonChatLayout.rightWidth);
    expect(nonChatLayout.leftWidth).toBe(48);
    expect(nonChatLayout.showSearchInMenu).toBe(true);
  });

  it("exposes Muse Feed menu actions (saveExcerpt, moveUp, moveDown, delete) separately from Love", () => {
    const actions = buildBriefMenuActions({
      ideas: false,
      canReviewWork: false,
      canSaveExcerpt: true,
      canMoveUp: true,
      canMoveDown: true,
      canDelete: true,
      isUnread: true,
      whyExpanded: false,
      activeFeedback: null,
      busy: false,
      labels: {
        newGoal: "New goal",
        createSpace: "Create space",
        sendToMachine: "Send to machine",
        saveExcerpt: "Save excerpt",
        why: "Why I created this",
        markRead: "Mark read",
        markUnread: "Mark unread",
        moveUp: "Move up",
        moveDown: "Move down",
        undo: "Undo",
        later: "Later",
        irrelevant: "Not relevant",
        repetitive: "Too repetitive",
        hide: "Hide",
        delete: "Delete",
      },
    });
    expect(actions.map((item) => item.id)).toEqual([
      "createGoal",
      "saveExcerpt",
      "why",
      "markRead",
      "moveUp",
      "moveDown",
      "later",
      "irrelevant",
      "repetitive",
      "hide",
      "delete",
    ]);
    expect(actions.find((item) => item.id === "delete")?.destructive).toBe(true);
  });

  it("tracks Chat tab unread badge when away from chat and supports Approvals status tab + month-grouped completed goals", () => {
    const mainThreadId = ThreadId.make("pavra-assistant-main");
    const workspace: PavraWorkspace = {
      version: 1,
      revision: 3,
      mainThreadId,
      mainUnreadCount: 2,
      displayName: "Pavra",
      preferences: "",
      reactions: [],
      spaces: [],
      chats: [],
      goals: [],
      saved: [],
    };
    expect(
      computeAssistantTabBadges({
        workspace,
        journal: null,
        threadId: mainThreadId,
        activeTab: "feed",
      }).chat,
    ).toBe(true);
    expect(
      computeAssistantTabBadges({
        workspace,
        journal: null,
        threadId: mainThreadId,
        activeTab: "chat",
      }).chat,
    ).toBe(false);

    expect(resolveActivitySheetTab("approvals", false)).toBe("approvals");
    expect(resolveActivitySheetTab("machines", false)).toBe("activity");

    const grouped = groupCompletedGoalsByMonth(
      [
        { id: "g1", completedAt: "2026-12-10T08:00:00.000Z" },
        { id: "g2", completedAt: "2026-11-05T08:00:00.000Z" },
      ],
      (item) => item.completedAt,
      { locale: "en-US", undatedLabel: "Earlier" },
    );
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.items.map((item) => item.id)).toEqual(["g1"]);
    expect(grouped[1]?.items.map((item) => item.id)).toEqual(["g2"]);
  });
});
