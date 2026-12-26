import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { briefingForChat } from "@t3tools/client-runtime/pavra/journal";
import { type AssistantSession } from "@t3tools/client-runtime/pavra/workspace";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_BRIEF_FOCUS_CHARS,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/i18n/initializeI18n";
import { hasBriefFocusConflict, validateBriefFocus } from "./AssistantBriefFocus";
import { AssistantBriefItem, buildBriefItemMenuEntries } from "./AssistantBriefItem";
import {
  AssistantBriefFilters,
  AssistantBriefSummary,
  buildBriefChangeSummary,
  buildIdeaSpaceDraftTitle,
  buildIdeaWorkDraftText,
  canSubmitJournalUpdate,
  matchedFocusTerms,
  selectBriefViewItems,
} from "./AssistantBriefSummary";
import { AssistantJournalPreferences } from "./AssistantJournalPreferences";

const ENV_ID = EnvironmentId.make("env-pavra");
const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const TOPIC_ID = "11111111-1111-4111-8111-111111111111";
const REV_1 = "1".repeat(64);
const REV_2 = "2".repeat(64);
const NOW_ISO = "2026-12-15T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const FUTURE_ISO = "2026-12-16T10:00:00.000Z";
const PAST_ISO = "2026-12-14T10:00:00.000Z";

function hashId(char: string): string {
  return char.repeat(64);
}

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
        title: "Android release",
        spaceId: null,
        archived: false,
        updatedAt: NOW_ISO,
      },
    ],
    goals: [],
    saved: [],
  };
}

function makeSession(options?: {
  readonly openWork?: AssistantSession["openWork"];
}): AssistantSession {
  return {
    threadRef: scopeThreadRef(ENV_ID, MAIN_THREAD),
    journalSupported: true,
    workspace: makeWorkspace(),
    draft: vi.fn(),
    save: vi.fn(async () => true),
    edit: vi.fn(),
    openSpace: vi.fn(),
    openChat: vi.fn(),
    openSource: vi.fn(),
    discuss: vi.fn(),
    ...(options?.openWork ? { openWork: options.openWork } : {}),
  };
}

function makeItem(
  char: string,
  overrides: Partial<PavraJournalItem> & { readonly title: string },
): PavraJournalItem {
  return {
    id: hashId(char),
    detail: "Details for " + overrides.title,
    updatedAt: NOW_ISO,
    reason: "conversation",
    source: { kind: "message", threadId: MAIN_THREAD, messageId: "msg-" + char },
    ...overrides,
  };
}

function makeJournal(overrides?: Partial<PavraJournal>): PavraJournal {
  return {
    threadId: MAIN_THREAD,
    revision: REV_1,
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
        id: TOPIC_ID,
        query: "Android release",
        enabled: true,
        lastCheckedAt: NOW_ISO,
        failed: false,
      },
    ],
    feed: [],
    ideas: [],
    reminders: [],
    briefing: {
      focus: "Android, Rust",
      read: [],
      feedback: [],
    },
    ...overrides,
  };
}

describe("briefing summary, prioritization, and non-resurrection", () => {
  it("prioritizes important and focused unread items, deduplicates highlights, and never resurrects hidden or snoozed items", () => {
    const regular = makeItem("a", {
      title: "Regular update",
      updatedAt: "2026-12-15T09:50:00.000Z",
    });
    const focused = makeItem("b", {
      title: "Android build checklist",
      updatedAt: "2026-12-15T09:40:00.000Z",
    });
    const urgentTask = makeItem("c", {
      title: "APK signing failed",
      reason: "failed",
      source: { kind: "task", taskId: hashId("9") },
      updatedAt: "2026-12-15T09:30:00.000Z",
    });
    const reminderItem = makeItem("d", {
      title: "Waiting for approval",
      reason: "waiting",
      source: { kind: "task", taskId: hashId("8") },
      updatedAt: "2026-12-15T09:20:00.000Z",
    });
    const hiddenItem = makeItem("e", {
      title: "Hidden noisy update",
      updatedAt: "2026-12-15T09:59:00.000Z",
    });
    const laterItem = makeItem("f", {
      title: "Snoozed update",
      updatedAt: "2026-12-15T09:58:00.000Z",
    });
    const ideaDup = makeItem("1", {
      title: "Android build checklist",
      detail: "Details for Android build checklist",
      reason: "followUp",
      updatedAt: "2026-12-15T09:40:00.000Z",
    });
    const uniqueIdea = makeItem("2", {
      title: "Create Rust benchmark space",
      reason: "decision",
      updatedAt: "2026-12-15T09:35:00.000Z",
    });

    const journal = makeJournal({
      feed: [regular, focused, urgentTask, reminderItem, hiddenItem, laterItem],
      ideas: [ideaDup, uniqueIdea],
      reminders: [reminderItem.id],
      briefing: {
        focus: "Android, Rust",
        read: [regular.id],
        feedback: [
          { itemId: hiddenItem.id, kind: "hide", until: null },
          { itemId: laterItem.id, kind: "later", until: FUTURE_ISO },
          { itemId: hashId("0"), kind: "hide", until: null },
        ],
      },
    });

    const brief = briefingForChat(journal, NOW_MS, MAIN_THREAD);
    const summary = buildBriefChangeSummary(journal, brief, "feed", NOW_MS);

    expect(summary.unreadFeedCount).toBe(3);
    expect(summary.unreadIdeasCount).toBe(2);
    expect(summary.highlights.map((h) => h.item.id)).toEqual([
      reminderItem.id,
      urgentTask.id,
      focused.id,
    ]);
    expect(
      summary.highlights.filter((h) => h.item.title === "Android build checklist"),
    ).toHaveLength(1);
    expect(summary.highlights[0]?.important).toBe(true);
    expect(summary.highlights[1]?.important).toBe(true);
    expect(summary.highlights[2]?.focused).toBe(true);
    expect(summary.markAllIds).not.toContain(hiddenItem.id);
    expect(summary.markAllIds).not.toContain(laterItem.id);
    expect(summary.markAllIds).not.toContain(regular.id);
    expect(summary.markAllIds).not.toContain(hashId("0"));

    expect(
      selectBriefViewItems({ journal, brief, tab: "feed", filter: "all", nowMs: NOW_MS }).map(
        (item) => item.id,
      ),
    ).not.toContain(hiddenItem.id);
    expect(
      selectBriefViewItems({ journal, brief, tab: "feed", filter: "later", nowMs: NOW_MS }).map(
        (item) => item.id,
      ),
    ).toEqual([laterItem.id]);
    expect(
      selectBriefViewItems({ journal, brief, tab: "feed", filter: "hidden", nowMs: NOW_MS }).map(
        (item) => item.id,
      ),
    ).toEqual([hiddenItem.id]);
  });

  it("recovers expired read-later items automatically and scopes ideas later/hidden lists", () => {
    const expiredLater = makeItem("a", { title: "Expired snooze" });
    const activeLaterIdea = makeItem("b", { title: "Snoozed idea", reason: "followUp" });
    const hiddenFeed = makeItem("c", { title: "Hidden feed" });

    const journal = makeJournal({
      feed: [expiredLater, hiddenFeed],
      ideas: [activeLaterIdea],
      briefing: {
        focus: "",
        read: [],
        feedback: [
          { itemId: expiredLater.id, kind: "later", until: PAST_ISO },
          { itemId: activeLaterIdea.id, kind: "later", until: FUTURE_ISO },
          { itemId: hiddenFeed.id, kind: "irrelevant", until: null },
        ],
      },
    });

    const brief = briefingForChat(journal, NOW_MS, MAIN_THREAD);
    expect(
      selectBriefViewItems({ journal, brief, tab: "feed", filter: "all", nowMs: NOW_MS }).map(
        (item) => item.id,
      ),
    ).toEqual([expiredLater.id]);
    expect(
      selectBriefViewItems({ journal, brief, tab: "ideas", filter: "later", nowMs: NOW_MS }).map(
        (item) => item.id,
      ),
    ).toEqual([activeLaterIdea.id]);
    expect(
      selectBriefViewItems({ journal, brief, tab: "ideas", filter: "hidden", nowMs: NOW_MS }),
    ).toEqual([]);
  });
});

describe("briefing update safety, focus validation, and idea drafts", () => {
  it("blocks journal mutations on permission loss, thread switch, revision conflict, or concurrent save", () => {
    const journal = makeJournal({ threadId: MAIN_THREAD, revision: REV_1 });

    expect(
      canSubmitJournalUpdate({
        allowed: true,
        journal,
        expectedThreadId: MAIN_THREAD,
        expectedRevision: REV_1,
        busy: false,
      }),
    ).toBe(true);

    expect(
      canSubmitJournalUpdate({
        allowed: false,
        journal,
        expectedThreadId: MAIN_THREAD,
        expectedRevision: REV_1,
        busy: false,
      }),
    ).toBe(false);

    expect(
      canSubmitJournalUpdate({
        allowed: true,
        journal,
        expectedThreadId: SIDE_THREAD,
        expectedRevision: REV_1,
        busy: false,
      }),
    ).toBe(false);

    expect(
      canSubmitJournalUpdate({
        allowed: true,
        journal,
        expectedThreadId: MAIN_THREAD,
        expectedRevision: REV_2,
        busy: false,
      }),
    ).toBe(false);

    expect(
      canSubmitJournalUpdate({
        allowed: true,
        journal,
        expectedThreadId: MAIN_THREAD,
        expectedRevision: REV_1,
        busy: true,
      }),
    ).toBe(false);

    expect(hasBriefFocusConflict(REV_1, REV_2)).toBe(true);
    expect(hasBriefFocusConflict(REV_1, REV_1)).toBe(false);
  });

  it("validates focus keywords up to 240 chars, allows clearing, and rejects control characters", () => {
    expect(validateBriefFocus("   ")).toBe("");
    expect(validateBriefFocus(" Android，Rust, release ")).toBe("Android，Rust, release");
    expect(validateBriefFocus("x".repeat(PAVRA_BRIEF_FOCUS_CHARS))).toHaveLength(240);
    expect(validateBriefFocus("x".repeat(PAVRA_BRIEF_FOCUS_CHARS + 1))).toBeNull();
    expect(validateBriefFocus("bad\u202Etext")).toBeNull();

    const item = makeItem("a", {
      title: "Android APK checklist",
      detail: "Verify Rust signing tool",
    });
    expect(matchedFocusTerms(item, "Android，Rust, travel")).toEqual(["android", "rust"]);
  });

  it("builds minimal idea drafts for space and machine work without untrusted URLs", () => {
    const idea = makeItem("a", {
      title: "  Prepare   Android\nrelease  verification  ",
      detail: "Run upgrade check on emulator.",
    });
    expect(buildIdeaSpaceDraftTitle(idea)).toBe("Prepare Android release verification");
    expect(buildIdeaWorkDraftText(idea)).toBe(
      "Prepare   Android\nrelease  verification\n\nRun upgrade check on emulator.",
    );

    const untrustedNews = makeItem("b", {
      title: "Headline",
      detail: "Brief",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://evil.example/phish",
        publisher: "Daily",
        publishedAt: NOW_ISO,
      },
    });
    expect(buildIdeaWorkDraftText(untrustedNews)).toBe("Headline\n\nBrief\n\nDaily · 2026-12-15");
    expect(buildIdeaWorkDraftText(untrustedNews)).not.toContain("evil.example");

    const trustedNews = makeItem("c", {
      title: "Headline",
      detail: "",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/rss/articles/trusted",
        publisher: "Daily",
        publishedAt: NOW_ISO,
      },
    });
    expect(buildIdeaWorkDraftText(trustedNews)).toBe(
      "Headline\n\nDaily · 2026-12-15\nhttps://news.google.com/rss/articles/trusted",
    );
  });
});

describe("briefing UI rendering and legacy compatibility", () => {
  it("keeps persistent card controls to save, discuss, and menu, moves follow-ups into menu, and guards external links", () => {
    const trustedNews = makeItem("a", {
      title: "Android 17 preview",
      detail: "SDK notes",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/rss/articles/android17",
        publisher: "Tech News",
        publishedAt: NOW_ISO,
      },
    });
    const untrustedNews = makeItem("b", {
      title: "Untrusted headline",
      detail: "Summary",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://evil.example/redirect",
        publisher: "Unknown",
        publishedAt: NOW_ISO,
      },
    });
    const assistantUpdate = makeItem("c", {
      title: "Release checklist updated",
      detail: "Signing checks look ready.",
      reason: "conversation",
    });

    const newsIdeaHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefItem
          item={trustedNews}
          session={makeSession({ openWork: vi.fn() })}
          ideas
          saved={false}
          unread
          important={false}
          focused
          reduced={false}
          activeFeedback={null}
          focusText="Android"
          topicQuery="Android release"
          tasks={[]}
          timestampFormat="24-hour"
          busy={false}
          onMarkRead={vi.fn()}
          onFeedback={vi.fn()}
        />
      </GTProvider>,
    );
    expect(newsIdeaHtml).toContain('href="https://news.google.com/rss/articles/android17"');
    expect(newsIdeaHtml).toContain('rel="noopener noreferrer"');
    expect(newsIdeaHtml).toContain("Discuss");
    expect(newsIdeaHtml).toContain('aria-label="Feedback · Android 17 preview"');
    expect(newsIdeaHtml).toContain("Matches your interests");
    expect(newsIdeaHtml).not.toContain('aria-label="Save for later"');
    expect(newsIdeaHtml).not.toContain("Use this idea");
    expect(newsIdeaHtml).not.toContain("Create a goal");
    expect(newsIdeaHtml).not.toContain("Create a space");
    expect(newsIdeaHtml).not.toContain("Review a machine task");
    expect(newsIdeaHtml).not.toContain("Why this surfaced");
    expect(newsIdeaHtml).not.toContain("Mark as read");

    const assistantFeedHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefItem
          item={assistantUpdate}
          session={makeSession()}
          ideas={false}
          saved={false}
          unread
          important={false}
          focused={false}
          reduced={false}
          activeFeedback={null}
          focusText=""
          tasks={[]}
          timestampFormat="24-hour"
          busy={false}
          onMarkRead={vi.fn()}
          onFeedback={vi.fn()}
        />
      </GTProvider>,
    );
    expect(assistantFeedHtml).toContain('aria-label="Save for later"');
    expect(assistantFeedHtml).toContain("Discuss");
    expect(assistantFeedHtml).toContain('aria-label="Feedback · Release checklist updated"');
    expect(assistantFeedHtml).toContain("data-pavra-assistant-avatar");
    expect(assistantFeedHtml).not.toContain("Create a goal");
    expect(assistantFeedHtml).not.toContain("Why this surfaced");
    expect(assistantFeedHtml).not.toContain("Mark as read");

    const untrustedHiddenHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefItem
          item={untrustedNews}
          session={makeSession()}
          ideas
          saved={false}
          unread={false}
          important={false}
          focused={false}
          reduced={false}
          activeFeedback={{ itemId: untrustedNews.id, kind: "hide", until: null }}
          focusText=""
          tasks={[]}
          timestampFormat="24-hour"
          busy={false}
          onMarkRead={vi.fn()}
          onFeedback={vi.fn()}
        />
      </GTProvider>,
    );
    expect(untrustedHiddenHtml).not.toContain("<a ");
    expect(untrustedHiddenHtml).not.toContain("evil.example");
    expect(untrustedHiddenHtml).toContain("Undo feedback");
    expect(untrustedHiddenHtml).toContain('aria-label="Feedback · Untrusted headline"');

    const labels = {
      newGoal: "Create a goal",
      createSpace: "Create a space",
      sendToMachine: "Review a machine task",
      why: "Why this surfaced",
      markRead: "Mark as read",
      markUnread: "Mark as unread",
      later: "Read later",
      irrelevant: "Not interested",
      repetitive: "Too repetitive",
      hide: "Hide this item",
      undo: "Undo feedback",
    };

    const feedMenu = buildBriefItemMenuEntries({
      ideas: false,
      canReviewWork: false,
      unread: true,
      activeFeedback: null,
      busy: false,
      labels,
    });
    expect(feedMenu.map((entry) => entry.label)).toEqual([
      "Create a goal",
      "Why this surfaced",
      "Mark as read",
      "Read later",
      "Not interested",
      "Too repetitive",
      "Hide this item",
    ]);

    const ideaMenuWithWork = buildBriefItemMenuEntries({
      ideas: true,
      canReviewWork: true,
      unread: true,
      activeFeedback: null,
      busy: false,
      labels,
    });
    expect(ideaMenuWithWork.map((entry) => entry.label)).toEqual([
      "Create a goal",
      "Create a space",
      "Review a machine task",
      "Why this surfaced",
      "Mark as read",
      "Read later",
      "Not interested",
      "Too repetitive",
      "Hide this item",
    ]);

    const ideaMenuWithoutWork = buildBriefItemMenuEntries({
      ideas: true,
      canReviewWork: false,
      unread: false,
      activeFeedback: { itemId: untrustedNews.id, kind: "hide", until: null },
      busy: true,
      labels,
    });
    expect(ideaMenuWithoutWork.map((entry) => entry.label)).toEqual([
      "Create a goal",
      "Create a space",
      "Why this surfaced",
      "Mark as unread",
      "Read later",
      "Not interested",
      "Too repetitive",
      "Hide this item",
      "Undo feedback",
    ]);
    expect(ideaMenuWithoutWork.filter((entry) => !entry.disabled).map((entry) => entry.id)).toEqual(
      ["newGoal", "createSpace", "why"],
    );
  });

  it("renders summary without duplicating unread counts in filters, and keeps focus editor briefing-only", () => {
    const item = makeItem("a", {
      title: "Waiting build approval",
      reason: "waiting",
      source: { kind: "task", taskId: hashId("9") },
    });
    const enabledJournal = makeJournal({
      feed: [item],
      reminders: [item.id],
    });
    const brief = briefingForChat(enabledJournal, NOW_MS, MAIN_THREAD);
    const summary = buildBriefChangeSummary(enabledJournal, brief, "feed", NOW_MS);

    const summaryHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefSummary
          summary={summary}
          tab="feed"
          hasActiveItems
          busy={false}
          onMarkAllRead={vi.fn()}
          onSelectHighlight={vi.fn()}
        />
        <AssistantBriefFilters
          tab="feed"
          filter="all"
          unreadCount={1}
          laterCount={2}
          hiddenCount={3}
          onSelect={vi.fn()}
        />
      </GTProvider>,
    );
    expect(summaryHtml).toContain("Since your last read");
    expect(summaryHtml).toContain("Activity feed 1");
    expect(summaryHtml).toContain("Mark all as read");
    expect(summaryHtml).toContain("Important");
    expect(summaryHtml).toContain("Waiting build approval");
    expect(summaryHtml).toContain("Saved updates");
    expect(summaryHtml).toContain("<span>Unread</span></button>");
    expect(summaryHtml).toContain("<span>Read later</span>");
    expect(summaryHtml).toContain(">2<");
    expect(summaryHtml).toContain("<span>Hidden</span>");
    expect(summaryHtml).toContain(">3<");

    const ideasItem = makeItem("b", {
      title: "Create Android release space",
      reason: "followUp",
    });
    const ideasJournal = makeJournal({ ideas: [ideasItem] });
    const ideasBrief = briefingForChat(ideasJournal, NOW_MS, MAIN_THREAD);
    const ideasSummary = buildBriefChangeSummary(ideasJournal, ideasBrief, "ideas", NOW_MS);
    const ideasSummaryHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefSummary
          summary={ideasSummary}
          tab="ideas"
          hasActiveItems
          busy={false}
          onMarkAllRead={vi.fn()}
          onSelectHighlight={vi.fn()}
        />
        <AssistantBriefFilters
          tab="ideas"
          filter="all"
          unreadCount={1}
          laterCount={0}
          hiddenCount={0}
          onSelect={vi.fn()}
        />
      </GTProvider>,
    );
    expect(ideasSummaryHtml).toContain("Since your last read");
    expect(ideasSummaryHtml).toContain("Ideas 1");
    expect(ideasSummaryHtml).toContain("<span>Unread</span></button>");
    expect(ideasSummaryHtml).not.toContain('<button type="button" class="flex min-h-10');

    const prefsWithBriefing = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantJournalPreferences
          journal={enabledJournal}
          busy={false}
          timestampFormat="24-hour"
          onUpdate={vi.fn(async () => true)}
        />
      </GTProvider>,
    );
    expect(prefsWithBriefing).toContain("What to follow");
    expect(prefsWithBriefing).toContain("Android, Rust");

    const { briefing: _omitted, ...legacyJournal } = enabledJournal;
    const prefsLegacy = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantJournalPreferences
          journal={legacyJournal}
          busy={false}
          timestampFormat="24-hour"
          onUpdate={vi.fn(async () => true)}
        />
      </GTProvider>,
    );
    expect(prefsLegacy).not.toContain("What to follow");

    const caughtUpJournal = makeJournal({
      feed: [item],
      briefing: { focus: "", read: [item.id], feedback: [] },
    });
    const caughtUpBrief = briefingForChat(caughtUpJournal, NOW_MS, MAIN_THREAD);
    const caughtUpSummary = buildBriefChangeSummary(caughtUpJournal, caughtUpBrief, "feed", NOW_MS);
    const caughtUpHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <AssistantBriefSummary
          summary={caughtUpSummary}
          tab="feed"
          hasActiveItems
          busy={false}
          onMarkAllRead={vi.fn()}
          onSelectHighlight={vi.fn()}
        />
      </GTProvider>,
    );
    expect(caughtUpHtml).toContain("You&#x27;re all caught up.");
    expect(caughtUpHtml).not.toContain("Mark all as read");
  });
});
