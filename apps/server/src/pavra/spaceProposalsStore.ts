// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW sibling sidecar storing Space Proposals created by pavra_space propose with deterministic requestId idempotency, attempt-token fencing, stale-building recovery, and Forget/origin scrubbing.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SPACE_APP_LINKED_GOALS_MAX,
  PAVRA_SPACE_PROPOSALS_MAX,
  PavraSpaceProposal,
  type PavraSpaceKind,
} from "@t3tools/contracts/pavraSpace";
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
  redactMemorySecrets,
  textMatchesExclusionLookupChunked,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, type MemoryExclusionsStore } from "./memoryVersioning.ts";
import {
  emitSpaceProposalsStoreChanged,
  withBindingSpaceProposalsLock,
} from "./memoryWriteCoordinator.ts";
import { taskKey } from "./taskLedger.ts";

const uuid = Schema.String.check(Schema.isUUID());
const MAX_BYTES = 256 * 1024;
export const STALE_SPACE_PROPOSAL_BUILDING_MS = 3 * 60 * 1000;

const StoredSpaceProposalRecordSchema = Schema.Struct({
  ...PavraSpaceProposal.fields,
  buildAttemptId: Schema.optionalKey(uuid),
});
type StoredSpaceProposalRecord = typeof StoredSpaceProposalRecordSchema.Type;

const StoredSpaceProposalsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  sequence: NonNegativeInt,
  proposals: Schema.Array(StoredSpaceProposalRecordSchema).check(
    Schema.isMaxLength(PAVRA_SPACE_PROPOSALS_MAX),
  ),
});
type StoredSpaceProposalsFile = typeof StoredSpaceProposalsSchema.Type;

export interface StoredSpaceProposals {
  readonly version: 1;
  readonly bindingId: string;
  readonly sequence: number;
  readonly proposals: readonly PavraSpaceProposal[];
}

function toPublicProposal(record: StoredSpaceProposalRecord): PavraSpaceProposal {
  const { buildAttemptId: _dropAttempt, ...proposal } = record;
  return proposal;
}

const codec = Schema.fromJsonString(StoredSpaceProposalsSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = (message = "Invalid space proposals data.") => new AssistantFileError({ message });

export function spaceProposalsPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "space-proposals");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

function defaultSpaceProposals(bindingId: string): StoredSpaceProposalsFile {
  return { version: 1, bindingId, sequence: 0, proposals: [] };
}

function sameOptionalStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((val, idx) => val === right[idx]);
}

function capProposals(
  proposals: readonly StoredSpaceProposalRecord[],
): StoredSpaceProposalRecord[] {
  if (proposals.length <= PAVRA_SPACE_PROPOSALS_MAX) return [...proposals];
  // Prefer retaining proposed/building entries over older dismissed/ready/failed entries.
  const active = proposals.filter((p) => p.status === "proposed" || p.status === "building");
  const settled = proposals.filter((p) => p.status !== "proposed" && p.status !== "building");
  return [...active, ...settled].slice(0, PAVRA_SPACE_PROPOSALS_MAX);
}

export type BeginSpaceProposalBuildOutcome =
  | {
      readonly status: "started";
      readonly proposal: PavraSpaceProposal;
      readonly buildAttemptId: string;
    }
  | { readonly status: "already_building"; readonly proposal: PavraSpaceProposal }
  | { readonly status: "already_ready"; readonly proposal: PavraSpaceProposal }
  | { readonly status: "dismissed"; readonly proposal: PavraSpaceProposal }
  | { readonly status: "not_found" };

export type DismissSpaceProposalOutcome =
  | { readonly status: "dismissed"; readonly proposal: PavraSpaceProposal }
  | { readonly status: "not_found" }
  | { readonly status: "building"; readonly proposal: PavraSpaceProposal }
  | { readonly status: "ready"; readonly proposal: PavraSpaceProposal };

export function spaceProposalsStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = spaceProposalsPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function readUnlocked(bindingId: string): Promise<StoredSpaceProposalsFile> {
    const paths = spaceProposalsPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      if (new Set(parsed.proposals.map((p) => p.proposalId)).size !== parsed.proposals.length) {
        throw invalid();
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultSpaceProposals(bindingId);
      throw invalid();
    }
  }

  async function writeUnlocked(bindingId: string, data: StoredSpaceProposalsFile): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
    emitSpaceProposalsStoreChanged(stateDir);
  }

  function read(bindingId: string): Promise<StoredSpaceProposals> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const stored = await readUnlocked(bindingId);
      return {
        ...stored,
        proposals: stored.proposals.map(toPublicProposal),
      };
    });
  }

  function getActiveBuildProposal(
    bindingId: string,
    proposalId: string,
    buildAttemptId: string,
  ): Promise<PavraSpaceProposal | null> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const stored = await readUnlocked(bindingId);
      const existing = stored.proposals.find((p) => p.proposalId === proposalId);
      if (
        !existing ||
        existing.status !== "building" ||
        existing.buildAttemptId !== buildAttemptId
      ) {
        return null;
      }
      return toPublicProposal(existing);
    });
  }

  function propose(
    bindingId: string,
    input: {
      readonly requestId: string;
      readonly originThreadId: ThreadId;
      readonly title: string;
      readonly description: string;
      readonly kind: PavraSpaceKind;
      readonly planPrompt: string;
      readonly linkedGoalIds?: readonly string[];
      readonly nowIso: IsoDateTime;
    },
  ): Promise<{ readonly created: boolean; readonly proposal: PavraSpaceProposal }> {
    const requestId = input.requestId.trim().slice(0, 256);
    const title = redactMemorySecrets(input.title).text.trim().slice(0, 120);
    const description = redactMemorySecrets(input.description).text.trim().slice(0, 500);
    const planPrompt = redactMemorySecrets(input.planPrompt).text.trim().slice(0, 4000);
    const linkedGoalIds = input.linkedGoalIds
      ? Array.from(new Set(input.linkedGoalIds)).slice(0, PAVRA_SPACE_APP_LINKED_GOALS_MAX)
      : undefined;
    if (!requestId || !title) {
      return Promise.reject(invalid("Space proposal requires a valid requestId and title."));
    }
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existingByReq = current.proposals.find(
        (p) => p.originThreadId === input.originThreadId && p.requestId === requestId,
      );
      if (existingByReq) {
        const same =
          existingByReq.originThreadId === input.originThreadId &&
          existingByReq.title === title &&
          existingByReq.description === description &&
          existingByReq.kind === input.kind &&
          existingByReq.planPrompt === planPrompt &&
          sameOptionalStringList(existingByReq.linkedGoalIds, linkedGoalIds);
        if (!same) {
          throw invalid(
            "That requestId was already used for a different Space proposal. Choose a new requestId.",
          );
        }
        return { created: false, proposal: toPublicProposal(existingByReq) };
      }
      const proposalId = taskKey("space-proposal", bindingId, input.originThreadId, requestId);
      const proposal: StoredSpaceProposalRecord = {
        proposalId,
        requestId,
        originThreadId: input.originThreadId,
        title,
        description,
        kind: input.kind,
        planPrompt,
        ...(linkedGoalIds && linkedGoalIds.length > 0 ? { linkedGoalIds } : {}),
        status: "proposed",
        createdAt: input.nowIso,
        updatedAt: input.nowIso,
      };
      const nextState: StoredSpaceProposalsFile = {
        ...current,
        sequence: current.sequence + 1,
        proposals: capProposals([
          proposal,
          ...current.proposals.filter((p) => p.proposalId !== proposalId),
        ]),
      };
      await writeUnlocked(bindingId, nextState);
      return { created: true, proposal: toPublicProposal(proposal) };
    });
  }

  function tryBeginBuild(
    bindingId: string,
    proposalId: string,
    input: {
      readonly nowIso: IsoDateTime;
      readonly nowMs?: number;
      readonly staleBuildingMs?: number;
    },
  ): Promise<BeginSpaceProposalBuildOutcome> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.proposals.find((p) => p.proposalId === proposalId);
      if (!existing) return { status: "not_found" };
      if (existing.status === "ready" && existing.spaceId) {
        return { status: "already_ready", proposal: toPublicProposal(existing) };
      }
      if (existing.status === "dismissed") {
        return { status: "dismissed", proposal: toPublicProposal(existing) };
      }
      if (existing.status === "building") {
        const currentMs =
          input.nowMs !== undefined && Number.isFinite(input.nowMs)
            ? input.nowMs
            : Date.parse(input.nowIso);
        const updatedMs = Date.parse(existing.updatedAt);
        const ttl = input.staleBuildingMs ?? STALE_SPACE_PROPOSAL_BUILDING_MS;
        const isStale =
          Number.isFinite(currentMs) && Number.isFinite(updatedMs) && currentMs - updatedMs >= ttl;
        if (!isStale) {
          return { status: "already_building", proposal: toPublicProposal(existing) };
        }
      }
      const { error: _dropError, buildAttemptId: _dropAttempt, ...rest } = existing;
      const buildAttemptId = NodeCrypto.randomUUID();
      const updated: StoredSpaceProposalRecord = {
        ...rest,
        status: "building",
        buildAttemptId,
        updatedAt: input.nowIso,
      };
      const nextState: StoredSpaceProposalsFile = {
        ...current,
        sequence: current.sequence + 1,
        proposals: [updated, ...current.proposals.filter((p) => p.proposalId !== proposalId)],
      };
      await writeUnlocked(bindingId, nextState);
      return { status: "started", proposal: toPublicProposal(updated), buildAttemptId };
    });
  }

  function completeBuild(
    bindingId: string,
    proposalId: string,
    input: {
      readonly buildAttemptId: string;
      readonly spaceId: string;
      readonly editorThreadId?: ThreadId;
      readonly nowIso: IsoDateTime;
    },
  ): Promise<PavraSpaceProposal | null> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.proposals.find((p) => p.proposalId === proposalId);
      if (
        !existing ||
        existing.status !== "building" ||
        existing.buildAttemptId !== input.buildAttemptId
      ) {
        return null;
      }
      const { error: _dropError, buildAttemptId: _dropAttempt, ...rest } = existing;
      const updated: StoredSpaceProposalRecord = {
        ...rest,
        status: "ready",
        spaceId: input.spaceId,
        ...(input.editorThreadId ? { editorThreadId: input.editorThreadId } : {}),
        updatedAt: input.nowIso,
      };
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: [updated, ...current.proposals.filter((p) => p.proposalId !== proposalId)],
      });
      return toPublicProposal(updated);
    });
  }

  function canRollbackBuildAttempt(
    bindingId: string,
    proposalId: string,
    buildAttemptId: string,
    targetSpaceId?: string,
    nowIso?: IsoDateTime,
  ): Promise<boolean> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      if (
        targetSpaceId &&
        current.proposals.some(
          (p) => p.proposalId !== proposalId && p.spaceId === targetSpaceId && p.status === "ready",
        )
      ) {
        return false;
      }
      const existing = current.proposals.find((p) => p.proposalId === proposalId);
      if (!existing) return true;
      if (existing.status === "dismissed") return true;
      if (existing.status === "building" && existing.buildAttemptId === buildAttemptId) {
        if (nowIso) {
          const nextMs = Date.parse(nowIso);
          const curMs = Date.parse(existing.updatedAt);
          if (Number.isFinite(nextMs) && (!Number.isFinite(curMs) || nextMs > curMs)) {
            const refreshed: StoredSpaceProposalRecord = {
              ...existing,
              updatedAt: nowIso,
            };
            await writeUnlocked(bindingId, {
              ...current,
              sequence: current.sequence + 1,
              proposals: [
                refreshed,
                ...current.proposals.filter((p) => p.proposalId !== proposalId),
              ],
            });
          }
        }
        return true;
      }
      return false;
    });
  }

  function failBuild(
    bindingId: string,
    proposalId: string,
    input: {
      readonly buildAttemptId: string;
      readonly error: string;
      readonly nowIso: IsoDateTime;
    },
  ): Promise<PavraSpaceProposal | null> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.proposals.find((p) => p.proposalId === proposalId);
      if (
        !existing ||
        existing.status !== "building" ||
        existing.buildAttemptId !== input.buildAttemptId
      ) {
        return null;
      }
      const safeError =
        redactMemorySecrets(input.error).text.trim().slice(0, 280) || "Could not build Space.";
      const { buildAttemptId: _dropAttempt, ...rest } = existing;
      const updated: StoredSpaceProposalRecord = {
        ...rest,
        status: "failed",
        error: safeError,
        updatedAt: input.nowIso,
      };
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: [updated, ...current.proposals.filter((p) => p.proposalId !== proposalId)],
      });
      return toPublicProposal(updated);
    });
  }

  function dismiss(
    bindingId: string,
    proposalId: string,
    nowIso: IsoDateTime,
  ): Promise<DismissSpaceProposalOutcome> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const existing = current.proposals.find((p) => p.proposalId === proposalId);
      if (!existing) return { status: "not_found" };
      if (existing.status === "building") {
        return { status: "building", proposal: toPublicProposal(existing) };
      }
      if (existing.status === "ready") {
        return { status: "ready", proposal: toPublicProposal(existing) };
      }
      if (existing.status === "dismissed") {
        return { status: "dismissed", proposal: toPublicProposal(existing) };
      }
      const { buildAttemptId: _dropAttempt, ...rest } = existing;
      const updated: StoredSpaceProposalRecord = {
        ...rest,
        status: "dismissed",
        updatedAt: nowIso,
      };
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: [updated, ...current.proposals.filter((p) => p.proposalId !== proposalId)],
      });
      return { status: "dismissed", proposal: toPublicProposal(updated) };
    });
  }

  function removeBySpaceId(bindingId: string, spaceId: string): Promise<number> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const kept = current.proposals.filter((p) => p.spaceId !== spaceId);
      const removed = current.proposals.length - kept.length;
      if (removed === 0) return 0;
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: kept,
      });
      return removed;
    });
  }

  function pruneRetiredOrigins(
    bindingId: string,
    retiredThreadIds: ReadonlySet<ThreadId>,
  ): Promise<number> {
    if (retiredThreadIds.size === 0) return Promise.resolve(0);
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId);
      const kept = current.proposals.filter((p) => !retiredThreadIds.has(p.originThreadId));
      const removed = current.proposals.length - kept.length;
      if (removed === 0) return 0;
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: kept,
      });
      return removed;
    });
  }

  function scrubForgotten(
    bindingId: string,
    exclusionsStore: MemoryExclusionsStore,
    scopeThreadId?: ThreadId,
    forgottenTerms?: string | readonly string[],
  ): Promise<number> {
    return withBindingSpaceProposalsLock(stateDir, bindingId, async () => {
      let current: StoredSpaceProposalsFile;
      try {
        current = await readUnlocked(bindingId);
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      if (current.proposals.length === 0) return 0;
      const extraTerms =
        typeof forgottenTerms === "string"
          ? forgottenTerms.trim()
            ? [forgottenTerms]
            : undefined
          : forgottenTerms && forgottenTerms.length > 0
            ? forgottenTerms
            : undefined;
      const lookupByThread = new Map<string, ExclusionLookup>();
      const getLookup = (tid: ThreadId) => {
        let cached = lookupByThread.get(tid);
        if (!cached) {
          cached = buildExclusionLookup(exclusionsStore, tid);
          lookupByThread.set(tid, cached);
        }
        return cached;
      };
      const matchOpts = extraTerms ? { extraTerms } : undefined;
      const kept = current.proposals.filter((proposal) => {
        if (scopeThreadId !== undefined && proposal.originThreadId !== scopeThreadId) return true;
        const lookup = getLookup(proposal.originThreadId);
        const handles = [
          `space_proposal:${proposal.proposalId}`,
          ...(proposal.linkedGoalIds ?? []).map((gid) => `goal:${gid}`),
        ];
        if (handles.some((h) => lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
          return false;
        }
        if (
          textMatchesExclusionLookupChunked(proposal.title, lookup, matchOpts) ||
          textMatchesExclusionLookupChunked(proposal.description, lookup, matchOpts) ||
          textMatchesExclusionLookupChunked(proposal.planPrompt, lookup, matchOpts) ||
          textMatchesExclusionLookupChunked(proposal.error, lookup, matchOpts)
        ) {
          return false;
        }
        return true;
      });
      const removed = current.proposals.length - kept.length;
      if (removed === 0) return 0;
      await writeUnlocked(bindingId, {
        ...current,
        sequence: current.sequence + 1,
        proposals: kept,
      });
      return removed;
    });
  }

  return {
    read,
    getActiveBuildProposal,
    propose,
    tryBeginBuild,
    completeBuild,
    canRollbackBuildAttempt,
    failBuild,
    dismiss,
    removeBySpaceId,
    pruneRetiredOrigins,
    scrubForgotten,
  };
}
