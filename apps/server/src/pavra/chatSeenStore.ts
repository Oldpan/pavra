// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 sidecar tracking per-conversation lastSeenAt timestamps for unread side-chat badges.
import * as NodePath from "node:path";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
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
const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 240;

const ChatSeenEntrySchema = Schema.Struct({
  threadId: ThreadId,
  seenAt: IsoDateTime,
});

const StoredChatSeenSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  entries: Schema.Array(ChatSeenEntrySchema).check(Schema.isMaxLength(MAX_ENTRIES)),
});
export type StoredChatSeen = typeof StoredChatSeenSchema.Type;

const codec = Schema.fromJsonString(StoredChatSeenSchema);
const decode = Schema.decodeUnknownSync(codec);
const encode = Schema.encodeSync(codec);
const invalid = () => new AssistantFileError({ message: "Invalid chat seen state." });

function defaultChatSeen(bindingId: string): StoredChatSeen {
  return { version: 1, bindingId, entries: [] };
}

export function chatSeenStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const seenRoot = NodePath.join(pavraRoot, "chat-seen");

  const fileFor = (bindingId: string) => {
    if (!isUuid(bindingId)) throw invalid();
    return NodePath.join(seenRoot, `${bindingId}.json`);
  };

  const ensureDirs = async (create: boolean) => {
    for (const dir of [pavraRoot, seenRoot]) {
      await ensureLocalDirectory(dir, create, { privateMode: true });
    }
  };

  const read = async (bindingId: string): Promise<StoredChatSeen> => {
    const filePath = fileFor(bindingId);
    try {
      await ensureDirs(false);
      const raw = await readPrivateFile(filePath, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultChatSeen(bindingId);
      throw invalid();
    }
  };

  const markSeen = async (
    bindingId: string,
    threadId: ThreadId,
    seenAt: string,
  ): Promise<boolean> => {
    const current = await read(bindingId);
    const existing = current.entries.find((entry) => entry.threadId === threadId);
    const nextMs = Date.parse(seenAt);
    if (!Number.isFinite(nextMs)) return false;
    if (existing && Date.parse(existing.seenAt) >= nextMs) return false;
    const filtered = current.entries.filter((entry) => entry.threadId !== threadId);
    const next: StoredChatSeen = {
      version: 1,
      bindingId,
      entries: [...filtered, { threadId, seenAt }].slice(-MAX_ENTRIES),
    };
    const raw = encode(next);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(fileFor(bindingId), raw, { syncDir: true });
    return true;
  };

  const remove = async (bindingId: string, threadId: ThreadId): Promise<void> => {
    const current = await read(bindingId);
    const filtered = current.entries.filter((entry) => entry.threadId !== threadId);
    if (filtered.length === current.entries.length) return;
    const raw = encode({ ...current, entries: filtered });
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    await ensureDirs(true);
    await replacePrivateFile(fileFor(bindingId), raw, { syncDir: true });
  };

  return { read, markSeen, remove };
}

export function buildChatSeenMap(stored: StoredChatSeen): ReadonlyMap<ThreadId, string> {
  const map = new Map<ThreadId, string>();
  for (const entry of stored.entries) {
    map.set(entry.threadId, entry.seenAt);
  }
  return map;
}

export function computeSideChatUnread(input: {
  readonly archived: boolean;
  readonly chatUpdatedAt: string;
  readonly seenAt: string | undefined;
  readonly latestActivityAt: string | null;
  readonly latestMessageRole: "user" | "assistant" | null;
}): { readonly unread: boolean; readonly lastActivityAt?: string } {
  if (input.archived || !input.latestActivityAt) {
    return { unread: false };
  }
  const activityMs = Date.parse(input.latestActivityAt);
  if (!Number.isFinite(activityMs)) {
    return { unread: false };
  }
  // If the user sent the very last visible message, do not flag their own chat as unread.
  if (input.latestMessageRole === "user") {
    return { unread: false, lastActivityAt: input.latestActivityAt };
  }
  const baselineIso = input.seenAt ?? input.chatUpdatedAt;
  const baselineMs = Date.parse(baselineIso);
  const unread = !Number.isFinite(baselineMs) || activityMs > baselineMs;
  return { unread, lastActivityAt: input.latestActivityAt };
}
