// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW atomic sibling sidecar for autonomous Goal Bookkeeping briefings, updates, and actionable suggestions (v2.18.1 rollback-safe).
import * as NodePath from "node:path";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PavraGoalBookkeepingEntry,
  type PavraGoalSuggestionResultRef,
} from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  fingerprintSourceHandle,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, type MemoryExclusionsStore } from "./memoryVersioning.ts";
import {
  emitGoalBookkeepingStoreChanged,
  withBindingGoalBookkeepingLock,
} from "./memoryWriteCoordinator.ts";

const uuid = Schema.String.check(Schema.isUUID());
const key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 64;
const MAX_DISMISSED = 256;

const DismissedSuggestionRecordSchema = Schema.Struct({
  goalId: uuid,
  fingerprint: key,
  dismissedAt: IsoDateTime,
});

const StoredGoalBookkeepingSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  lastScheduledPassAt: Schema.NullOr(IsoDateTime),
  entries: Schema.Array(PavraGoalBookkeepingEntry).check(Schema.isMaxLength(MAX_ENTRIES)),
  dismissedFingerprints: Schema.Array(DismissedSuggestionRecordSchema).check(
    Schema.isMaxLength(MAX_DISMISSED),
  ),
});
export type StoredGoalBookkeeping = typeof StoredGoalBookkeepingSchema.Type;
export type StoredGoalBookkeepingEntry = PavraGoalBookkeepingEntry;

const codec = Schema.fromJsonString(StoredGoalBookkeepingSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = () => new AssistantFileError({ message: "Invalid goal bookkeeping data." });

export function goalBookkeepingPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "goal-bookkeeping");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

function defaultGoalBookkeeping(bindingId: string): StoredGoalBookkeeping {
  return {
    version: 1,
    bindingId,
    lastScheduledPassAt: null,
    entries: [],
    dismissedFingerprints: [],
  };
}

function isTextExcluded(
  text: string | undefined,
  lookup: ExclusionLookup,
  extraTerms?: readonly string[],
): boolean {
  return textMatchesExclusionLookup(text, lookup, extraTerms ? { extraTerms } : undefined);
}

function isSuggestionExcluded(
  suggestion: StoredGoalBookkeepingEntry["suggestions"][number],
  lookup: ExclusionLookup,
  extraTerms?: readonly string[],
): boolean {
  if (
    isTextExcluded(suggestion.title, lookup, extraTerms) ||
    isTextExcluded(suggestion.reason, lookup, extraTerms)
  ) {
    return true;
  }
  const payload = suggestion.payload;
  switch (payload.actionKind) {
    case "start_side_chat":
      return (
        isTextExcluded(payload.chatTitle, lookup, extraTerms) ||
        isTextExcluded(payload.initialPrompt, lookup, extraTerms)
      );
    case "add_subgoal":
      return (
        isTextExcluded(payload.subgoalTitle, lookup, extraTerms) ||
        isTextExcluded(payload.subgoalDetail, lookup, extraTerms)
      );
    case "propose_routine":
      return isTextExcluded(payload.text, lookup, extraTerms);
  }
}

export function goalBookkeepingStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = goalBookkeepingPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function readUnlocked(bindingId: string): Promise<StoredGoalBookkeeping> {
    const paths = goalBookkeepingPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultGoalBookkeeping(bindingId);
      throw invalid();
    }
  }

  async function writeUnlocked(bindingId: string, data: StoredGoalBookkeeping): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  function read(bindingId: string): Promise<StoredGoalBookkeeping> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, () => readUnlocked(bindingId));
  }

  function upsertEntry(
    bindingId: string,
    incoming: StoredGoalBookkeepingEntry,
    options?: { readonly lastScheduledPassAt?: IsoDateTime },
  ): Promise<StoredGoalBookkeepingEntry> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const dismissedSet = new Set(
        current.dismissedFingerprints
          .filter((row) => row.goalId === incoming.goalId)
          .map((row) => row.fingerprint),
      );
      const existing = current.entries.find((e) => e.goalId === incoming.goalId);

      // Drop `status === "dismissed"` entries from `entry.suggestions` because
      // `dismissedFingerprints` (cap 256) already tracks dismissed suggestions durably.
      // Order active `pending` suggestions FIRST, followed by recent `accepted` suggestions up to
      // the 8-item cap, so historical decisions can NEVER starve new pending suggestions!
      const acceptedByFp = new Map<string, StoredGoalBookkeepingEntry["suggestions"][number]>();
      const pendingByFp = new Map<string, StoredGoalBookkeepingEntry["suggestions"][number]>();
      for (const prev of existing?.suggestions ?? []) {
        if (prev.status === "dismissed") {
          dismissedSet.add(prev.fingerprint);
          continue;
        }
        if (prev.status === "accepted") {
          acceptedByFp.set(prev.fingerprint, prev);
        } else {
          pendingByFp.set(prev.fingerprint, prev);
        }
      }
      const activePending: StoredGoalBookkeepingEntry["suggestions"][number][] = [];
      const seenFp = new Set<string>();
      for (const cand of incoming.suggestions) {
        if (
          dismissedSet.has(cand.fingerprint) ||
          acceptedByFp.has(cand.fingerprint) ||
          seenFp.has(cand.fingerprint)
        ) {
          continue;
        }
        seenFp.add(cand.fingerprint);
        activePending.push(pendingByFp.get(cand.fingerprint) ?? cand);
        if (activePending.length >= 8) break;
      }
      for (const prev of pendingByFp.values()) {
        if (activePending.length >= 8) break;
        if (dismissedSet.has(prev.fingerprint) || seenFp.has(prev.fingerprint)) continue;
        seenFp.add(prev.fingerprint);
        activePending.push(prev);
      }
      const recentAccepted = Array.from(acceptedByFp.values()).filter(
        (s) => !seenFp.has(s.fingerprint),
      );
      const mergedSuggestions = [...activePending, ...recentAccepted].slice(0, 8);

      // Merge recent updates (newest first, deduped by summary, capped at 12).
      const mergedUpdates: StoredGoalBookkeepingEntry["updates"][number][] = [];
      const seenSummaries = new Set<string>();
      for (const upd of [...incoming.updates, ...(existing?.updates ?? [])]) {
        const keyStr = upd.summary.trim().toLowerCase();
        if (!keyStr || seenSummaries.has(keyStr)) continue;
        seenSummaries.add(keyStr);
        mergedUpdates.push(upd);
        if (mergedUpdates.length >= 12) break;
      }

      const mergedEntry: StoredGoalBookkeepingEntry = {
        goalId: incoming.goalId,
        briefingSummary: incoming.briefingSummary,
        lastStudiedAt: incoming.lastStudiedAt,
        usedModel: incoming.usedModel,
        updates: mergedUpdates,
        suggestions: mergedSuggestions.slice(0, 8),
      };

      const nextState: StoredGoalBookkeeping = {
        ...current,
        lastScheduledPassAt: options?.lastScheduledPassAt ?? current.lastScheduledPassAt,
        entries: [
          mergedEntry,
          ...current.entries.filter((e) => e.goalId !== incoming.goalId),
        ].slice(0, MAX_ENTRIES),
      };
      await writeUnlocked(bindingId, nextState);
      return mergedEntry;
    });
  }

  function recordScheduledPass(bindingId: string, nowIso: IsoDateTime): Promise<void> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      await writeUnlocked(bindingId, { ...current, lastScheduledPassAt: nowIso });
    });
  }

  function markSuggestionAccepted(
    bindingId: string,
    goalId: string,
    suggestionId: string,
    resultRef: PavraGoalSuggestionResultRef,
    nowIso: IsoDateTime,
  ): Promise<{
    readonly status: "accepted" | "already_dismissed" | "not_found";
    readonly entry: StoredGoalBookkeepingEntry | null;
  }> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const entry = current.entries.find((e) => e.goalId === goalId);
      if (!entry) return { status: "not_found", entry: null };
      const target = entry.suggestions.find((s) => s.suggestionId === suggestionId);
      if (!target) return { status: "not_found", entry };
      const dismissedFp = current.dismissedFingerprints.some(
        (row) => row.goalId === goalId && row.fingerprint === target.fingerprint,
      );
      // Never overwrite a dismissed suggestion (or dismissed fingerprint) back to "accepted".
      if (target.status === "dismissed" || dismissedFp) {
        return { status: "already_dismissed", entry };
      }
      const suggestions = entry.suggestions.map((s) =>
        s.suggestionId === suggestionId
          ? {
              ...s,
              status: "accepted" as const,
              decidedAt: nowIso,
              resultRef,
            }
          : s,
      );
      const updatedEntry: StoredGoalBookkeepingEntry = { ...entry, suggestions };
      await writeUnlocked(bindingId, {
        ...current,
        entries: [updatedEntry, ...current.entries.filter((e) => e.goalId !== goalId)].slice(
          0,
          MAX_ENTRIES,
        ),
      });
      return { status: "accepted", entry: updatedEntry };
    });
  }

  function markSuggestionDismissed(
    bindingId: string,
    goalId: string,
    suggestionId: string,
    nowIso: IsoDateTime,
  ): Promise<{
    readonly found: boolean;
    readonly alreadyDecided?: "accepted" | "dismissed";
    readonly entry?: StoredGoalBookkeepingEntry;
  }> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const entry = current.entries.find((e) => e.goalId === goalId);
      if (!entry) return { found: false };
      const target = entry.suggestions.find((s) => s.suggestionId === suggestionId);
      if (!target) return { found: false };
      if (target.status === "accepted") {
        return { found: true, alreadyDecided: "accepted", entry };
      }
      if (target.status === "dismissed") {
        return { found: true, alreadyDecided: "dismissed", entry };
      }
      const suggestions = entry.suggestions.map((s) =>
        s.suggestionId === suggestionId
          ? { ...s, status: "dismissed" as const, decidedAt: nowIso }
          : s,
      );
      const updatedEntry: StoredGoalBookkeepingEntry = { ...entry, suggestions };
      const dismissedFingerprints = [
        { goalId, fingerprint: target.fingerprint, dismissedAt: nowIso },
        ...current.dismissedFingerprints.filter(
          (row) => !(row.goalId === goalId && row.fingerprint === target.fingerprint),
        ),
      ].slice(0, MAX_DISMISSED);
      await writeUnlocked(bindingId, {
        ...current,
        entries: [updatedEntry, ...current.entries.filter((e) => e.goalId !== goalId)].slice(
          0,
          MAX_ENTRIES,
        ),
        dismissedFingerprints,
      });
      return { found: true, entry: updatedEntry };
    });
  }

  function removeGoal(bindingId: string, goalId: string): Promise<void> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const entries = current.entries.filter((e) => e.goalId !== goalId);
      const dismissedFingerprints = current.dismissedFingerprints.filter(
        (row) => row.goalId !== goalId,
      );
      if (
        entries.length === current.entries.length &&
        dismissedFingerprints.length === current.dismissedFingerprints.length
      ) {
        return;
      }
      await writeUnlocked(bindingId, { ...current, entries, dismissedFingerprints });
      emitGoalBookkeepingStoreChanged(stateDir);
    });
  }

  function scrubForgotten(
    bindingId: string,
    exclusionsStore: MemoryExclusionsStore,
    scopeThreadId?: ThreadId,
    forgottenTerms?: string | readonly string[],
  ): Promise<number> {
    return withBindingGoalBookkeepingLock(stateDir, bindingId, async () => {
      let current: StoredGoalBookkeeping;
      try {
        current = await readUnlocked(bindingId);
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      if (current.entries.length === 0) return 0;
      const lookup = buildExclusionLookup(exclusionsStore, scopeThreadId);
      const extraTerms =
        typeof forgottenTerms === "string"
          ? forgottenTerms.trim()
            ? [forgottenTerms]
            : undefined
          : forgottenTerms && forgottenTerms.length > 0
            ? forgottenTerms
            : undefined;
      let scrubbedCount = 0;
      const nextEntries: StoredGoalBookkeepingEntry[] = [];
      const removedGoalIds = new Set<string>();

      for (const entry of current.entries) {
        if (lookup.sourceHandleHashes.has(fingerprintSourceHandle(`goal:${entry.goalId}`))) {
          scrubbedCount += 1;
          removedGoalIds.add(entry.goalId);
          continue;
        }
        const summaryExcluded = isTextExcluded(entry.briefingSummary, lookup, extraTerms);
        const keptUpdates = entry.updates.filter(
          (u) =>
            !isTextExcluded(u.summary, lookup, extraTerms) &&
            !isTextExcluded(u.evidence, lookup, extraTerms),
        );
        const keptSuggestions = entry.suggestions.filter(
          (s) => !isSuggestionExcluded(s, lookup, extraTerms),
        );
        const modified =
          summaryExcluded ||
          keptUpdates.length !== entry.updates.length ||
          keptSuggestions.length !== entry.suggestions.length;
        if (modified) {
          scrubbedCount += 1;
        }
        const nextSummary = summaryExcluded ? "" : entry.briefingSummary;
        if (!nextSummary && keptUpdates.length === 0 && keptSuggestions.length === 0) {
          continue;
        }
        nextEntries.push({
          ...entry,
          briefingSummary: nextSummary,
          updates: keptUpdates,
          suggestions: keptSuggestions,
        });
      }

      if (scrubbedCount === 0) return 0;
      const nextDismissed =
        removedGoalIds.size > 0
          ? current.dismissedFingerprints.filter((row) => !removedGoalIds.has(row.goalId))
          : current.dismissedFingerprints;
      await writeUnlocked(bindingId, {
        ...current,
        entries: nextEntries,
        dismissedFingerprints: nextDismissed,
      });
      emitGoalBookkeepingStoreChanged(stateDir);
      return scrubbedCount;
    });
  }

  return {
    read,
    upsertEntry,
    recordScheduledPass,
    markSuggestionAccepted,
    markSuggestionDismissed,
    removeGoal,
    scrubForgotten,
  };
}
