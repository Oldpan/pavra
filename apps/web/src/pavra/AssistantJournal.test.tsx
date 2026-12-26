import { journalItemToActivity } from "@t3tools/client-runtime/pavra/journal";
import { PAVRA_SUMMARY_CHARS } from "@t3tools/contracts/pavraJournal";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournalItem } from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/i18n/initializeI18n";
import { JournalItemCard, journalSourceLabel } from "./AssistantJournal";
import { validateShareSummary } from "./AssistantJournalMemory";
import { buildPreferencesChange, initialPreferencesDraft } from "./AssistantJournalPreferences";

const ENV_ID = EnvironmentId.make("env-pavra");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const OTHER_THREAD = ThreadId.make("pavra-assistant-side-22222222-2222-4222-8222-222222222222");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const TOPIC_UUID = "11111111-1111-4111-8111-111111111111";
const ISO = "2026-12-15T01:00:00.000Z";

function makeWorkspace(): PavraWorkspace {
  return {
    version: 1,
    revision: 3,
    mainThreadId: MAIN_THREAD,
    displayName: "Pavra",
    preferences: "",
    reactions: [],
    spaces: [],
    chats: [
      {
        threadId: SIDE_THREAD,
        title: "Trip planning",
        spaceId: null,
        archived: false,
        updatedAt: ISO,
      },
    ],
    goals: [],
    saved: [
      {
        source: { kind: "message", threadId: MAIN_THREAD, messageId: "msg-saved" },
        text: "Saved excerpt",
        updatedAt: ISO,
      },
    ],
  };
}

function makeSession(workspace: PavraWorkspace = makeWorkspace()): AssistantSession {
  return {
    threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
    journalSupported: true,
    workspace,
    draft: vi.fn(),
    save: vi.fn(async () => true),
    edit: vi.fn(),
    openSpace: vi.fn(),
    openChat: vi.fn(),
    openSource: vi.fn(),
    discuss: vi.fn(),
  };
}

function makeNewsItem(url: string): PavraJournalItem {
  return {
    id: HASH_A,
    title: "Release roundup",
    detail: "Summary of updates",
    updatedAt: ISO,
    reason: "topic",
    source: {
      kind: "news",
      topicId: TOPIC_UUID,
      url,
      publisher: "Tech News",
      publishedAt: ISO,
    },
  };
}

describe("journal controls", () => {
  it("enforces the 280-character limit on shared memory summaries", () => {
    expect(validateShareSummary("   ")).toBeNull();
    expect(validateShareSummary("  Prefer concise Chinese briefs.  ")).toBe(
      "Prefer concise Chinese briefs.",
    );
    expect(validateShareSummary("x".repeat(PAVRA_SUMMARY_CHARS))).toHaveLength(280);
    expect(validateShareSummary("x".repeat(PAVRA_SUMMARY_CHARS + 1))).toBeNull();
  });

  it("parses quiet hours including Chinese full-width colon and rejects invalid clock values", () => {
    const initial = initialPreferencesDraft(
      {
        autoNotes: true,
        autoBriefs: false,
        importantReminders: true,
        quietFrom: 22 * 60 + 30,
        quietUntil: 7 * 60 + 15,
      },
      HASH_A,
    );
    expect(initial.quietFrom).toBe("22:30");
    expect(initial.quietUntil).toBe("07:15");

    expect(
      buildPreferencesChange({
        ...initial,
        quietFrom: "23：05",
        quietUntil: "06:30",
      }),
    ).toEqual({
      autoNotes: true,
      autoBriefs: false,
      importantReminders: true,
      quietFrom: 23 * 60 + 5,
      quietUntil: 6 * 60 + 30,
    });

    expect(
      buildPreferencesChange({
        ...initial,
        quietFrom: "24:00",
      }),
    ).toBeNull();
    expect(
      buildPreferencesChange({
        ...initial,
        quietUntil: "not-a-time",
      }),
    ).toBeNull();
  });
});

describe("journal feed labeling, filtering, and activity conversion", () => {
  it("labels sources without exposing other chats' text and keeps news out of workspace sources", () => {
    const workspace = makeWorkspace();
    const tasks: PavraTaskSummary[] = [
      {
        id: HASH_C,
        machineId: HASH_B,
        machineName: "MacBook",
        title: "Build APK",
        status: "waiting",
        updatedAt: ISO,
        unreachable: false,
      },
    ];
    const labels = {
      savedExcerpt: "Saved excerpt",
      unknownMachine: "Machine",
      tasks: "Tasks",
      taskStatus: (status: PavraTaskSummary["status"]) => status,
    };

    const newsItem = makeNewsItem("https://news.google.com/articles/1");
    const sideItem: PavraJournalItem = {
      id: HASH_B,
      title: "Hotel shortlist",
      detail: "Two options left",
      updatedAt: ISO,
      reason: "decision",
      source: { kind: "message", threadId: SIDE_THREAD, messageId: "m1" },
    };
    const unknownChatItem: PavraJournalItem = {
      id: HASH_C,
      title: "Saved note",
      detail: "Summary",
      updatedAt: ISO,
      reason: "saved",
      source: { kind: "message", threadId: OTHER_THREAD, messageId: "m2" },
    };
    const taskItem: PavraJournalItem = {
      id: "d".repeat(64),
      title: "Waiting build",
      detail: "Needs confirmation",
      updatedAt: ISO,
      reason: "waiting",
      source: { kind: "task", taskId: HASH_C },
    };

    expect(journalSourceLabel(newsItem, workspace, tasks, labels)).toBe("Tech News");
    expect(journalSourceLabel(sideItem, workspace, tasks, labels)).toBe("Trip planning");
    expect(journalSourceLabel(unknownChatItem, workspace, tasks, labels)).toBe("Saved excerpt");
    expect(journalSourceLabel(taskItem, workspace, tasks, labels)).toBe("MacBook · waiting");

    expect(journalItemToActivity(newsItem, false)).toBeNull();
    expect(journalItemToActivity(sideItem, true)).toEqual({
      source: sideItem.source,
      text: "Hotel shortlist\nTwo options left",
      updatedAt: ISO,
      saved: true,
    });
  });
});

describe("JournalItemCard news link safety", () => {
  it("renders external anchor only for trusted HTTPS Google News URLs", () => {
    const session = makeSession();
    const trustedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <JournalItemCard
          item={makeNewsItem("https://news.google.com/rss/articles/trusted")}
          session={session}
          ideas={false}
          saved={false}
          tasks={[]}
          timestampFormat="24-hour"
          busy={false}
          onDismiss={vi.fn()}
        />
      </GTProvider>,
    );
    expect(trustedHtml).toContain('href="https://news.google.com/rss/articles/trusted"');
    expect(trustedHtml).toContain('rel="noopener noreferrer"');
    expect(trustedHtml).toContain("Topic update");
    expect(trustedHtml).toContain("Tech News");
    expect(trustedHtml).not.toContain("Save for later");

    const untrustedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <JournalItemCard
          item={makeNewsItem("https://evil.example/fake-google-news")}
          session={session}
          ideas={false}
          saved={false}
          tasks={[]}
          timestampFormat="24-hour"
          busy={false}
          onDismiss={vi.fn()}
        />
      </GTProvider>,
    );
    expect(untrustedHtml).not.toContain("<a ");
    expect(untrustedHtml).not.toContain("evil.example");
    expect(untrustedHtml).toContain("Release roundup");
  });
});
