// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 sidecar storing Muse goal taxonomy (origin: user_goal vs assistant_tracking, status, category, completedAt, lastEventAt) so 2.16.0 workspace files stay rollback-safe.
import * as NodePath from "node:path";
import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { PavraGoalOrigin, PavraGoalStatus } from "@t3tools/contracts/pavraWorkspace";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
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

const codec = Schema.fromJsonString(StoredGoalMetaSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const invalid = () => new AssistantFileError({ message: "Invalid goal metadata state." });

function defaultGoalMeta(bindingId: string): StoredGoalMeta {
  return { version: 1, bindingId, entries: [] };
}

export function goalMetaStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const metaRoot = NodePath.join(pavraRoot, "goal-meta");

  const fileFor = (bindingId: string) => {
    if (!isUuid(bindingId)) throw invalid();
    return NodePath.join(metaRoot, `${bindingId}.json`);
  };

  const ensureDirs = async (create: boolean) => {
    for (const dir of [pavraRoot, metaRoot]) {
      await ensureLocalDirectory(dir, create, { privateMode: true });
    }
  };

  const read = async (bindingId: string): Promise<StoredGoalMeta> => {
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
      return defaultGoalMeta(bindingId);
    }
  };

  const write = async (next: StoredGoalMeta): Promise<void> => {
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(fileFor(next.bindingId), raw, { syncDir: true });
  };

  return {
    read,
    async upsert(
      bindingId: string,
      goalId: string,
      patch: {
        readonly origin?: PavraGoalOrigin | undefined;
        readonly status?: PavraGoalStatus | undefined;
        readonly category?: string | null | undefined;
        readonly completedAt?: string | null | undefined;
        readonly lastEventAt?: string | undefined;
      },
    ): Promise<boolean> {
      const current = await read(bindingId);
      const existing = current.entries.find((e) => e.goalId === goalId);
      const nextOrigin = patch.origin ?? existing?.origin;
      const nextStatus = patch.status ?? existing?.status;
      const nextCategory =
        patch.category === null ? undefined : (patch.category ?? existing?.category);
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
      await write({ ...current, entries });
      return true;
    },
    async remove(bindingId: string, goalId: string): Promise<void> {
      const current = await read(bindingId);
      const entries = current.entries.filter((e) => e.goalId !== goalId);
      if (entries.length === current.entries.length) return;
      await write({ ...current, entries });
    },
  };
}
