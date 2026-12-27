// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 sidecar storing Muse side-chat pin ordering and hard-delete tombstones (2.16.0 rollback-safe).
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { withBindingRevocationWrite } from "./memoryWriteCoordinator.ts";

const uuid = Schema.String.check(Schema.isUUID());
const isUuid = Schema.is(uuid);
const MAX_BYTES = 256 * 1024;
const MAX_PINS = 200;
const MAX_DELETED = 2048;

const StoredChatPinsSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  pinnedThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_PINS)),
  deletedThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_DELETED)),
  pendingCleanupThreadIds: Schema.optionalKey(
    Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_DELETED)),
  ),
});
export type StoredChatPins = typeof StoredChatPinsSchema.Type;

const codec = Schema.fromJsonString(StoredChatPinsSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const invalid = () => new AssistantFileError({ message: "Invalid chat pin state." });

function defaultPins(bindingId: string): StoredChatPins {
  return { version: 1, bindingId, pinnedThreadIds: [], deletedThreadIds: [] };
}

export function isDeletedSideChat(pins: StoredChatPins, threadId: ThreadId): boolean {
  return pins.deletedThreadIds.includes(threadId);
}

export function chatPinStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const pinsRoot = NodePath.join(pavraRoot, "chat-pins");

  const fileFor = (bindingId: string) => {
    if (!isUuid(bindingId)) throw invalid();
    return NodePath.join(pinsRoot, `${bindingId}.json`);
  };

  const ensureDirs = async (create: boolean) => {
    for (const dir of [pavraRoot, pinsRoot]) {
      await ensureLocalDirectory(dir, create, { privateMode: true });
    }
  };

  const read = async (bindingId: string): Promise<StoredChatPins> => {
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
      if (isMissingFileError(cause)) return defaultPins(bindingId);
      // Fail closed on corrupt tombstone storage so deleted side chats can never be reattached!
      throw invalid();
    }
  };

  const write = async (next: StoredChatPins): Promise<void> =>
    withBindingRevocationWrite(stateDir, next.bindingId, async () => {
      const raw = encode(next);
      if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
      await ensureDirs(true);
      await replacePrivateFile(fileFor(next.bindingId), raw, { syncDir: true });
    });

  return {
    read,
    async pinChat(
      bindingId: string,
      targetThreadId: ThreadId,
      pinned: boolean,
      beforeThreadId?: ThreadId | null,
      afterThreadId?: ThreadId | null,
    ): Promise<boolean> {
      const current = await read(bindingId);
      const without = current.pinnedThreadIds.filter((id) => id !== targetThreadId);
      let nextPins: ThreadId[];
      if (!pinned) {
        if (without.length === current.pinnedThreadIds.length) return false;
        nextPins = without;
      } else if (beforeThreadId) {
        const idx = without.indexOf(beforeThreadId);
        if (idx >= 0) {
          nextPins = [...without.slice(0, idx), targetThreadId, ...without.slice(idx)];
        } else {
          nextPins = [targetThreadId, ...without];
        }
      } else if (afterThreadId) {
        const idx = without.indexOf(afterThreadId);
        if (idx >= 0) {
          nextPins = [...without.slice(0, idx + 1), targetThreadId, ...without.slice(idx + 1)];
        } else {
          nextPins = [...without, targetThreadId];
        }
      } else if (beforeThreadId === null) {
        nextPins = [...without, targetThreadId];
      } else if (afterThreadId === null) {
        nextPins = [targetThreadId, ...without];
      } else {
        nextPins = [targetThreadId, ...without];
      }
      nextPins = nextPins.slice(0, MAX_PINS);
      if (
        nextPins.length === current.pinnedThreadIds.length &&
        nextPins.every((id, idx) => id === current.pinnedThreadIds[idx])
      ) {
        return false;
      }
      await write({ ...current, pinnedThreadIds: nextPins });
      return true;
    },
    async markDeleted(bindingId: string, targetThreadId: ThreadId): Promise<void> {
      const current = await read(bindingId);
      const pinnedThreadIds = current.pinnedThreadIds.filter((id) => id !== targetThreadId);
      const alreadyDeleted = current.deletedThreadIds.includes(targetThreadId);
      if (!alreadyDeleted && current.deletedThreadIds.length >= MAX_DELETED) {
        throw new AssistantFileError({
          message: "Deleted chat tombstone limit reached.",
        });
      }
      const deletedThreadIds = [
        targetThreadId,
        ...current.deletedThreadIds.filter((id) => id !== targetThreadId),
      ];
      // Preserve exact threadId casing so legacy uppercase & lowercase UUID siblings never collide
      // or prune each other across deletion and crash recovery!
      const pendingCleanupThreadIds = [
        targetThreadId,
        ...(current.pendingCleanupThreadIds ?? []).filter((id) => id !== targetThreadId),
      ].slice(0, MAX_DELETED);
      await write({ ...current, pinnedThreadIds, deletedThreadIds, pendingCleanupThreadIds });
    },
    async markCleanupComplete(bindingId: string, targetThreadId: ThreadId): Promise<void> {
      const current = await read(bindingId);
      const existing = current.pendingCleanupThreadIds ?? [];
      const remaining = existing.filter((id) => id !== targetThreadId);
      if (remaining.length === existing.length) return;
      const { pendingCleanupThreadIds: _old, ...rest } = current;
      await write(remaining.length > 0 ? { ...rest, pendingCleanupThreadIds: remaining } : rest);
    },
  };
}
