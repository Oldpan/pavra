import { journalItemToActivity } from "@t3tools/client-runtime/pavra/journal";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SUMMARY_CHARS,
  type PavraJournal,
  type PavraJournalItem,
} from "@t3tools/contracts/pavraJournal";
import { describe, expect, it } from "vite-plus/test";

import {
  buildQuietHoursPreferences,
  createQuietHoursDraft,
  evaluateQuietHoursDraft,
  evaluateShareNoteConflict,
  matchingJournalForThread,
  normalizeShareSummary,
  reloadQuietHoursDraft,
  reloadShareNoteDraft,
} from "./AssistantJournal.logic";

const MAIN_THREAD = ThreadId.make("pavra-assistant-main");
const SIDE_THREAD = ThreadId.make("pavra-assistant-side-11111111-1111-4111-8111-111111111111");
const REV_1 = "a".repeat(64);
const REV_2 = "b".repeat(64);
const ITEM_KEY_1 = "1".repeat(64);
const NOTE_KEY_1 = "3".repeat(64);
const TOPIC_ID = "11111111-1111-4111-8111-111111111111";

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
    notes: [
      {
        id: NOTE_KEY_1,
        summary: "Prefers concise Chinese summaries.",
        source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-1" },
        updatedAt: "2026-12-14T10:00:00.000Z",
      },
    ],
    shared: [],
    topics: [],
    feed: [],
    ideas: [],
    reminders: [],
    ...overrides,
  };
}

function makeJournalItem(overrides: Partial<PavraJournalItem> = {}): PavraJournalItem {
  return {
    id: ITEM_KEY_1,
    title: "Build succeeded",
    detail: "All targeted checks passed.",
    updatedAt: "2026-12-14T10:05:00.000Z",
    reason: "conversation",
    source: { kind: "message", threadId: MAIN_THREAD, messageId: "m-1" },
    ...overrides,
  };
}

describe("AssistantJournal.logic", () => {
  it("rejects cross-session journal snapshots", () => {
    const journal = makeJournal({ threadId: MAIN_THREAD });
    expect(matchingJournalForThread(journal, MAIN_THREAD)).toBe(journal);
    expect(matchingJournalForThread(journal, SIDE_THREAD)).toBeNull();
  });

  it("enforces share summary bounds", () => {
    expect(normalizeShareSummary("   ")).toBeNull();
    expect(normalizeShareSummary("a".repeat(PAVRA_SUMMARY_CHARS))).toBe(
      "a".repeat(PAVRA_SUMMARY_CHARS),
    );
    expect(normalizeShareSummary("a".repeat(PAVRA_SUMMARY_CHARS + 1))).toBeNull();
  });

  it("never passes news sources into workspace goal PavraSource", () => {
    const newsItem = makeJournalItem({
      source: {
        kind: "news",
        topicId: TOPIC_ID,
        url: "https://news.google.com/articles/1",
        publisher: "Example News",
        publishedAt: "2026-12-14T11:00:00.000Z",
      },
    });
    expect(journalItemToActivity(newsItem, false)).toBeNull();
    expect(journalItemToActivity(makeJournalItem(), true)?.source).toEqual({
      kind: "message",
      threadId: MAIN_THREAD,
      messageId: "m-1",
    });
  });

  it("parses quiet hours including fullwidth colons and blocks concurrent revision overwrites", () => {
    const journal = makeJournal();
    const draft = {
      ...createQuietHoursDraft(journal),
      fromText: "23：15",
      untilText: "07:30",
    };
    const ok = evaluateQuietHoursDraft(draft, journal);
    expect(ok).toEqual({
      fromMinutes: 23 * 60 + 15,
      untilMinutes: 7 * 60 + 30,
      valid: true,
      dirty: true,
      conflict: false,
    });
    expect(buildQuietHoursPreferences(journal.preferences, ok)).toEqual({
      ...journal.preferences,
      quietFrom: 23 * 60 + 15,
      quietUntil: 7 * 60 + 30,
    });

    const stale = evaluateQuietHoursDraft(draft, makeJournal({ revision: REV_2 }));
    expect(stale.conflict).toBe(true);
    expect(buildQuietHoursPreferences(journal.preferences, stale)).toBeNull();
    expect(reloadQuietHoursDraft(draft, makeJournal({ revision: REV_2 }))).toEqual({
      ...draft,
      baseRevision: REV_2,
    });
    expect(
      reloadQuietHoursDraft(
        draft,
        makeJournal({
          revision: REV_2,
          preferences: { ...journal.preferences, quietFrom: 21 * 60 },
        }),
      ),
    ).toBeNull();
  });

  it("preserves edited share summary across unrelated journal revisions and detects forgotten notes", () => {
    const initial = makeJournal();
    const draft = {
      noteId: NOTE_KEY_1,
      baseRevision: REV_1,
      initialSummary: initial.notes[0]!.summary,
      summary: "Edited concise summary",
    };
    const concurrentSameNote = makeJournal({ revision: REV_2 });
    expect(evaluateShareNoteConflict(draft, concurrentSameNote)).toBe("changed");
    expect(reloadShareNoteDraft(draft, concurrentSameNote)).toEqual({
      noteId: NOTE_KEY_1,
      baseRevision: REV_2,
      initialSummary: initial.notes[0]!.summary,
      summary: "Edited concise summary",
    });

    const noteForgotten = makeJournal({ revision: REV_2, notes: [] });
    expect(evaluateShareNoteConflict(draft, noteForgotten)).toBe("missing");
    expect(reloadShareNoteDraft(draft, noteForgotten)).toBeNull();
  });
});
