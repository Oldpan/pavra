import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraJournal, PavraJournalItem } from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { describe, expect, it } from "vite-plus/test";

import { computeAssistantTabBadges } from "./assistantTabBadges.ts";

const MAIN = ThreadId.make("pavra-assistant-main");
const OTHER = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const GOAL_ID = "22222222-2222-4222-8222-222222222222";

function baseWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 1,
    mainThreadId: MAIN,
    goalTracking: true,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [],
    goals: [],
    saved: [],
  };
}

function journalItem(id: string): PavraJournalItem {
  return {
    id,
    title: id,
    detail: "detail",
    reason: "conversation",
    updatedAt: "2026-12-19T08:00:00.000Z",
    source: { kind: "message", threadId: MAIN, messageId: `msg-${id}` },
  };
}

function baseJournal(overrides: Partial<PavraJournal> = {}): PavraJournal {
  return {
    revision: "1",
    threadId: MAIN,
    preferences: {
      autoNotes: true,
      autoBriefs: true,
      importantReminders: true,
      quietFrom: 22 * 60,
      quietUntil: 7 * 60,
    },
    topics: [],
    notes: [],
    shared: [],
    feed: [journalItem("f1")],
    ideas: [journalItem("i1")],
    reminders: [],
    briefing: {
      read: [],
      focus: "",
      feedback: [],
    },
    ...overrides,
  };
}

describe("computeAssistantTabBadges", () => {
  it("flags unread feed/ideas items and excludes read, snoozed, and hidden items", () => {
    const nowMs = Date.parse("2026-12-19T10:00:00.000Z");
    expect(
      computeAssistantTabBadges({
        workspace: baseWorkspace(),
        journal: baseJournal(),
        threadId: MAIN,
        nowMs,
      }),
    ).toEqual({ chat: false, chatUnreadCount: 0, feed: true, ideas: true, goals: false });

    expect(
      computeAssistantTabBadges({
        workspace: baseWorkspace(),
        journal: baseJournal({
          briefing: {
            read: ["f1"],
            focus: "",
            feedback: [
              {
                itemId: "i1",
                kind: "later",
                updatedAt: "2026-12-19T09:00:00.000Z",
                until: "2026-12-20T09:00:00.000Z",
              },
            ],
          },
        }),
        threadId: MAIN,
        nowMs,
      }),
    ).toEqual({ chat: false, chatUnreadCount: 0, feed: false, ideas: false, goals: false });
  });

  it("flags chat unread badge for unread side chats and main chat when on another tab, and ignores onboarding seeds", () => {
    const ws: PavraWorkspace = {
      ...baseWorkspace(),
      mainUnreadCount: 2,
      chats: [
        {
          threadId: OTHER,
          title: "Side chat",
          spaceId: null,
          archived: false,
          updatedAt: "2026-12-19T08:00:00.000Z",
          unread: true,
          unreadCount: 3,
        },
      ],
    };
    // Viewing Chat on MAIN -> counts OTHER's 3 unread messages (not MAIN's own)
    expect(
      computeAssistantTabBadges({
        workspace: ws,
        journal: baseJournal({
          feed: [],
          ideas: [{ ...journalItem("seed1"), origin: "onboarding" }],
        }),
        threadId: MAIN,
        activeTab: "chat",
      }),
    ).toEqual({ chat: true, chatUnreadCount: 3, feed: false, ideas: false, goals: false });

    // Viewing Feed tab -> counts BOTH MAIN (2) + OTHER (3) = 5!
    expect(
      computeAssistantTabBadges({
        workspace: ws,
        journal: null,
        threadId: MAIN,
        activeTab: "feed",
      }),
    ).toEqual({ chat: true, chatUnreadCount: 5, feed: false, ideas: false, goals: false });
  });

  it("flags goals badge for due reminders or active watch alerts and stays quiet for mismatched threads", () => {
    const ws: PavraWorkspace = {
      ...baseWorkspace(),
      goals: [
        {
          id: GOAL_ID,
          title: "Release",
          spaceId: null,
          completed: false,
          detail: "",
          source: null,
          updatedAt: "2026-12-19T08:00:00.000Z",
          followUp: {
            startAt: "2026-12-19T09:00:00.000Z",
            timeZone: "UTC",
            repeat: "once",
            threadId: MAIN,
            state: "due",
            nextAt: "2026-12-19T09:00:00.000Z",
          },
        },
      ],
    };

    expect(computeAssistantTabBadges({ workspace: ws, journal: null, threadId: MAIN })).toEqual({
      chat: false,
      chatUnreadCount: 0,
      feed: false,
      ideas: false,
      goals: true,
    });

    expect(
      computeAssistantTabBadges({ workspace: ws, journal: baseJournal(), threadId: OTHER }),
    ).toEqual({ chat: false, chatUnreadCount: 0, feed: false, ideas: false, goals: false });
  });
});
