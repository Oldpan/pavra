// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW sibling sidecar storing Interactive Live Space app versions, pending ```pavra-app proposals, and linkedGoalIds so v2.18.1 pages/<id>.json stays 100% rollback-safe.
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SPACE_APP_HISTORY,
  PAVRA_SPACE_APP_LINKED_GOALS_MAX,
  PavraSpaceAppProposal,
  PavraSpaceAppVersion,
} from "@t3tools/contracts/pavraSpace";
import {
  extractPavraAppBlock,
  sanitizeInteractiveSpaceHtml,
  validateInteractiveSpaceHtml,
} from "@t3tools/shared/pavra/interactiveSpace";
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
  htmlMatchesExclusion,
  htmlMatchesSecretOrExclusion,
  redactMemorySecrets,
  textMatchesExclusionLookupChunked,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, type MemoryExclusionsStore } from "./memoryVersioning.ts";
import { emitSpaceAppsStoreChanged, withBindingSpaceAppsLock } from "./memoryWriteCoordinator.ts";
import type { SpaceReply } from "./spacePage.ts";
import { taskKey } from "./taskLedger.ts";

const uuid = Schema.String.check(Schema.isUUID());
const key64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MAX_SPACES = 64;
// Each space may keep up to 10 versions x 128 KiB + 1 proposal (bounded across spaces).
const MAX_FILE_BYTES = 16 * 1024 * 1024;

export const StoredSpaceAppRecordSchema = Schema.Struct({
  spaceId: uuid,
  generation: NonNegativeInt,
  sequence: NonNegativeInt,
  lastResponse: Schema.NullOr(key64),
  proposal: Schema.NullOr(PavraSpaceAppProposal),
  versions: Schema.Array(PavraSpaceAppVersion).check(Schema.isMaxLength(PAVRA_SPACE_APP_HISTORY)),
  linkedGoalIds: Schema.Array(uuid).check(Schema.isMaxLength(PAVRA_SPACE_APP_LINKED_GOALS_MAX)),
});
export type StoredSpaceAppRecord = typeof StoredSpaceAppRecordSchema.Type;

const StoredSpaceAppsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  sequence: NonNegativeInt,
  spaces: Schema.Array(StoredSpaceAppRecordSchema).check(Schema.isMaxLength(MAX_SPACES)),
});
export type StoredSpaceApps = typeof StoredSpaceAppsSchema.Type;

const codec = Schema.fromJsonString(StoredSpaceAppsSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = (message = "Invalid interactive space app data.") =>
  new AssistantFileError({ message });

export function spaceAppsPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "space-apps");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

function emptySpaceAppRecord(spaceId: string, generation: number): StoredSpaceAppRecord {
  return {
    spaceId,
    generation,
    sequence: 0,
    lastResponse: null,
    proposal: null,
    versions: [],
    linkedGoalIds: [],
  };
}

function defaultSpaceApps(bindingId: string): StoredSpaceApps {
  return { version: 1, bindingId, sequence: 0, spaces: [] };
}

function isValidStoredSpaceApps(bindingId: string, data: StoredSpaceApps): boolean {
  if (data.bindingId !== bindingId) return false;
  const seen = new Set<string>();
  for (const space of data.spaces) {
    if (seen.has(space.spaceId)) return false;
    seen.add(space.spaceId);
    if (space.proposal !== null && !validateInteractiveSpaceHtml(space.proposal.html).ok) {
      return false;
    }
    for (let i = 0; i < space.versions.length; i += 1) {
      const row = space.versions[i]!;
      if (!validateInteractiveSpaceHtml(row.html).ok) return false;
      if (i > 0 && row.version >= space.versions[i - 1]!.version) return false;
    }
    if (new Set(space.linkedGoalIds).size !== space.linkedGoalIds.length) return false;
  }
  return true;
}

export function appProposal(reply: SpaceReply): PavraSpaceAppProposal | null {
  if (!reply.messageId.trim() || reply.messageId.length > 300) return null;
  const extracted = extractPavraAppBlock(reply.text);
  if (!extracted) return null;
  return {
    messageId: reply.messageId,
    html: extracted.html,
    ...(extracted.summary ? { summary: extracted.summary } : {}),
    updatedAt: reply.updatedAt as IsoDateTime,
  };
}

function resolveSpaceRecord(
  state: StoredSpaceApps,
  spaceId: string,
  generation: number,
): StoredSpaceAppRecord {
  const existing = state.spaces.find((row) => row.spaceId === spaceId);
  if (!existing || existing.generation !== generation) {
    return emptySpaceAppRecord(spaceId, generation);
  }
  return existing;
}

function replaceSpaceRecord(
  state: StoredSpaceApps,
  nextRecord: StoredSpaceAppRecord,
): StoredSpaceApps {
  const rest = state.spaces.filter((row) => row.spaceId !== nextRecord.spaceId);
  return {
    ...state,
    sequence: state.sequence + 1,
    spaces: [nextRecord, ...rest].slice(0, MAX_SPACES),
  };
}

export function spaceAppsStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = spaceAppsPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function readUnlocked(bindingId: string): Promise<StoredSpaceApps> {
    const paths = spaceAppsPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, {
        maxBytes: MAX_FILE_BYTES,
        privateMode: true,
      });
      const parsed = decode(raw);
      if (!isValidStoredSpaceApps(bindingId, parsed)) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultSpaceApps(bindingId);
      throw invalid();
    }
  }

  async function writeUnlocked(bindingId: string, data: StoredSpaceApps): Promise<void> {
    if (!isValidStoredSpaceApps(bindingId, data)) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_FILE_BYTES) {
      throw invalid("Interactive space app store exceeds maximum file size.");
    }
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
    emitSpaceAppsStoreChanged(stateDir);
  }

  function read(bindingId: string): Promise<StoredSpaceApps> {
    return withBindingSpaceAppsLock(stateDir, bindingId, () => readUnlocked(bindingId));
  }

  function getSpace(
    bindingId: string,
    spaceId: string,
    generation: number,
  ): Promise<StoredSpaceAppRecord> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      return resolveSpaceRecord(state, spaceId, generation);
    });
  }

  function proposeApp(
    bindingId: string,
    spaceId: string,
    generation: number,
    reply: SpaceReply,
    options?: { readonly exclusions?: ExclusionLookup | undefined },
  ): Promise<{
    readonly changed: boolean;
    readonly rejected?: "invalid" | "secret" | "excluded";
    readonly record: StoredSpaceAppRecord;
  }> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      const lastResponse = taskKey(reply.threadId, reply.messageId);
      if (record.lastResponse === lastResponse) {
        return { changed: false, record };
      }
      const nextProposal = appProposal(reply);
      if (!nextProposal) {
        return { changed: false, record };
      }
      const sanitizedHtml = sanitizeInteractiveSpaceHtml(nextProposal.html);
      const rechecked = validateInteractiveSpaceHtml(sanitizedHtml);
      const rawCheck = htmlMatchesSecretOrExclusion(nextProposal.html, options?.exclusions);
      const cleanCheck = rechecked.ok
        ? htmlMatchesSecretOrExclusion(rechecked.html, options?.exclusions)
        : ({ matched: true, reason: "invalid" } as const);
      const summaryHasSecret = nextProposal.summary
        ? redactMemorySecrets(nextProposal.summary).redactedCount > 0
        : false;
      const summaryExcluded = nextProposal.summary
        ? textMatchesExclusionLookupChunked(nextProposal.summary, options?.exclusions)
        : false;
      if (
        !rechecked.ok ||
        rawCheck.matched ||
        cleanCheck.matched ||
        summaryHasSecret ||
        summaryExcluded
      ) {
        const rejectedReason =
          rawCheck.matched && rawCheck.reason === "secret"
            ? "secret"
            : cleanCheck.matched && cleanCheck.reason === "secret"
              ? "secret"
              : summaryHasSecret
                ? "secret"
                : !rechecked.ok
                  ? "invalid"
                  : "excluded";
        // Persist lastResponse so a blocked Space Editor reply never loops or resurfaces.
        const nextRecord: StoredSpaceAppRecord = {
          ...record,
          lastResponse,
          proposal: null,
          sequence: record.sequence + (record.proposal !== null ? 1 : 0),
        };
        await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
        return { changed: record.proposal !== null, rejected: rejectedReason, record: nextRecord };
      }
      const safeProposal: PavraSpaceAppProposal = {
        ...nextProposal,
        html: rechecked.html,
      };
      // Consume matching replies too so dismissing/publishing or a later edit never resurrects it.
      if (record.versions[0]?.html === safeProposal.html) {
        const nextRecord: StoredSpaceAppRecord = {
          ...record,
          lastResponse,
          proposal: null,
          sequence: record.sequence + (record.proposal ? 1 : 0),
        };
        await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
        return { changed: true, record: nextRecord };
      }
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        lastResponse,
        proposal: safeProposal,
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return { changed: true, record: nextRecord };
    });
  }

  function publishApp(
    bindingId: string,
    spaceId: string,
    generation: number,
    input: {
      readonly html: string;
      readonly summary?: string;
      readonly updatedAt: IsoDateTime;
    },
  ): Promise<StoredSpaceAppRecord> {
    const checked = validateInteractiveSpaceHtml(input.html);
    if (!checked.ok) return Promise.reject(invalid(checked.reason));
    const trimmedSummary = input.summary?.trim().slice(0, 280);
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      const current = record.versions[0];
      if (current?.html === checked.html) {
        if (record.proposal === null) return record;
        const cleared: StoredSpaceAppRecord = {
          ...record,
          sequence: record.sequence + 1,
          proposal: null,
        };
        await writeUnlocked(bindingId, replaceSpaceRecord(state, cleared));
        return cleared;
      }
      const nextVersion: PavraSpaceAppVersion = {
        version: (current?.version ?? 0) + 1,
        html: checked.html,
        ...(trimmedSummary ? { summary: trimmedSummary } : {}),
        updatedAt: input.updatedAt,
        restoredFrom: null,
      };
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        proposal: null,
        versions: [nextVersion, ...record.versions].slice(0, PAVRA_SPACE_APP_HISTORY),
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return nextRecord;
    });
  }

  function restoreApp(
    bindingId: string,
    spaceId: string,
    generation: number,
    input: {
      readonly version: number;
      readonly updatedAt: IsoDateTime;
    },
  ): Promise<StoredSpaceAppRecord | null> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      const target = record.versions.find((row) => row.version === input.version);
      if (!target) return null;
      const current = record.versions[0];
      if (current?.html === target.html) return record;
      const nextVersion: PavraSpaceAppVersion = {
        version: (current?.version ?? 0) + 1,
        html: target.html,
        ...(target.summary ? { summary: target.summary } : {}),
        updatedAt: input.updatedAt,
        restoredFrom: target.version,
      };
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        proposal: record.proposal?.html === target.html ? null : record.proposal,
        versions: [nextVersion, ...record.versions].slice(0, PAVRA_SPACE_APP_HISTORY),
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return nextRecord;
    });
  }

  function dismissAppProposal(
    bindingId: string,
    spaceId: string,
    generation: number,
  ): Promise<StoredSpaceAppRecord> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      if (record.proposal === null) return record;
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        proposal: null,
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return nextRecord;
    });
  }

  function clearApp(
    bindingId: string,
    spaceId: string,
    generation: number,
  ): Promise<StoredSpaceAppRecord> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      if (record.versions.length === 0 && record.proposal === null) return record;
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        proposal: null,
        versions: [],
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return nextRecord;
    });
  }

  function setLinkedGoals(
    bindingId: string,
    spaceId: string,
    generation: number,
    goalIds: readonly string[],
  ): Promise<StoredSpaceAppRecord> {
    const deduped = Array.from(new Set(goalIds)).slice(0, PAVRA_SPACE_APP_LINKED_GOALS_MAX);
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const record = resolveSpaceRecord(state, spaceId, generation);
      if (
        record.linkedGoalIds.length === deduped.length &&
        record.linkedGoalIds.every((id, idx) => id === deduped[idx])
      ) {
        return record;
      }
      const nextRecord: StoredSpaceAppRecord = {
        ...record,
        sequence: record.sequence + 1,
        linkedGoalIds: deduped,
      };
      await writeUnlocked(bindingId, replaceSpaceRecord(state, nextRecord));
      return nextRecord;
    });
  }

  function removeSpace(bindingId: string, spaceId: string): Promise<boolean> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const kept = state.spaces.filter((row) => row.spaceId !== spaceId);
      if (kept.length === state.spaces.length) return false;
      await writeUnlocked(bindingId, {
        ...state,
        sequence: state.sequence + 1,
        spaces: kept,
      });
      return true;
    });
  }

  function scrubForgotten(
    bindingId: string,
    exclusionsStore: MemoryExclusionsStore,
    scopeThreadId?: ThreadId,
    forgottenTerms?: string | readonly string[],
  ): Promise<number> {
    return withBindingSpaceAppsLock(stateDir, bindingId, async () => {
      let state: StoredSpaceApps;
      try {
        state = await readUnlocked(bindingId);
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      if (state.spaces.length === 0) return 0;
      const extraTerms =
        typeof forgottenTerms === "string"
          ? forgottenTerms.trim()
            ? [forgottenTerms]
            : undefined
          : forgottenTerms && forgottenTerms.length > 0
            ? forgottenTerms
            : undefined;
      const matchOpts = extraTerms ? { extraTerms } : undefined;
      const lookup: ExclusionLookup = buildExclusionLookup(exclusionsStore, scopeThreadId);
      let scrubbedCount = 0;
      const nextSpaces = state.spaces.map((record) => {
        let changed = false;
        let nextProposal = record.proposal;
        if (
          nextProposal !== null &&
          (htmlMatchesExclusion(nextProposal.html, lookup, matchOpts) ||
            textMatchesExclusionLookupChunked(nextProposal.summary, lookup, matchOpts))
        ) {
          nextProposal = null;
          changed = true;
          scrubbedCount += 1;
        }
        const nextVersions = record.versions.filter((ver) => {
          const hit =
            htmlMatchesExclusion(ver.html, lookup, matchOpts) ||
            textMatchesExclusionLookupChunked(ver.summary, lookup, matchOpts);
          if (hit) {
            changed = true;
            scrubbedCount += 1;
          }
          return !hit;
        });
        const nextLinkedGoalIds = record.linkedGoalIds.filter((goalId) => {
          const hit = lookup.sourceHandleHashes.has(fingerprintSourceHandle(`goal:${goalId}`));
          if (hit) {
            changed = true;
            scrubbedCount += 1;
          }
          return !hit;
        });
        if (!changed) return record;
        return {
          ...record,
          sequence: record.sequence + 1,
          proposal: nextProposal,
          versions: nextVersions,
          linkedGoalIds: nextLinkedGoalIds,
        };
      });
      if (scrubbedCount === 0) return 0;
      await writeUnlocked(bindingId, {
        ...state,
        sequence: state.sequence + 1,
        spaces: nextSpaces,
      });
      return scrubbedCount;
    });
  }

  return {
    read,
    getSpace,
    proposeApp,
    publishApp,
    restoreApp,
    dismissAppProposal,
    clearApp,
    setLinkedGoals,
    removeSpace,
    scrubForgotten,
  };
}
