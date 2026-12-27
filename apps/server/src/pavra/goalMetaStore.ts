// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 sidecar storing Muse goal taxonomy (origin: user_goal vs assistant_tracking, status, category, completedAt, lastEventAt) with crash-safe two-phase pending recovery so 2.16.0 workspace files stay rollback-safe.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { PavraGoalOrigin, PavraGoalStatus } from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
  workspacePaths,
} from "./assistantHome.ts";

const uuid = Schema.String.check(Schema.isUUID());
const isUuid = Schema.is(uuid);
const MAX_BYTES = 128 * 1024;
const MAX_ENTRIES = 256;

const GoalMetaEntrySchema = Schema.Struct({
  goalId: uuid,
  origin: Schema.optionalKey(PavraGoalOrigin),
  status: Schema.optionalKey(PavraGoalStatus),
  category: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  completedAt: Schema.optionalKey(IsoDateTime),
  lastEventAt: Schema.optionalKey(IsoDateTime),
});
export type GoalMetaEntry = typeof GoalMetaEntrySchema.Type;

const StoredGoalMetaSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  entries: Schema.Array(GoalMetaEntrySchema).check(Schema.isMaxLength(MAX_ENTRIES)),
});
export type StoredGoalMeta = typeof StoredGoalMetaSchema.Type;

const PendingGoalMetaPatchSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  expectedWorkspaceRevision: NonNegativeInt,
  action: Schema.Literals(["upsert", "remove"]),
  goalId: uuid,
  origin: Schema.optionalKey(PavraGoalOrigin),
  status: Schema.optionalKey(PavraGoalStatus),
  category: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  completedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastEventAt: Schema.optionalKey(IsoDateTime),
  previousGoalUpdatedAt: Schema.optionalKey(IsoDateTime),
  expectedGoalUpdatedAt: Schema.optionalKey(IsoDateTime),
  expectedGoalCompleted: Schema.optionalKey(Schema.Boolean),
  expectedGoalFingerprint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  expectedWorkspaceHash: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  expectedGoalEventsHash: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  expectCreated: Schema.optionalKey(Schema.Boolean),
});

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .toSorted();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(record[k])).join(",") + "}";
}

export function workspaceSnapshotHash(workspace: unknown): string {
  return NodeCrypto.createHash("sha256").update(canonicalJson(workspace), "utf8").digest("hex");
}

export function goalEventsHash(
  workspace: {
    readonly planning?: {
      readonly events?: ReadonlyArray<{ readonly goalId?: unknown }>;
    };
  },
  goalId: string,
): string {
  const events = Array.isArray(workspace.planning?.events)
    ? workspace.planning.events.filter((e) => e?.goalId === goalId)
    : [];
  return NodeCrypto.createHash("sha256").update(canonicalJson(events), "utf8").digest("hex");
}

export function goalSnapshotFingerprint(goal: {
  readonly title?: unknown;
  readonly detail?: unknown;
  readonly completed?: unknown;
  readonly spaceId?: unknown;
  readonly parentId?: unknown;
  readonly source?: unknown;
  readonly followUp?: unknown;
  readonly suggested?: unknown;
  readonly updatedAt?: unknown;
}): string {
  return NodeCrypto.createHash("sha256")
    .update(
      canonicalJson({
        title: typeof goal.title === "string" ? goal.title : "",
        detail: typeof goal.detail === "string" ? goal.detail : "",
        completed: Boolean(goal.completed),
        spaceId: typeof goal.spaceId === "string" ? goal.spaceId : null,
        parentId: typeof goal.parentId === "string" ? goal.parentId : null,
        source: goal.source ?? null,
        followUp: goal.followUp ?? null,
        suggested: goal.suggested === true,
        updatedAt: typeof goal.updatedAt === "string" ? goal.updatedAt : "",
      }),
      "utf8",
    )
    .digest("hex");
}

const codec = Schema.fromJsonString(StoredGoalMetaSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const pendingCodec = Schema.fromJsonString(PendingGoalMetaPatchSchema);
const decodePending = Schema.decodeUnknownSync(pendingCodec);
const encodePending = Schema.encodeSync(pendingCodec);
const invalid = () => new AssistantFileError({ message: "Invalid goal metadata state." });

function defaultGoalMeta(bindingId: string): StoredGoalMeta {
  return { version: 1, bindingId, entries: [] };
}

export interface GoalMetaPatch {
  readonly origin?: PavraGoalOrigin | undefined;
  readonly status?: PavraGoalStatus | undefined;
  readonly category?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly lastEventAt?: string | undefined;
}

function applyUpsert(
  current: StoredGoalMeta,
  goalId: string,
  patch: GoalMetaPatch,
): StoredGoalMeta {
  const existing = current.entries.find((e) => e.goalId === goalId);
  const nextOrigin = patch.origin ?? existing?.origin;
  const nextStatus = patch.status ?? existing?.status;
  const nextCategory = patch.category === null ? undefined : (patch.category ?? existing?.category);
  const nextCompletedAt =
    patch.completedAt === null ? undefined : (patch.completedAt ?? existing?.completedAt);
  const nextLastEventAt = patch.lastEventAt ?? existing?.lastEventAt;
  const merged: GoalMetaEntry = {
    goalId,
    ...(nextOrigin !== undefined ? { origin: nextOrigin } : {}),
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
    ...(nextCategory !== undefined ? { category: nextCategory } : {}),
    ...(nextCompletedAt !== undefined ? { completedAt: nextCompletedAt } : {}),
    ...(nextLastEventAt !== undefined ? { lastEventAt: nextLastEventAt } : {}),
  };
  const entries = [merged, ...current.entries.filter((e) => e.goalId !== goalId)].slice(
    0,
    MAX_ENTRIES,
  );
  return { ...current, entries };
}

export function goalMetaStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const metaRoot = NodePath.join(pavraRoot, "goal-meta");

  const fileFor = (bindingId: string) => {
    if (!isUuid(bindingId)) throw invalid();
    return NodePath.join(metaRoot, `${bindingId}.json`);
  };

  const pendingFileFor = (bindingId: string) => {
    if (!isUuid(bindingId)) throw invalid();
    return NodePath.join(metaRoot, `${bindingId}.pending.json`);
  };

  const ensureDirs = async (create: boolean) => {
    for (const dir of [pavraRoot, metaRoot]) {
      await ensureLocalDirectory(dir, create, { privateMode: true });
    }
  };

  const clearPending = async (bindingId: string): Promise<void> => {
    await NodeFSP.rm(pendingFileFor(bindingId), { force: true }).catch(() => {});
  };

  const readRaw = async (bindingId: string): Promise<StoredGoalMeta> => {
    try {
      await ensureDirs(false);
      const raw = await readPrivateFile(fileFor(bindingId), {
        maxBytes: MAX_BYTES,
        privateMode: true,
      });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultGoalMeta(bindingId);
      // Fail closed on non-ENOENT errors so corrupted or temporarily unavailable metadata is never
      // silently treated as empty and overwritten!
      throw invalid();
    }
  };

  const write = async (next: StoredGoalMeta): Promise<void> => {
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(fileFor(next.bindingId), raw, { syncDir: true });
  };

  const readWorkspaceGoalSnapshot = async (
    bindingId: string,
    goalId: string,
  ): Promise<{
    readonly available: boolean;
    readonly exists: boolean;
    readonly workspaceHash?: string;
    readonly goalEventsHash?: string;
    readonly updatedAt?: string;
    readonly completed?: boolean;
    readonly fingerprint?: string;
  }> => {
    try {
      const raw = await readPrivateFile(workspacePaths(stateDir, bindingId).file, {
        maxBytes: 2 * 1024 * 1024,
      });
      const parsed = JSON.parse(raw) as {
        readonly goals?: ReadonlyArray<{
          readonly id?: unknown;
          readonly title?: unknown;
          readonly detail?: unknown;
          readonly completed?: unknown;
          readonly spaceId?: unknown;
          readonly parentId?: unknown;
          readonly source?: unknown;
          readonly followUp?: unknown;
          readonly suggested?: unknown;
          readonly updatedAt?: unknown;
        }>;
        readonly planning?: {
          readonly events?: ReadonlyArray<{ readonly goalId?: unknown }>;
        };
      };
      if (!Array.isArray(parsed.goals)) {
        return { available: false, exists: false };
      }
      const match = parsed.goals.find((g) => g?.id === goalId);
      return {
        available: true,
        exists: match !== undefined,
        workspaceHash: workspaceSnapshotHash(parsed),
        goalEventsHash: goalEventsHash(parsed, goalId),
        ...(typeof match?.updatedAt === "string" ? { updatedAt: match.updatedAt } : {}),
        ...(typeof match?.completed === "boolean" ? { completed: match.completed } : {}),
        ...(match ? { fingerprint: goalSnapshotFingerprint(match) } : {}),
      };
    } catch {
      return { available: false, exists: false };
    }
  };

  const read = async (bindingId: string, workspaceRevision?: number): Promise<StoredGoalMeta> => {
    // Recover any staged goal-meta mutation left behind by a partial write after workspace commit.
    // Verify the target goal itself actually changed (or was created/removed) in workspaces/<id>.json
    // so an unrelated 2.16.0 save advancing workspaceRevision NEVER promotes an uncommitted patch!
    if (workspaceRevision !== undefined) {
      let pendingRaw: string | null = null;
      try {
        await ensureDirs(false);
        pendingRaw = await readPrivateFile(pendingFileFor(bindingId), {
          maxBytes: 32 * 1024,
          privateMode: true,
        });
      } catch (cause) {
        if (!isMissingFileError(cause)) throw invalid();
      }
      if (pendingRaw !== null) {
        let pending: typeof PendingGoalMetaPatchSchema.Type;
        try {
          pending = decodePending(pendingRaw);
        } catch {
          await clearPending(bindingId);
          return readRaw(bindingId);
        }
        if (pending.bindingId !== bindingId) {
          await clearPending(bindingId);
          return readRaw(bindingId);
        }
        if (workspaceRevision >= pending.expectedWorkspaceRevision) {
          const liveGoal = await readWorkspaceGoalSnapshot(bindingId, pending.goalId);
          // Fail closed when the workspace snapshot cannot be read: never promote an unverified
          // pending goal-meta patch without positive proof from workspaces/<bindingId>.json.
          if (!liveGoal.available) {
            return readRaw(bindingId);
          }
          let committed = false;
          const goalEventsMatch =
            pending.expectedGoalEventsHash === undefined ||
            liveGoal.goalEventsHash === pending.expectedGoalEventsHash;
          if (
            pending.expectedWorkspaceHash !== undefined &&
            workspaceRevision === pending.expectedWorkspaceRevision
          ) {
            committed = liveGoal.workspaceHash === pending.expectedWorkspaceHash;
          } else if (pending.action === "remove") {
            committed = !liveGoal.exists;
          } else if (liveGoal.exists && goalEventsMatch) {
            if (pending.expectedGoalFingerprint !== undefined) {
              committed = liveGoal.fingerprint === pending.expectedGoalFingerprint;
            } else if (pending.expectedGoalUpdatedAt !== undefined) {
              committed =
                liveGoal.updatedAt === pending.expectedGoalUpdatedAt &&
                (pending.expectedGoalCompleted === undefined ||
                  liveGoal.completed === pending.expectedGoalCompleted);
            } else if (pending.expectCreated === true) {
              committed =
                pending.expectedGoalCompleted === undefined ||
                liveGoal.completed === pending.expectedGoalCompleted;
            } else if (pending.previousGoalUpdatedAt !== undefined) {
              committed =
                liveGoal.updatedAt !== undefined &&
                liveGoal.updatedAt !== pending.previousGoalUpdatedAt &&
                (pending.expectedGoalCompleted === undefined ||
                  liveGoal.completed === pending.expectedGoalCompleted);
            } else {
              committed =
                pending.expectedGoalCompleted === undefined ||
                liveGoal.completed === pending.expectedGoalCompleted;
            }
          }
          if (!committed) {
            await clearPending(bindingId);
            return readRaw(bindingId);
          }
          const current = await readRaw(bindingId);
          const promoted =
            pending.action === "remove"
              ? { ...current, entries: current.entries.filter((e) => e.goalId !== pending.goalId) }
              : applyUpsert(current, pending.goalId, {
                  origin: pending.origin,
                  status: pending.status,
                  category: pending.category,
                  completedAt: pending.completedAt,
                  lastEventAt: pending.lastEventAt,
                });
          await write(promoted);
          await clearPending(bindingId);
          return promoted;
        }
        // Leave pending intent intact when observed by an older workspace revision so stale
        // readers cannot discard an in-progress commit!
      }
    }
    return readRaw(bindingId);
  };

  return {
    read,
    clearPending,
    async stagePending(
      bindingId: string,
      expectedWorkspaceRevision: number,
      action: "upsert" | "remove",
      goalId: string,
      patch?: GoalMetaPatch,
      currentWorkspaceRevision?: number,
      options?: {
        readonly previousGoalUpdatedAt?: string;
        readonly expectedGoalUpdatedAt?: string;
        readonly expectedGoalCompleted?: boolean;
        readonly expectedGoalFingerprint?: string;
        readonly expectedWorkspaceHash?: string;
        readonly expectedGoalEventsHash?: string;
        readonly expectCreated?: boolean;
      },
    ): Promise<void> {
      if (currentWorkspaceRevision !== undefined) {
        // Reconcile any previously committed pending patch BEFORE staging a replacement,
        // only touching the main metadata file when a pending file actually exists!
        let hasPending = false;
        try {
          await NodeFSP.lstat(pendingFileFor(bindingId));
          hasPending = true;
        } catch (cause) {
          if (!isMissingFileError(cause)) throw invalid();
        }
        if (hasPending) {
          await read(bindingId, currentWorkspaceRevision);
        }
      }
      let previousGoalUpdatedAt = options?.previousGoalUpdatedAt;
      let expectCreated = options?.expectCreated === true;
      if (
        action === "upsert" &&
        previousGoalUpdatedAt === undefined &&
        options?.expectCreated === undefined
      ) {
        const snap = await readWorkspaceGoalSnapshot(bindingId, goalId);
        if (snap.available) {
          if (snap.exists && snap.updatedAt) {
            previousGoalUpdatedAt = snap.updatedAt;
          } else if (!snap.exists) {
            expectCreated = true;
          }
        }
      }
      const raw = encodePending({
        version: 1,
        bindingId,
        expectedWorkspaceRevision,
        action,
        goalId,
        ...(patch?.origin !== undefined ? { origin: patch.origin } : {}),
        ...(patch?.status !== undefined ? { status: patch.status } : {}),
        ...(patch?.category !== undefined ? { category: patch.category } : {}),
        ...(patch?.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
        ...(patch?.lastEventAt !== undefined ? { lastEventAt: patch.lastEventAt } : {}),
        ...(previousGoalUpdatedAt !== undefined ? { previousGoalUpdatedAt } : {}),
        ...(options?.expectedGoalUpdatedAt !== undefined
          ? { expectedGoalUpdatedAt: options.expectedGoalUpdatedAt }
          : {}),
        ...(options?.expectedGoalCompleted !== undefined
          ? { expectedGoalCompleted: options.expectedGoalCompleted }
          : {}),
        ...(options?.expectedGoalFingerprint !== undefined
          ? { expectedGoalFingerprint: options.expectedGoalFingerprint }
          : {}),
        ...(options?.expectedWorkspaceHash !== undefined
          ? { expectedWorkspaceHash: options.expectedWorkspaceHash }
          : {}),
        ...(options?.expectedGoalEventsHash !== undefined
          ? { expectedGoalEventsHash: options.expectedGoalEventsHash }
          : {}),
        ...(expectCreated ? { expectCreated: true } : {}),
      });
      await ensureDirs(true);
      await replacePrivateFile(pendingFileFor(bindingId), raw, { syncDir: true });
    },
    async upsert(
      bindingId: string,
      goalId: string,
      patch: GoalMetaPatch,
      reconcileAtWorkspaceRevision?: number,
    ): Promise<boolean> {
      const current =
        reconcileAtWorkspaceRevision !== undefined
          ? await read(bindingId, reconcileAtWorkspaceRevision)
          : await readRaw(bindingId);
      await write(applyUpsert(current, goalId, patch));
      // Only clear pending file when it belongs to this same goalId so a concurrent/previous
      // committed pending patch on another goal is NEVER discarded!
      let shouldClear = false;
      try {
        const raw = await readPrivateFile(pendingFileFor(bindingId), {
          maxBytes: MAX_BYTES,
          privateMode: true,
        });
        const pending = decodePending(raw);
        if (pending.bindingId !== bindingId || pending.goalId === goalId) {
          shouldClear = true;
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) shouldClear = false;
      }
      if (shouldClear) await clearPending(bindingId);
      return true;
    },
    async remove(
      bindingId: string,
      goalId: string,
      reconcileAtWorkspaceRevision?: number,
    ): Promise<void> {
      const current =
        reconcileAtWorkspaceRevision !== undefined
          ? await read(bindingId, reconcileAtWorkspaceRevision)
          : await readRaw(bindingId);
      const entries = current.entries.filter((e) => e.goalId !== goalId);
      if (entries.length !== current.entries.length) {
        await write({ ...current, entries });
      }
      let shouldClear = false;
      try {
        const raw = await readPrivateFile(pendingFileFor(bindingId), {
          maxBytes: MAX_BYTES,
          privateMode: true,
        });
        const pending = decodePending(raw);
        if (pending.bindingId !== bindingId || pending.goalId === goalId) {
          shouldClear = true;
        }
      } catch (cause) {
        if (!isMissingFileError(cause)) shouldClear = false;
      }
      if (shouldClear) await clearPending(bindingId);
    },
  };
}
