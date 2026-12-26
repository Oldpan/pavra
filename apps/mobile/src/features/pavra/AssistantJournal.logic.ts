import { clockTime, parseClockTime } from "@t3tools/client-runtime/pavra/journal";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SUMMARY_CHARS,
  type PavraJournal,
  type PavraJournalPreferences,
} from "@t3tools/contracts/pavraJournal";

export function normalizeShareSummary(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > PAVRA_SUMMARY_CHARS) return null;
  return trimmed;
}

export function matchingJournalForThread(
  journal: PavraJournal | null,
  threadId: ThreadId,
): PavraJournal | null {
  return journal !== null && journal.threadId === threadId ? journal : null;
}

export interface QuietHoursDraft {
  readonly baseRevision: string;
  readonly initialFrom: number;
  readonly initialUntil: number;
  readonly fromText: string;
  readonly untilText: string;
}

export function createQuietHoursDraft(journal: PavraJournal): QuietHoursDraft {
  return {
    baseRevision: journal.revision,
    initialFrom: journal.preferences.quietFrom,
    initialUntil: journal.preferences.quietUntil,
    fromText: clockTime(journal.preferences.quietFrom),
    untilText: clockTime(journal.preferences.quietUntil),
  };
}

export interface QuietHoursEvaluation {
  readonly fromMinutes: number | null;
  readonly untilMinutes: number | null;
  readonly valid: boolean;
  readonly dirty: boolean;
  readonly conflict: boolean;
}

export function evaluateQuietHoursDraft(
  draft: QuietHoursDraft | null,
  journal: PavraJournal,
): QuietHoursEvaluation {
  if (draft === null) {
    return {
      fromMinutes: journal.preferences.quietFrom,
      untilMinutes: journal.preferences.quietUntil,
      valid: true,
      dirty: false,
      conflict: false,
    };
  }
  const fromMinutes = parseClockTime(draft.fromText);
  const untilMinutes = parseClockTime(draft.untilText);
  const valid = fromMinutes !== null && untilMinutes !== null;
  const dirty =
    draft.fromText.trim() !== clockTime(draft.initialFrom) ||
    draft.untilText.trim() !== clockTime(draft.initialUntil);
  const conflict = journal.revision !== draft.baseRevision;
  return { fromMinutes, untilMinutes, valid, dirty, conflict };
}

export function buildQuietHoursPreferences(
  current: PavraJournalPreferences,
  evaluation: QuietHoursEvaluation,
): PavraJournalPreferences | null {
  if (
    !evaluation.valid ||
    !evaluation.dirty ||
    evaluation.conflict ||
    evaluation.fromMinutes === null ||
    evaluation.untilMinutes === null
  ) {
    return null;
  }
  return {
    ...current,
    quietFrom: evaluation.fromMinutes,
    quietUntil: evaluation.untilMinutes,
  };
}

export function reloadQuietHoursDraft(
  draft: QuietHoursDraft,
  journal: PavraJournal,
): QuietHoursDraft | null {
  if (
    journal.preferences.quietFrom === draft.initialFrom &&
    journal.preferences.quietUntil === draft.initialUntil
  ) {
    return { ...draft, baseRevision: journal.revision };
  }
  return null;
}

export interface ShareNoteDraft {
  readonly noteId: string;
  readonly baseRevision: string;
  readonly initialSummary: string;
  readonly summary: string;
}

export type ShareNoteConflict = "none" | "missing" | "changed";

export function evaluateShareNoteConflict(
  draft: ShareNoteDraft,
  journal: PavraJournal,
): ShareNoteConflict {
  const current = journal.notes.find((note) => note.id === draft.noteId);
  if (!current) return "missing";
  return journal.revision !== draft.baseRevision ? "changed" : "none";
}

export function reloadShareNoteDraft(
  draft: ShareNoteDraft,
  journal: PavraJournal,
): ShareNoteDraft | null {
  const current = journal.notes.find((note) => note.id === draft.noteId);
  if (!current) return null;
  return {
    noteId: current.id,
    baseRevision: journal.revision,
    initialSummary: current.summary,
    // Keep the user's edited summary if the underlying note text itself was unchanged.
    summary: current.summary === draft.initialSummary ? draft.summary : current.summary,
  };
}
