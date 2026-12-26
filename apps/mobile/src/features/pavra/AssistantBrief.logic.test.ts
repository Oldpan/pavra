import { briefingForChat, type BriefingView } from "@t3tools/client-runtime/pavra/journal";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_BRIEF_FOCUS_CHARS,
  PAVRA_BRIEF_READ_BATCH_MAX,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { describe, expect, it } from "vite-plus/test";

import {
  PAVRA_SPACE_DRAFT_TITLE_CHARS,
  PAVRA_WORK_DRAFT_CHARS,
  activeItemFeedback,
  briefTabBuckets,
  briefWhySignals,
  buildBriefFeedbackChange,
  buildBriefFocusChange,
  buildBriefMenuActions,
  buildBriefReadChange,
  buildBriefSummary,
  canRetryJournalAction,
  createBriefFocusDraft,
  dedupeBriefItems,
  evaluateBriefFocusDraft,
  hasActiveLaterFeedback,
  ideaMachineWorkDraft,
  ideaSpaceDraftTitle,
  isBriefItemUnread,
  isBriefingEnabled,
  reloadBriefFocusDraft,
  safeNewsExternalUrl,
} from "./AssistantBrief.logic";

const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const REV_1 = "a".repeat(64);
const REV_2 = "b".repeat(64);
const TOPIC_ID = "11111111-1111-4111-8111-111111111111";
const NOW_MS = Date.parse("2026-12-15T10:00:00.000Z");

const key = (ch: string) => ch.repeat(64);

function makeItem(id: string, overrides: Partial<PavraJournalItem> = {}): PavraJournalItem {
  return {
    id,
    title: "Android build status",
    detail: "Latest verification completed cleanly.",
    updatedAt: "2026-12-15T09:30:00.000Z",
    reason: "conversation",
    source: { kind: "message", threadId: MAIN_THREAD, messageId: `m-${id.slice(0, 4)}` },
    ...overrides,
  };
}

function makeJournal(overrides: Partial<PavraJournal> = {}): PavraJournal {
  return {
    threadId: MAIN_THREAD,
    revision: REV_1,
    preferences: {
      autoNotes: true,
      autoBriefs: true,
      importantReminders: false,
      quietFrom: 22 * 60,
      quietUntil: 8 * 60,
    },
    notes: [],
    shared: [],
    topics: [
      {
        id: TOPIC_ID,
        query: "Android 17",
        enabled: true,
        lastCheckedAt: "2026-12-15T08:00:00.000Z",
        failed: false,
      },
    ],
    feed: [],
    ideas: [],
    reminders: [],
    briefing: {
      focus: "android, release",
      read: [],
      feedback: [],
    },
    ...overrides,
  };
}

describe("AssistantBrief.logic", () => {
  it("keeps briefing disabled when journal.briefing is omitted for legacy hosts", () => {
    const legacy = makeJournal();
    const withoutBriefing: PavraJournal = {
      threadId: legacy.threadId,
      revision: legacy.revision,
      preferences: legacy.preferences,
      notes: legacy.notes,
      shared: legacy.shared,
      topics: legacy.topics,
      feed: [makeItem(key("1"))],
      ideas: [makeItem(key("2"), { reason: "followUp" })],
      reminders: [],
    };
    expect(isBriefingEnabled(withoutBriefing)).toBe(false);
    expect(createBriefFocusDraft(withoutBriefing)).toBeNull();
    expect(hasActiveLaterFeedback(withoutBriefing)).toBe(false);
    const view = briefingForChat(withoutBriefing, NOW_MS, MAIN_THREAD);
    expect(view.unread.size).toBe(0);
    expect(view.later).toHaveLength(0);
    expect(view.hidden).toHaveLength(0);
  });

  it("summarizes unread feed and ideas with urgent items first, deduplicated and without hidden or later entries", () => {
    const failedTask = makeItem(key("1"), {
      title: "APK signing failed on Mac",
      detail: "Keystore alias was missing.",
      reason: "failed",
      source: { kind: "task", taskId: key("a") },
      updatedAt: "2026-12-15T08:00:00.000Z",
    });
    const focusedNews = makeItem(key("2"), {
      title: "Android release notes updated",
      detail: "New NDK fixes.",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/abc123",
        publisher: "Example News",
        publishedAt: "2026-12-15T09:40:00.000Z",
      },
      updatedAt: "2026-12-15T09:40:00.000Z",
    });
    const duplicateNewsIdea = makeItem(key("3"), {
      title: "Check Android release notes",
      detail: "New NDK fixes.",
      reason: "followUp",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/abc123",
        publisher: "Example News",
        publishedAt: "2026-12-15T09:45:00.000Z",
      },
      updatedAt: "2026-12-15T09:45:00.000Z",
    });
    const freshIdea = makeItem(key("4"), {
      title: "Draft upgrade checklist",
      detail: "Compare debug and prod signatures.",
      reason: "followUp",
      updatedAt: "2026-12-15T09:50:00.000Z",
    });
    const hiddenItem = makeItem(key("5"), {
      title: "Hidden reminder",
      reason: "failed",
      source: { kind: "task", taskId: key("b") },
    });
    const laterItem = makeItem(key("6"), {
      title: "Deferred note",
      updatedAt: "2026-12-15T09:55:00.000Z",
    });
    const readItem = makeItem(key("7"), {
      title: "Already read",
      updatedAt: "2026-12-15T09:59:00.000Z",
    });

    const journal = makeJournal({
      feed: [focusedNews, failedTask, hiddenItem, laterItem, readItem],
      ideas: [duplicateNewsIdea, freshIdea],
      reminders: [failedTask.id],
      briefing: {
        focus: "android, release",
        read: [readItem.id],
        feedback: [
          { itemId: hiddenItem.id, kind: "hide", until: null },
          { itemId: laterItem.id, kind: "later", until: "2026-12-16T10:00:00.000Z" },
        ],
      },
    });

    const view = briefingForChat(journal, NOW_MS, MAIN_THREAD);
    const summary = buildBriefSummary(journal, view, NOW_MS, 3);

    expect(summary.unreadFeedCount).toBe(2);
    expect(summary.unreadIdeasCount).toBe(2);
    expect(summary.unreadTotal).toBe(4);
    expect(summary.unreadIds).not.toContain(hiddenItem.id);
    expect(summary.unreadIds).not.toContain(laterItem.id);
    expect(summary.unreadIds).not.toContain(readItem.id);
    // Duplicate news link across feed & ideas appears only once in highlights; focused outranks newer unfocused.
    expect(summary.highlights.map((entry) => entry.item.id)).toEqual([
      failedTask.id,
      duplicateNewsIdea.id,
      freshIdea.id,
    ]);
    expect(summary.highlights[0]?.urgent).toBe(true);
    expect(summary.highlights[1]?.focused).toBe(true);
    expect(summary.highlights[2]?.focused).toBe(false);
    expect(summary.hasAnyItems).toBe(true);
  });

  it("scopes later and hidden buckets per tab, expires snoozed items, and never resurrects hidden items", () => {
    const feedActive = makeItem(key("1"), { title: "Feed active" });
    const feedLater = makeItem(key("2"), { title: "Feed later" });
    const feedHidden = makeItem(key("3"), { title: "Feed hidden" });
    const ideaActive = makeItem(key("4"), { title: "Idea active", reason: "followUp" });
    const ideaIrrelevant = makeItem(key("5"), { title: "Idea irrelevant", reason: "followUp" });

    const journal = makeJournal({
      feed: [feedActive, feedLater, feedHidden],
      ideas: [ideaActive, ideaIrrelevant],
      briefing: {
        focus: "",
        read: [feedActive.id],
        feedback: [
          { itemId: feedLater.id, kind: "later", until: "2026-12-15T12:00:00.000Z" },
          { itemId: feedHidden.id, kind: "hide", until: null },
          { itemId: ideaIrrelevant.id, kind: "irrelevant", until: null },
        ],
      },
    });

    const view = briefingForChat(journal, NOW_MS, MAIN_THREAD);
    const feedBuckets = briefTabBuckets(journal, view, "feed", NOW_MS);
    const ideaBuckets = briefTabBuckets(journal, view, "ideas", NOW_MS);

    expect(feedBuckets.all.map((item) => item.id)).toEqual([feedActive.id]);
    expect(feedBuckets.unread).toHaveLength(0);
    expect(feedBuckets.later.map((item) => item.id)).toEqual([feedLater.id]);
    expect(feedBuckets.hidden.map((item) => item.id)).toEqual([feedHidden.id]);
    expect(isBriefItemUnread(journal, view, feedActive.id)).toBe(false);
    expect(isBriefItemUnread(journal, view, feedLater.id)).toBe(true);
    expect(isBriefItemUnread(journal, view, feedHidden.id)).toBe(true);

    expect(ideaBuckets.all.map((item) => item.id)).toEqual([ideaActive.id]);
    expect(ideaBuckets.unread.map((item) => item.id)).toEqual([ideaActive.id]);
    expect(ideaBuckets.later).toHaveLength(0);
    expect(ideaBuckets.hidden.map((item) => item.id)).toEqual([ideaIrrelevant.id]);

    // Defensively block resurrection even if a malformed view leaks a hidden item back into feed.
    const leakedView: BriefingView = {
      ...view,
      feed: [...view.feed, feedHidden, feedLater],
    };
    const defended = briefTabBuckets(journal, leakedView, "feed", NOW_MS);
    expect(defended.all.map((item) => item.id)).toEqual([feedActive.id]);

    // Once the `later` deadline passes, the item returns to active without resurrecting hidden ones.
    const afterSnoozeMs = Date.parse("2026-12-15T12:01:00.000Z");
    const expiredView = briefingForChat(journal, afterSnoozeMs, MAIN_THREAD);
    const expiredBuckets = briefTabBuckets(journal, expiredView, "feed", afterSnoozeMs);
    expect(expiredBuckets.all.map((item) => item.id)).toContain(feedLater.id);
    expect(expiredBuckets.later).toHaveLength(0);
    expect(expiredBuckets.hidden.map((item) => item.id)).toEqual([feedHidden.id]);
  });

  it("deduplicates repeated IDs and canonical Google News URLs and validates external links", () => {
    const first = makeItem(key("1"), {
      title: "First copy",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/same123",
        publisher: "Pub A",
        publishedAt: "2026-12-15T09:00:00.000Z",
      },
    });
    const hashDup = makeItem(key("2"), {
      title: "Duplicate with hash",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/same123#top",
        publisher: "Pub A",
        publishedAt: "2026-12-15T09:00:00.000Z",
      },
    });
    const untrusted = makeItem(key("3"), {
      title: "Untrusted link",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://evil.example/phish",
        publisher: "Evil",
        publishedAt: "2026-12-15T09:00:00.000Z",
      },
    });

    expect(dedupeBriefItems([first, first, hashDup]).map((item) => item.id)).toEqual([first.id]);
    expect(safeNewsExternalUrl(first.source)).toBe("https://news.google.com/articles/same123");
    expect(safeNewsExternalUrl(hashDup.source)).toBe("https://news.google.com/articles/same123");
    expect(safeNewsExternalUrl(untrusted.source)).toBeNull();
  });

  it("validates focus keyword drafts, allows clearing, and resolves revision conflicts safely", () => {
    const journal = makeJournal({
      briefing: { focus: "android, release", read: [], feedback: [] },
    });
    const draft = createBriefFocusDraft(journal);
    expect(draft).not.toBeNull();

    // Clearing focus keywords is valid and dirty.
    const cleared = evaluateBriefFocusDraft({ ...draft!, text: "   " }, journal);
    expect(cleared).toEqual({
      normalized: "",
      valid: true,
      dirty: true,
      conflict: false,
      length: 0,
    });
    expect(buildBriefFocusChange(cleared)).toEqual({ action: "briefFocus", focus: "" });

    // Over-length and control characters are rejected.
    const overlong = evaluateBriefFocusDraft(
      { ...draft!, text: "x".repeat(PAVRA_BRIEF_FOCUS_CHARS + 1) },
      journal,
    );
    expect(overlong.valid).toBe(false);
    expect(buildBriefFocusChange(overlong)).toBeNull();

    const controlChars = evaluateBriefFocusDraft({ ...draft!, text: "android\u0007" }, journal);
    expect(controlChars.valid).toBe(false);
    expect(buildBriefFocusChange(controlChars)).toBeNull();

    // Unrelated revision bump keeps local edits upon reload; conflicting focus change resets.
    const editedDraft = { ...draft!, text: "android, relay, apk" };
    const unrelatedRev = makeJournal({
      revision: REV_2,
      briefing: { focus: "android, release", read: [key("1")], feedback: [] },
    });
    const staleEval = evaluateBriefFocusDraft(editedDraft, unrelatedRev);
    expect(staleEval.conflict).toBe(true);
    expect(buildBriefFocusChange(staleEval)).toBeNull();
    expect(reloadBriefFocusDraft(editedDraft, unrelatedRev)).toEqual({
      ...editedDraft,
      baseRevision: REV_2,
    });

    const remoteFocusEdited = makeJournal({
      revision: REV_2,
      briefing: { focus: "ios, mac", read: [], feedback: [] },
    });
    expect(reloadBriefFocusDraft(editedDraft, remoteFocusEdited)).toBeNull();
  });

  it("prefills space titles and machine work drafts solely from the selected idea", () => {
    const longIdea = makeItem(key("1"), {
      title: `  Verify   Android\n  ${"upgrade ".repeat(20)}`,
      detail: "Run signed APK check on Mac emulator.",
      reason: "followUp",
    });
    const spaceTitle = ideaSpaceDraftTitle(longIdea);
    expect(spaceTitle.length).toBeLessThanOrEqual(PAVRA_SPACE_DRAFT_TITLE_CHARS);
    expect(spaceTitle).not.toContain("\n");
    expect(spaceTitle.startsWith("Verify Android upgrade")).toBe(true);

    const workDraft = ideaMachineWorkDraft(longIdea);
    expect(workDraft).toContain("Run signed APK check on Mac emulator.");
    expect(workDraft!.length).toBeLessThanOrEqual(PAVRA_WORK_DRAFT_CHARS);

    // News idea keeps trusted canonical URL and drops untrusted URLs.
    const trustedNewsIdea = makeItem(key("2"), {
      title: "Check Kotlin release",
      detail: "Review compiler changes.",
      reason: "followUp",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/kotlin2#frag",
        publisher: "Kotlin Blog",
        publishedAt: "2026-12-15T07:00:00.000Z",
      },
    });
    expect(ideaMachineWorkDraft(trustedNewsIdea)).toBe(
      "Check Kotlin release\n\nReview compiler changes.\n\nKotlin Blog · 2026-12-15\nhttps://news.google.com/articles/kotlin2",
    );

    const untrustedNewsIdea = makeItem(key("3"), {
      title: "Check external link",
      detail: "Suspicious domain.",
      reason: "followUp",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://evil.example/redirect?to=local",
        publisher: "Unknown",
        publishedAt: "2026-12-15T07:00:00.000Z",
      },
    });
    const safeDraft = ideaMachineWorkDraft(untrustedNewsIdea);
    expect(safeDraft).toBe("Check external link\n\nSuspicious domain.\n\nUnknown · 2026-12-15");
    expect(safeDraft).not.toContain("evil.example");
  });

  it("builds bounded briefRead/briefFeedback actions and extracts why-signals accurately", () => {
    expect(buildBriefReadChange([], true)).toBeNull();
    const manyIds = Array.from({ length: PAVRA_BRIEF_READ_BATCH_MAX + 5 }, (_, idx) =>
      idx.toString(16).padStart(64, "0"),
    );
    const batch = buildBriefReadChange([manyIds[0]!, ...manyIds], true);
    expect(batch?.itemIds).toHaveLength(PAVRA_BRIEF_READ_BATCH_MAX);
    expect(new Set(batch?.itemIds).size).toBe(PAVRA_BRIEF_READ_BATCH_MAX);
    expect(buildBriefFeedbackChange(key("1"), "undo")).toEqual({
      action: "briefFeedback",
      itemId: key("1"),
      kind: "undo",
    });

    const item = makeItem(key("1"), {
      title: "Android 17 release checklist",
      detail: "Test relay reconnect",
      reason: "topic",
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/rel17",
        publisher: "Android Developers",
        publishedAt: "2026-12-15T08:30:00.000Z",
      },
    });
    const journal = makeJournal({
      feed: [item],
      briefing: {
        focus: "android, release, ios",
        read: [],
        feedback: [{ itemId: key("9"), kind: "later", until: "2026-12-16T00:00:00.000Z" }],
      },
    });
    const view = briefingForChat(journal, NOW_MS, MAIN_THREAD);
    const why = briefWhySignals(journal, view, item, NOW_MS);
    expect(why.focused).toBe(true);
    expect(why.matchedFocusTerms).toEqual(["android", "release"]);
    expect(why.topicQuery).toBe("Android 17");
    expect(why.feedbackKind).toBeNull();
    expect(activeItemFeedback(journal.briefing, key("9"), NOW_MS)).toEqual({
      kind: "later",
      until: "2026-12-16T00:00:00.000Z",
    });
  });

  it("guards retries against permission loss, chat switches, and revision conflicts", () => {
    const journal = makeJournal({ threadId: MAIN_THREAD, revision: REV_1 });
    const failed = { revision: REV_1, threadId: MAIN_THREAD };

    expect(canRetryJournalAction(failed, journal, true)).toBe("ready");
    expect(canRetryJournalAction(failed, journal, false)).toBe("unavailable");
    expect(
      canRetryJournalAction(failed, makeJournal({ threadId: SIDE_THREAD, revision: REV_1 }), true),
    ).toBe("unavailable");
    expect(
      canRetryJournalAction(failed, makeJournal({ threadId: MAIN_THREAD, revision: REV_2 }), true),
    ).toBe("conflict");
  });

  it("places follow-up actions and why explanation inside the overflow menu with permission and busy guards", () => {
    const labels = {
      newGoal: "Create a goal",
      createSpace: "Create a space",
      sendToMachine: "Review a machine task",
      why: "Why this surfaced",
      markRead: "Mark as read",
      markUnread: "Mark as unread",
      undo: "Undo feedback",
      later: "Read later",
      irrelevant: "Not interested",
      repetitive: "Too repetitive",
      hide: "Hide this item",
    };

    const feedActions = buildBriefMenuActions({
      ideas: false,
      canReviewWork: false,
      isUnread: true,
      whyExpanded: false,
      activeFeedback: null,
      busy: false,
      labels,
    });
    expect(feedActions.map((action) => action.id)).toEqual([
      "createGoal",
      "why",
      "markRead",
      "later",
      "irrelevant",
      "repetitive",
      "hide",
    ]);

    const ideaActions = buildBriefMenuActions({
      ideas: true,
      canReviewWork: true,
      isUnread: true,
      whyExpanded: true,
      activeFeedback: null,
      busy: false,
      labels,
    });
    expect(ideaActions.map((action) => action.id)).toEqual([
      "createGoal",
      "createSpace",
      "sendToMachine",
      "why",
      "markRead",
      "later",
      "irrelevant",
      "repetitive",
      "hide",
    ]);
    expect(ideaActions.find((action) => action.id === "why")?.checked).toBe(true);

    const recoveryBusyActions = buildBriefMenuActions({
      ideas: true,
      canReviewWork: false,
      isUnread: false,
      whyExpanded: false,
      activeFeedback: { kind: "later", until: "2026-12-16T10:00:00.000Z" },
      busy: true,
      labels,
    });
    expect(recoveryBusyActions.map((action) => action.id)).toEqual([
      "createGoal",
      "createSpace",
      "why",
      "markUnread",
      "undo",
      "irrelevant",
      "repetitive",
      "hide",
    ]);
    expect(
      recoveryBusyActions.filter((action) => !action.disabled).map((action) => action.id),
    ).toEqual(["createGoal", "createSpace", "why"]);
    expect(recoveryBusyActions.find((action) => action.id === "hide")?.destructive).toBe(true);
  });
});
