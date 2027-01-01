// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW sibling sidecar storing scored Ideas metadata (domain, lane, scores, actionPlan) and real server-side execution state (buildStatus, resultRef, error) so v2.18.1 journals stay rollback-safe.
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PavraIdeaActionPlan,
  PavraIdeaBuildStatus,
  PavraIdeaDomain,
  PavraIdeaLane,
  PavraIdeaResultRef,
  PavraIdeaScores,
  type PavraIdeaExecutionTarget,
} from "@t3tools/contracts/pavraJournal";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  filterExcludedMemoryLines,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  normalizeMemoryMatchText,
  redactMemorySecrets,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, type MemoryExclusionsStore } from "./memoryVersioning.ts";
import { withBindingIdeaExecutionsLock } from "./memoryWriteCoordinator.ts";

const uuid = Schema.String.check(Schema.isUUID());
const key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 128;

export const StoredIdeaExecutionEntrySchema = Schema.Struct({
  itemId: key,
  threadId: ThreadId,
  domain: Schema.optionalKey(PavraIdeaDomain),
  lane: Schema.optionalKey(PavraIdeaLane),
  scores: Schema.optionalKey(PavraIdeaScores),
  actionPlan: Schema.optionalKey(PavraIdeaActionPlan),
  buildStatus: Schema.optionalKey(PavraIdeaBuildStatus),
  resultRef: Schema.optionalKey(PavraIdeaResultRef),
  error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  updatedAt: IsoDateTime,
});
export type StoredIdeaExecutionEntry = typeof StoredIdeaExecutionEntrySchema.Type;

const StoredIdeaExecutionsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  sequence: NonNegativeInt,
  entries: Schema.Array(StoredIdeaExecutionEntrySchema).check(Schema.isMaxLength(MAX_ENTRIES)),
});
export type StoredIdeaExecutions = typeof StoredIdeaExecutionsSchema.Type;

const codec = Schema.fromJsonString(StoredIdeaExecutionsSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = () => new AssistantFileError({ message: "Invalid idea executions data." });

export function ideaExecutionsPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "idea-executions");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

function defaultIdeaExecutions(bindingId: string): StoredIdeaExecutions {
  return { version: 1, bindingId, sequence: 0, entries: [] };
}

export type BeginIdeaExecutionOutcome =
  | { readonly status: "started"; readonly entry: StoredIdeaExecutionEntry }
  | { readonly status: "already_in_progress"; readonly entry: StoredIdeaExecutionEntry }
  | { readonly status: "already_ready"; readonly entry: StoredIdeaExecutionEntry };

function isEntryTextExcluded(
  text: string | undefined,
  lookup: ExclusionLookup,
  normalizedQuery?: string,
): boolean {
  if (!text) return false;
  const redacted = redactMemorySecrets(text).text;
  if (
    matchesExcludedContentHash(text, lookup.contentHashes, lookup.legacyContentHashes) ||
    matchesExcludedContentHash(redacted, lookup.contentHashes, lookup.legacyContentHashes)
  ) {
    return true;
  }
  if (filterExcludedMemoryLines(redacted, lookup).removedCount > 0) {
    return true;
  }
  if (normalizedQuery && normalizedQuery.length >= 2) {
    const norm = normalizeMemoryMatchText(redacted);
    if (norm.includes(normalizedQuery)) return true;
  }
  if (lookup.contentHashes.size > 0) {
    const tokens = redacted.split(/\s+/u).filter(Boolean);
    const maxTokens = Math.min(tokens.length, 48);
    for (let i = 0; i < maxTokens; i += 1) {
      for (let len = 1; len <= 8 && i + len <= maxTokens; len += 1) {
        const rawSpan = tokens.slice(i, i + len).join(" ");
        const trimmedSpan = rawSpan.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (
          matchesExcludedContentHash(rawSpan, lookup.contentHashes, lookup.legacyContentHashes) ||
          (trimmedSpan &&
            trimmedSpan !== rawSpan &&
            matchesExcludedContentHash(
              trimmedSpan,
              lookup.contentHashes,
              lookup.legacyContentHashes,
            ))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function ideaExecutionsStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = ideaExecutionsPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function readUnlocked(bindingId: string): Promise<StoredIdeaExecutions> {
    const paths = ideaExecutionsPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultIdeaExecutions(bindingId);
      throw invalid();
    }
  }

  async function writeUnlocked(bindingId: string, data: StoredIdeaExecutions): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  function read(bindingId: string): Promise<StoredIdeaExecutions> {
    return withBindingIdeaExecutionsLock(stateDir, bindingId, () => readUnlocked(bindingId));
  }

  function upsertMetadata(
    bindingId: string,
    incoming: readonly StoredIdeaExecutionEntry[],
  ): Promise<StoredIdeaExecutions> {
    if (incoming.length === 0) return read(bindingId);
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const byId = new Map(current.entries.map((entry) => [entry.itemId, entry] as const));
      const updatedEntries: StoredIdeaExecutionEntry[] = [];
      const incomingIds = new Set<string>();
      for (const next of incoming) {
        if (incomingIds.has(next.itemId)) continue;
        incomingIds.add(next.itemId);
        const existing = byId.get(next.itemId);
        if (existing) {
          // Preserve active/completed execution status and resultRef when refreshing metadata.
          updatedEntries.push({
            ...existing,
            ...(next.domain !== undefined ? { domain: next.domain } : {}),
            ...(next.lane !== undefined ? { lane: next.lane } : {}),
            ...(next.scores !== undefined ? { scores: next.scores } : {}),
            ...(next.actionPlan !== undefined ? { actionPlan: next.actionPlan } : {}),
            ...(existing.buildStatus === undefined && next.buildStatus !== undefined
              ? { buildStatus: next.buildStatus }
              : {}),
            updatedAt: next.updatedAt,
          });
        } else {
          updatedEntries.push(next);
        }
      }
      const merged = [
        ...updatedEntries,
        ...current.entries.filter((entry) => !incomingIds.has(entry.itemId)),
      ].slice(0, MAX_ENTRIES);
      const nextState: StoredIdeaExecutions = {
        ...current,
        sequence: current.sequence + 1,
        entries: merged,
      };
      await writeUnlocked(bindingId, nextState);
      return nextState;
    });
  }

  function tryBeginExecution(
    bindingId: string,
    input: {
      readonly itemId: string;
      readonly threadId: ThreadId;
      readonly target: PavraIdeaExecutionTarget;
      readonly planTitle: string;
      readonly planDetail?: string;
      readonly planPrompt?: string;
      readonly nowIso: IsoDateTime;
    },
  ): Promise<BeginIdeaExecutionOutcome> {
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.entries.find((entry) => entry.itemId === input.itemId);
      if (existing?.buildStatus === "ready" && existing.resultRef !== undefined) {
        return { status: "already_ready", entry: existing };
      }
      if (existing?.buildStatus === "in_progress") {
        return { status: "already_in_progress", entry: existing };
      }
      const actionPlan = {
        target: input.target,
        title: input.planTitle.slice(0, 120),
        ...(input.planDetail ? { detail: input.planDetail.slice(0, 500) } : {}),
        ...(input.planPrompt ? { prompt: input.planPrompt.slice(0, 2000) } : {}),
        ...(existing?.actionPlan?.spaceId ? { spaceId: existing.actionPlan.spaceId } : {}),
      };
      const nextEntry: StoredIdeaExecutionEntry = {
        itemId: input.itemId,
        threadId: input.threadId,
        ...(existing?.domain !== undefined ? { domain: existing.domain } : {}),
        ...(existing?.lane !== undefined ? { lane: existing.lane } : {}),
        ...(existing?.scores !== undefined ? { scores: existing.scores } : {}),
        actionPlan,
        buildStatus: "in_progress",
        updatedAt: input.nowIso,
      };
      const nextState: StoredIdeaExecutions = {
        ...current,
        sequence: current.sequence + 1,
        entries: [
          nextEntry,
          ...current.entries.filter((entry) => entry.itemId !== input.itemId),
        ].slice(0, MAX_ENTRIES),
      };
      await writeUnlocked(bindingId, nextState);
      return { status: "started", entry: nextEntry };
    });
  }

  function completeExecution(
    bindingId: string,
    itemId: string,
    resultRef: PavraIdeaResultRef,
    nowIso: IsoDateTime,
  ): Promise<StoredIdeaExecutions> {
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.entries.find((entry) => entry.itemId === itemId);
      if (!existing) return current;
      const { error: _dropError, ...rest } = existing;
      const updated: StoredIdeaExecutionEntry = {
        ...rest,
        buildStatus: "ready",
        resultRef,
        updatedAt: nowIso,
      };
      const nextState: StoredIdeaExecutions = {
        ...current,
        sequence: current.sequence + 1,
        entries: [updated, ...current.entries.filter((entry) => entry.itemId !== itemId)].slice(
          0,
          MAX_ENTRIES,
        ),
      };
      await writeUnlocked(bindingId, nextState);
      return nextState;
    });
  }

  function failExecution(
    bindingId: string,
    itemId: string,
    rawError: string,
    nowIso: IsoDateTime,
  ): Promise<StoredIdeaExecutions> {
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.entries.find((entry) => entry.itemId === itemId);
      if (!existing) return current;
      const safeError =
        redactMemorySecrets(rawError).text.trim().slice(0, 280) || "Execution failed.";
      const updated: StoredIdeaExecutionEntry = {
        ...existing,
        buildStatus: "failed",
        error: safeError,
        updatedAt: nowIso,
      };
      const nextState: StoredIdeaExecutions = {
        ...current,
        sequence: current.sequence + 1,
        entries: [updated, ...current.entries.filter((entry) => entry.itemId !== itemId)].slice(
          0,
          MAX_ENTRIES,
        ),
      };
      await writeUnlocked(bindingId, nextState);
      return nextState;
    });
  }

  function removeItems(
    bindingId: string,
    itemIds: ReadonlySet<string>,
    threadId?: ThreadId,
  ): Promise<number> {
    if (itemIds.size === 0) return Promise.resolve(0);
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const kept = current.entries.filter((entry) => {
        if (threadId !== undefined && entry.threadId !== threadId) return true;
        return !itemIds.has(entry.itemId);
      });
      const removed = current.entries.length - kept.length;
      if (removed === 0) return 0;
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        entries: kept,
      });
      return removed;
    });
  }

  function scrubForgotten(
    bindingId: string,
    exclusionsStore: MemoryExclusionsStore,
    scopeThreadId?: ThreadId,
    forgottenQuery?: string,
  ): Promise<number> {
    return withBindingIdeaExecutionsLock(stateDir, bindingId, async () => {
      let current: StoredIdeaExecutions;
      try {
        current = await readUnlocked(bindingId);
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      if (current.entries.length === 0) return 0;
      const normalizedQuery = forgottenQuery ? normalizeMemoryMatchText(forgottenQuery) : undefined;
      const lookupByThread = new Map<string, ExclusionLookup>();
      const getLookup = (tid: ThreadId) => {
        let cached = lookupByThread.get(tid);
        if (!cached) {
          cached = buildExclusionLookup(exclusionsStore, tid);
          lookupByThread.set(tid, cached);
        }
        return cached;
      };
      const kept = current.entries.filter((entry) => {
        if (scopeThreadId !== undefined && entry.threadId !== scopeThreadId) return true;
        const lookup = getLookup(entry.threadId);
        const handles = [
          `idea:${entry.threadId}:${entry.itemId}`,
          ...(entry.resultRef?.kind === "goal" ? [`goal:${entry.resultRef.goalId}`] : []),
        ];
        if (handles.some((h) => lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
          return false;
        }
        if (
          isEntryTextExcluded(entry.actionPlan?.title, lookup, normalizedQuery) ||
          isEntryTextExcluded(entry.actionPlan?.detail, lookup, normalizedQuery) ||
          isEntryTextExcluded(entry.actionPlan?.prompt, lookup, normalizedQuery) ||
          isEntryTextExcluded(entry.error, lookup, normalizedQuery)
        ) {
          return false;
        }
        return true;
      });
      const removed = current.entries.length - kept.length;
      if (removed === 0) return 0;
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        entries: kept,
      });
      return removed;
    });
  }

  return {
    read,
    upsertMetadata,
    tryBeginExecution,
    completeExecution,
    failExecution,
    removeItems,
    scrubForgotten,
  };
}
