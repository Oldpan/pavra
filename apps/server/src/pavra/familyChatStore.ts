// oxlint-disable effecttsgo/node-builtin-import -- Family chat files live under private 0700/0600 directories using O_NOFOLLOW and atomic renames.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES,
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_ROOM_MESSAGES_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PavraFamilyActorId,
  PavraFamilyHumanActorId,
  PavraFamilyInvocation,
  PavraFamilyInvocationId,
  PavraFamilyMention,
  PavraFamilyMessage,
  PavraFamilyMessageId,
  PavraFamilyMessagePreview,
  PavraFamilyMessageText,
  PavraFamilyRoomId,
  PavraFamilyRoomKind,
  PavraFamilyRoomOrigin,
  PavraFamilyRoomTitle,
  PavraFamilyRoomWorker,
  PavraFamilySharedFileId,
  PositiveInt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { timingSafeEqualUtf8 } from "./familyLogic.ts";
import {
  PAVRA_FAMILY_MAX_SETTLED_INVOCATIONS,
  PAVRA_FAMILY_ROOM_MAX_BYTES,
  formatMessagePreview,
  normalizeFamilyMentionKey,
  pruneStoredRoomData,
  sanitizeAndRedactFamilyWorkerReply,
  type StoredIdempotencyEntry,
} from "./familyChatLogic.ts";
import { validInstant } from "./goalTracking.ts";
import { taskKey } from "./taskLedger.ts";

const MAX_INDEX_BYTES = 2 * 1024 * 1024;
export const PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT = 1024;
const utf8Encoder = new TextEncoder();
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());

const StoredFamilyChatBaseRoomSchema = Schema.Struct({
  id: PavraFamilyRoomId,
  kind: PavraFamilyRoomKind,
  title: PavraFamilyRoomTitle,
  participantIds: Schema.Array(PavraFamilyHumanActorId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
  ),
  createdBy: PavraFamilyActorId,
  createdAt: IsoDateTime,
  lastActivityAt: IsoDateTime,
  lastSeq: NonNegativeInt,
  lastMessagePreview: Schema.NullOr(PavraFamilyMessagePreview),
  assistantEnabled: Schema.Boolean,
  readOnly: Schema.Boolean,
  origin: PavraFamilyRoomOrigin,
});

export const StoredFamilyChatRoomSchema = Schema.Struct({
  ...StoredFamilyChatBaseRoomSchema.fields,
  // Hydrated from sibling `workers-index.json` so `index.json` remains 100% 2.12.0 rollback-safe.
  workers: Schema.optionalKey(
    Schema.Array(PavraFamilyRoomWorker).check(Schema.isMaxLength(PAVRA_FAMILY_ROOM_WORKERS_MAX)),
  ),
  // Owner-only unredacted preview for latest worker/pavra message in an owner-only room (stored in
  // `workers-index.json` tagged with `seq`), keeping `index.json`'s `lastMessagePreview`
  // unconditionally member-safe even after rolling back to 2.12.0.
  ownerLastMessagePreview: Schema.optionalKey(Schema.NullOr(PavraFamilyMessagePreview)),
});
export type StoredFamilyChatRoom = typeof StoredFamilyChatRoomSchema.Type;

export const StoredOwnerMessagePreviewEntrySchema = Schema.Struct({
  seq: NonNegativeInt,
  preview: PavraFamilyMessagePreview,
});
export type StoredOwnerMessagePreviewEntry = typeof StoredOwnerMessagePreviewEntrySchema.Type;

export const StoredPendingSilentReturnCleanupKeySchema = Schema.Struct({
  workerId: hex64,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
});
export type StoredPendingSilentReturnCleanupKey =
  typeof StoredPendingSilentReturnCleanupKeySchema.Type;

export const StoredPendingRoomCancellationReasonSchema = Schema.Literals([
  "member_removed",
  "room_deleted",
  "owner_left",
  "member_left",
  "participant_removed",
  "worker_removed",
  "permission_revoked",
  "member_timeout",
  "orphan_reconcile",
]);
export type StoredPendingRoomCancellationReason =
  typeof StoredPendingRoomCancellationReasonSchema.Type;

export const StoredPendingRoomCancellationSchema = Schema.Struct({
  workerId: hex64,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
  sendKey: hex64,
  roomId: PavraFamilyRoomId,
  invocationId: Schema.optionalKey(PavraFamilyInvocationId),
  triggerAuthorKind: Schema.optionalKey(Schema.Literals(["owner", "member"])),
  triggerAuthorId: Schema.optionalKey(PavraFamilyHumanActorId),
  reason: StoredPendingRoomCancellationReasonSchema,
  createdAt: IsoDateTime,
});
export type StoredPendingRoomCancellation = typeof StoredPendingRoomCancellationSchema.Type;

/**
 * Merges pending cleanup/ack durability keys without EVER silently evicting unresolved records.
 * Capacity is enforced via backpressure when enqueueing new room worker turns.
 */
export function appendPendingSilentReturnCleanupKeys(
  existing: ReadonlyArray<StoredPendingSilentReturnCleanupKey> | undefined,
  additions: ReadonlyArray<StoredPendingSilentReturnCleanupKey>,
): readonly StoredPendingSilentReturnCleanupKey[] {
  const seen = new Set<string>();
  const merged: StoredPendingSilentReturnCleanupKey[] = [];
  for (const entry of existing ?? []) {
    const key = `${entry.workerId}:${entry.requestId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  for (const entry of additions) {
    const key = `${entry.workerId}:${entry.requestId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/**
 * Merges pending room cancellation intents without EVER silently evicting unresolved records.
 */
export function appendPendingRoomCancellations(
  existing: ReadonlyArray<StoredPendingRoomCancellation> | undefined,
  additions: ReadonlyArray<StoredPendingRoomCancellation>,
): readonly StoredPendingRoomCancellation[] {
  const seen = new Set<string>();
  const merged: StoredPendingRoomCancellation[] = [];
  for (const entry of existing ?? []) {
    const key = `${entry.workerId}:${entry.sendKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  for (const entry of additions) {
    const key = `${entry.workerId}:${entry.sendKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

export const StoredFamilyReadCursorEntrySchema = Schema.Struct({
  roomId: PavraFamilyRoomId,
  actorId: PavraFamilyHumanActorId,
  lastReadSeq: NonNegativeInt,
  readAt: IsoDateTime,
});
export type StoredFamilyReadCursorEntry = typeof StoredFamilyReadCursorEntrySchema.Type;

// Strict 2.12.0-compatible `index.json` schema (no room `workers`, only `pavra` invocations).
const StoredFamilyChatBaseIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  rooms: Schema.Array(StoredFamilyChatBaseRoomSchema).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX),
  ),
  readCursors: Schema.Array(StoredFamilyReadCursorEntrySchema),
  directPavraRoomByMember: Schema.Record(uuid, PavraFamilyRoomId),
  dmRoomByPair: Schema.Record(Schema.String, PavraFamilyRoomId),
  invocations: Schema.Array(PavraFamilyInvocation),
});

export const StoredFamilyChatWorkersIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  roomWorkers: Schema.Record(
    PavraFamilyRoomId,
    Schema.Array(PavraFamilyRoomWorker).check(Schema.isMaxLength(PAVRA_FAMILY_ROOM_WORKERS_MAX)),
  ),
  workerInvocations: Schema.Array(PavraFamilyInvocation),
  ownerLastMessagePreviews: Schema.optionalKey(
    Schema.Record(PavraFamilyRoomId, StoredOwnerMessagePreviewEntrySchema),
  ),
  pendingSilentReturnCleanupKeys: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingAckRoomDeliveries: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingRoomCancellations: Schema.optionalKey(Schema.Array(StoredPendingRoomCancellationSchema)),
});
export type StoredFamilyChatWorkersIndex = typeof StoredFamilyChatWorkersIndexSchema.Type;

export const StoredFamilyChatIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  rooms: Schema.Array(StoredFamilyChatRoomSchema).check(Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX)),
  readCursors: Schema.Array(StoredFamilyReadCursorEntrySchema),
  directPavraRoomByMember: Schema.Record(uuid, PavraFamilyRoomId),
  dmRoomByPair: Schema.Record(Schema.String, PavraFamilyRoomId),
  invocations: Schema.Array(PavraFamilyInvocation),
  pendingSilentReturnCleanupKeys: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingAckRoomDeliveries: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingRoomCancellations: Schema.optionalKey(Schema.Array(StoredPendingRoomCancellationSchema)),
});
export type StoredFamilyChatIndex = typeof StoredFamilyChatIndexSchema.Type;

const StoredIdempotencyEntrySchema = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  messageId: PavraFamilyMessageId,
  invocationId: Schema.NullOr(uuid),
  payloadHash: hex64,
  seq: PositiveInt,
});

// Strict 2.12.0-compatible `rooms/<roomId>.json` schema.
const StoredFamilyChatBaseRoomDataSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  roomId: PavraFamilyRoomId,
  nextSeq: PositiveInt,
  messages: Schema.Array(PavraFamilyMessage).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_MESSAGES_MAX),
  ),
  idempotencyIndex: Schema.Array(StoredIdempotencyEntrySchema),
});

export const StoredFamilyChatRoomDataSchema = Schema.Struct({
  ...StoredFamilyChatBaseRoomDataSchema.fields,
  // Unredacted owner-only `@Pavra` and worker texts hydrated from sibling `<roomId>.workers.json`.
  // NEVER written to `<roomId>.json`.
  ownerMessageTexts: Schema.optionalKey(
    Schema.Record(PavraFamilyMessageId, PavraFamilyMessageText),
  ),
});
export type StoredFamilyChatRoomData = typeof StoredFamilyChatRoomDataSchema.Type;

export const StoredWorkerMessageMetaSchema = Schema.Struct({
  invocationId: PavraFamilyInvocationId,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
  sendKey: hex64,
});
export type StoredWorkerMessageMeta = typeof StoredWorkerMessageMetaSchema.Type;

export const StoredFamilyChatRoomWorkersDataSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  roomId: PavraFamilyRoomId,
  workerMessages: Schema.Array(PavraFamilyMessage).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_MESSAGES_MAX),
  ),
  workerMentionsByMessageId: Schema.Record(
    PavraFamilyMessageId,
    Schema.Array(PavraFamilyMention).check(Schema.isMaxLength(PAVRA_FAMILY_MENTIONS_MAX)),
  ),
  ownerMessageTexts: Schema.optionalKey(
    Schema.Record(PavraFamilyMessageId, PavraFamilyMessageText),
  ),
  workerMessageMetaById: Schema.optionalKey(
    Schema.Record(PavraFamilyMessageId, StoredWorkerMessageMetaSchema),
  ),
});
export type StoredFamilyChatRoomWorkersData = typeof StoredFamilyChatRoomWorkersDataSchema.Type;

const baseIndexJson = Schema.fromJsonString(StoredFamilyChatBaseIndexSchema);
const decodeStoredBaseIndex = Schema.decodeUnknownSync(baseIndexJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredBaseIndex = Schema.encodeSync(baseIndexJson);

const workersIndexJson = Schema.fromJsonString(StoredFamilyChatWorkersIndexSchema);
const decodeStoredWorkersIndex = Schema.decodeUnknownSync(workersIndexJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredWorkersIndex = Schema.encodeSync(workersIndexJson);

const roomDataJson = Schema.fromJsonString(StoredFamilyChatBaseRoomDataSchema);
const decodeStoredRoomData = Schema.decodeUnknownSync(roomDataJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredRoomData = Schema.encodeSync(roomDataJson);

const roomWorkersDataJson = Schema.fromJsonString(StoredFamilyChatRoomWorkersDataSchema);
const decodeStoredRoomWorkersData = Schema.decodeUnknownSync(roomWorkersDataJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredRoomWorkersData = Schema.encodeSync(roomWorkersDataJson);

export class FamilyChatStoreError extends Schema.TaggedError<FamilyChatStoreError>()(
  "FamilyChatStoreError",
  { reason: Schema.Literals(["unavailable", "limit"]) },
) {
  override get message(): string {
    return this.reason === "limit"
      ? "Family chat storage limit reached."
      : "Family chat storage is unavailable.";
  }
}

export const isFamilyChatStoreError = Schema.is(FamilyChatStoreError);

export function defaultStoredFamilyChatIndex(coordinatorId: string): StoredFamilyChatIndex {
  return {
    version: 1,
    coordinatorId,
    rooms: [],
    readCursors: [],
    directPavraRoomByMember: {},
    dmRoomByPair: {},
    invocations: [],
  };
}

export function defaultStoredFamilyChatRoomData(
  coordinatorId: string,
  roomId: PavraFamilyRoomId,
): StoredFamilyChatRoomData {
  return {
    version: 1,
    coordinatorId,
    roomId,
    nextSeq: 1,
    messages: [],
    idempotencyIndex: [],
  };
}

function familyChatRootPath(stateDir: string): string {
  return NodePath.join(stateDir, "pavra", "family");
}

function validateStoredIndex(data: StoredFamilyChatIndex, coordinatorId: string): boolean {
  if (data.version !== 1 || data.coordinatorId !== coordinatorId) return false;
  if (data.rooms.length > PAVRA_FAMILY_ROOMS_MAX) return false;
  const roomIds = new Set<string>();
  for (const room of data.rooms) {
    if (roomIds.has(room.id)) return false;
    if (!validInstant(room.createdAt) || !validInstant(room.lastActivityAt)) return false;
    if (new Set(room.participantIds).size !== room.participantIds.length) return false;
    if (room.workers !== undefined) {
      if (room.workers.length > PAVRA_FAMILY_ROOM_WORKERS_MAX) return false;
      const workerIds = new Set<string>();
      const workerNameKeys = new Set<string>();
      for (const worker of room.workers) {
        if (!validInstant(worker.joinedAt)) return false;
        const nameKey = normalizeFamilyMentionKey(worker.workerName);
        if (workerIds.has(worker.workerId) || workerNameKeys.has(nameKey)) return false;
        workerIds.add(worker.workerId);
        workerNameKeys.add(nameKey);
      }
    }
    roomIds.add(room.id);
  }
  const cursorKeys = new Set<string>();
  for (const cursor of data.readCursors) {
    if (!roomIds.has(cursor.roomId) || !validInstant(cursor.readAt)) return false;
    const key = `${cursor.roomId}:${cursor.actorId}`;
    if (cursorKeys.has(key)) return false;
    cursorKeys.add(key);
  }
  for (const roomId of Object.values(data.directPavraRoomByMember)) {
    if (!roomIds.has(roomId)) return false;
  }
  for (const roomId of Object.values(data.dmRoomByPair)) {
    if (!roomIds.has(roomId)) return false;
  }
  const invocationIds = new Set<string>();
  for (const invocation of data.invocations) {
    if (invocationIds.has(invocation.id)) return false;
    if (!validInstant(invocation.createdAt) || !validInstant(invocation.updatedAt)) return false;
    invocationIds.add(invocation.id);
  }
  return true;
}

function validateStoredRoomData(
  data: StoredFamilyChatRoomData,
  coordinatorId: string,
  roomId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== coordinatorId || data.roomId !== roomId) {
    return false;
  }
  if (data.messages.length > PAVRA_FAMILY_ROOM_MESSAGES_MAX) return false;
  let lastSeq = 0;
  const messageIds = new Set<string>();
  for (const message of data.messages) {
    if (message.roomId !== roomId || message.seq <= lastSeq || message.seq >= data.nextSeq) {
      return false;
    }
    if (messageIds.has(message.id) || !validInstant(message.createdAt)) return false;
    lastSeq = message.seq;
    messageIds.add(message.id);
  }
  const idempotencyKeys = new Set<string>();
  for (const entry of data.idempotencyIndex) {
    if (idempotencyKeys.has(entry.key) || entry.seq >= data.nextSeq) return false;
    idempotencyKeys.add(entry.key);
  }
  return true;
}

/** Retains all active invocations plus at most the latest 512 settled invocations. */
function pruneStoredInvocations(
  invocations: readonly PavraFamilyInvocation[],
): readonly PavraFamilyInvocation[] {
  const active: PavraFamilyInvocation[] = [];
  const settled: PavraFamilyInvocation[] = [];
  for (const invocation of invocations) {
    if (invocation.status === "queued" || invocation.status === "running") {
      active.push(invocation);
    } else {
      settled.push(invocation);
    }
  }
  if (settled.length <= PAVRA_FAMILY_MAX_SETTLED_INVOCATIONS) {
    return invocations;
  }
  const keptSettled = settled
    .toSorted((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
    .slice(settled.length - PAVRA_FAMILY_MAX_SETTLED_INVOCATIONS);
  return [...active, ...keptSettled];
}

async function assertSafeExistingTarget(targetPath: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(targetPath);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  } catch (cause) {
    if (isMissingFileError(cause)) return;
    if (isFamilyChatStoreError(cause)) throw cause;
    throw new FamilyChatStoreError({ reason: "unavailable" });
  }
}

async function ensurePrivateDirectory(dirPath: string, create: boolean): Promise<void> {
  await ensureLocalDirectory(dirPath, create);
  const stat = await NodeFSP.lstat(dirPath);
  if (
    !stat.isDirectory() ||
    (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  ) {
    throw new FamilyChatStoreError({ reason: "unavailable" });
  }
}

async function replacePrivateBinaryFile(targetPath: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${targetPath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(temporary, bytes, { mode: 0o600, flag: "wx", flush: true });
    await NodeFSP.rename(temporary, targetPath);
    if (process.getuid !== undefined) {
      const dir = await NodeFSP.open(
        NodePath.dirname(targetPath),
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY,
      );
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}

async function readPrivateBinaryFile(targetPath: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await NodeFSP.open(
    targetPath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > maxBytes ||
      (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    const buffer = await handle.readFile();
    if (buffer.byteLength < 1 || buffer.byteLength > maxBytes) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally {
    await handle.close();
  }
}

export interface FamilyFileSnapshotWriteInput {
  readonly fileId: PavraFamilySharedFileId;
  readonly bytes: Uint8Array;
}

function validateStoredWorkersIndex(
  data: StoredFamilyChatWorkersIndex,
  coordinatorId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== coordinatorId) return false;
  for (const [roomId, workers] of Object.entries(data.roomWorkers)) {
    if (!isUuid(roomId) || workers.length > PAVRA_FAMILY_ROOM_WORKERS_MAX) return false;
    const workerIds = new Set<string>();
    const workerNameKeys = new Set<string>();
    for (const worker of workers) {
      if (!validInstant(worker.joinedAt)) return false;
      const nameKey = normalizeFamilyMentionKey(worker.workerName);
      if (workerIds.has(worker.workerId) || workerNameKeys.has(nameKey)) return false;
      workerIds.add(worker.workerId);
      workerNameKeys.add(nameKey);
    }
  }
  const invocationIds = new Set<string>();
  for (const invocation of data.workerInvocations) {
    if (invocation.targetKind !== "worker") return false;
    if (invocationIds.has(invocation.id)) return false;
    if (!validInstant(invocation.createdAt) || !validInstant(invocation.updatedAt)) return false;
    invocationIds.add(invocation.id);
  }
  if (data.ownerLastMessagePreviews !== undefined) {
    for (const roomId of Object.keys(data.ownerLastMessagePreviews)) {
      if (!isUuid(roomId)) return false;
    }
  }
  if (data.pendingRoomCancellations !== undefined) {
    for (const entry of data.pendingRoomCancellations) {
      if (
        !validInstant(entry.createdAt) ||
        entry.sendKey !== taskKey("direct-send", entry.workerId, entry.requestId)
      ) {
        return false;
      }
    }
  }
  return true;
}

function validateStoredRoomWorkersData(
  data: StoredFamilyChatRoomWorkersData,
  coordinatorId: string,
  roomId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== coordinatorId || data.roomId !== roomId) {
    return false;
  }
  if (data.workerMessages.length > PAVRA_FAMILY_ROOM_MESSAGES_MAX) return false;
  let lastSeq = 0;
  const messageIds = new Set<string>();
  for (const message of data.workerMessages) {
    if (message.roomId !== roomId || message.author.kind !== "worker" || message.seq <= lastSeq) {
      return false;
    }
    if (messageIds.has(message.id) || !validInstant(message.createdAt)) return false;
    lastSeq = message.seq;
    messageIds.add(message.id);
  }
  for (const [messageId, mentions] of Object.entries(data.workerMentionsByMessageId)) {
    if (!isUuid(messageId) || mentions.length > PAVRA_FAMILY_MENTIONS_MAX) return false;
  }
  if (data.ownerMessageTexts !== undefined) {
    for (const messageId of Object.keys(data.ownerMessageTexts)) {
      if (!isUuid(messageId)) return false;
    }
  }
  if (data.workerMessageMetaById !== undefined) {
    for (const messageId of Object.keys(data.workerMessageMetaById)) {
      if (!isUuid(messageId)) return false;
    }
  }
  return true;
}

async function removePrivateFileIfExists(targetPath: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(targetPath);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    await NodeFSP.rm(targetPath, { force: true });
  } catch (cause) {
    if (isMissingFileError(cause)) return;
    if (isFamilyChatStoreError(cause)) throw cause;
    throw new FamilyChatStoreError({ reason: "unavailable" });
  }
}

export function familyChatStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const rootDir = familyChatRootPath(stateDir);
  const indexPath = NodePath.join(rootDir, "index.json");
  const workersIndexPath = NodePath.join(rootDir, "workers-index.json");
  const roomsDir = NodePath.join(rootDir, "rooms");
  const filesDir = NodePath.join(rootDir, "files");

  const ensureTree = async (create: boolean): Promise<void> => {
    await ensureLocalDirectory(pavraRoot, create);
    await ensurePrivateDirectory(rootDir, create);
  };

  const roomFilePath = (roomId: string): string => {
    if (!isUuid(roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return NodePath.join(roomsDir, `${roomId}.json`);
  };

  const roomWorkersFilePath = (roomId: string): string => {
    if (!isUuid(roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return NodePath.join(roomsDir, `${roomId}.workers.json`);
  };

  const roomFilesDirPath = (roomId: string): string => {
    if (!isUuid(roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return NodePath.join(filesDir, roomId);
  };

  const fileSnapshotPath = (roomId: string, fileId: string): string => {
    if (!isUuid(roomId) || !isUuid(fileId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return NodePath.join(filesDir, roomId, `${fileId}.bin`);
  };

  async function readWorkersIndex(
    coordinatorId: string,
  ): Promise<StoredFamilyChatWorkersIndex | null> {
    try {
      const raw = await readPrivateFile(workersIndexPath, {
        maxBytes: MAX_INDEX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > MAX_INDEX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const parsed = decodeStoredWorkersIndex(raw);
      if (!validateStoredWorkersIndex(parsed, coordinatorId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return null;
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readIndex(coordinatorId: string): Promise<StoredFamilyChatIndex> {
    let base: StoredFamilyChatIndex;
    try {
      await ensureTree(false);
      const raw = await readPrivateFile(indexPath, {
        maxBytes: MAX_INDEX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > MAX_INDEX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      base = decodeStoredBaseIndex(raw);
      if (!validateStoredIndex(base, coordinatorId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return defaultStoredFamilyChatIndex(coordinatorId);
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }

    const workersIndex = await readWorkersIndex(coordinatorId);
    if (workersIndex === null) {
      return base;
    }

    const ownerManagedRoomIds = new Set(
      base.rooms
        .filter(
          (room) =>
            (room.kind === "group" || room.kind === "topic") &&
            room.participantIds.includes("owner"),
        )
        .map((room) => room.id),
    );
    const mergedRooms: StoredFamilyChatRoom[] = base.rooms.map((room) => {
      const attached = ownerManagedRoomIds.has(room.id)
        ? workersIndex.roomWorkers[room.id]
        : undefined;
      const previewEntry = ownerManagedRoomIds.has(room.id)
        ? workersIndex.ownerLastMessagePreviews?.[room.id]
        : undefined;
      const ownerPreview =
        previewEntry !== undefined && previewEntry.seq === room.lastSeq
          ? previewEntry.preview
          : undefined;
      if ((attached === undefined || attached.length === 0) && ownerPreview === undefined) {
        return room;
      }
      return {
        ...room,
        ...(attached !== undefined && attached.length > 0 ? { workers: attached } : {}),
        ...(ownerPreview !== undefined ? { ownerLastMessagePreview: ownerPreview } : {}),
      };
    });
    const seenInvocationIds = new Set(base.invocations.map((inv) => inv.id));
    const mergedInvocations: PavraFamilyInvocation[] = [...base.invocations];
    for (const inv of workersIndex.workerInvocations) {
      if (!ownerManagedRoomIds.has(inv.roomId) || seenInvocationIds.has(inv.id)) continue;
      seenInvocationIds.add(inv.id);
      mergedInvocations.push(inv);
    }

    const pendingCleanupKeys = workersIndex.pendingSilentReturnCleanupKeys;
    const pendingAckDeliveries = workersIndex.pendingAckRoomDeliveries;
    const pendingRoomCancellations = workersIndex.pendingRoomCancellations;
    const merged: StoredFamilyChatIndex = {
      ...base,
      rooms: mergedRooms,
      invocations: mergedInvocations,
      ...(pendingCleanupKeys !== undefined && pendingCleanupKeys.length > 0
        ? { pendingSilentReturnCleanupKeys: pendingCleanupKeys }
        : {}),
      ...(pendingAckDeliveries !== undefined && pendingAckDeliveries.length > 0
        ? { pendingAckRoomDeliveries: pendingAckDeliveries }
        : {}),
      ...(pendingRoomCancellations !== undefined && pendingRoomCancellations.length > 0
        ? { pendingRoomCancellations }
        : {}),
    };
    if (!validateStoredIndex(merged, coordinatorId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return merged;
  }

  async function writeIndex(
    coordinatorId: string,
    data: StoredFamilyChatIndex,
  ): Promise<StoredFamilyChatIndex> {
    const normalized: StoredFamilyChatIndex = {
      ...data,
      invocations: pruneStoredInvocations(data.invocations),
    };
    if (!validateStoredIndex(normalized, coordinatorId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }

    // Split into strict 2.12.0-compatible `index.json` + private sibling `workers-index.json`.
    const roomWorkers: Record<string, readonly PavraFamilyRoomWorker[]> = {};
    const ownerLastMessagePreviews: Record<string, StoredOwnerMessagePreviewEntry> = {};
    const baseRooms = normalized.rooms.map((room) => {
      const { workers, ownerLastMessagePreview, ...baseRoom } = room;
      if (workers !== undefined && workers.length > 0) {
        roomWorkers[room.id] = workers;
      }
      if (
        ownerLastMessagePreview !== undefined &&
        ownerLastMessagePreview !== null &&
        ownerLastMessagePreview !== baseRoom.lastMessagePreview
      ) {
        ownerLastMessagePreviews[room.id] = {
          seq: room.lastSeq,
          preview: ownerLastMessagePreview,
        };
      }
      return baseRoom;
    });
    const pavraInvocations: PavraFamilyInvocation[] = [];
    const workerInvocations: PavraFamilyInvocation[] = [];
    for (const invocation of normalized.invocations) {
      if (invocation.targetKind === "worker") {
        workerInvocations.push(invocation);
      } else {
        pavraInvocations.push(invocation);
      }
    }

    const baseIndex = {
      version: 1 as const,
      coordinatorId,
      rooms: baseRooms,
      readCursors: normalized.readCursors,
      directPavraRoomByMember: normalized.directPavraRoomByMember,
      dmRoomByPair: normalized.dmRoomByPair,
      invocations: pavraInvocations,
    };
    const baseRaw = encodeStoredBaseIndex(baseIndex);
    if (utf8Encoder.encode(baseRaw).byteLength > MAX_INDEX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }

    const pendingCleanupKeys = normalized.pendingSilentReturnCleanupKeys ?? [];
    const pendingAckDeliveries = normalized.pendingAckRoomDeliveries ?? [];
    const pendingRoomCancellations = normalized.pendingRoomCancellations ?? [];
    const hasOwnerPreviews = Object.keys(ownerLastMessagePreviews).length > 0;
    const hasWorkersState =
      Object.keys(roomWorkers).length > 0 ||
      workerInvocations.length > 0 ||
      hasOwnerPreviews ||
      pendingCleanupKeys.length > 0 ||
      pendingAckDeliveries.length > 0 ||
      pendingRoomCancellations.length > 0;
    const workersRaw = hasWorkersState
      ? encodeStoredWorkersIndex({
          version: 1,
          coordinatorId,
          roomWorkers,
          workerInvocations,
          ...(hasOwnerPreviews ? { ownerLastMessagePreviews } : {}),
          ...(pendingCleanupKeys.length > 0
            ? { pendingSilentReturnCleanupKeys: pendingCleanupKeys }
            : {}),
          ...(pendingAckDeliveries.length > 0
            ? { pendingAckRoomDeliveries: pendingAckDeliveries }
            : {}),
          ...(pendingRoomCancellations.length > 0 ? { pendingRoomCancellations } : {}),
        })
      : null;
    if (workersRaw !== null && utf8Encoder.encode(workersRaw).byteLength > MAX_INDEX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }

    try {
      await ensureTree(true);
      if (workersRaw !== null) {
        await assertSafeExistingTarget(workersIndexPath);
        await replacePrivateFile(workersIndexPath, workersRaw, { syncDir: true });
      } else {
        await removePrivateFileIfExists(workersIndexPath);
      }
      await assertSafeExistingTarget(indexPath);
      await replacePrivateFile(indexPath, baseRaw, { syncDir: true });
      return normalized;
    } catch (cause) {
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readRoomWorkersData(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<StoredFamilyChatRoomWorkersData | null> {
    const targetPath = roomWorkersFilePath(roomId);
    try {
      const raw = await readPrivateFile(targetPath, {
        maxBytes: PAVRA_FAMILY_ROOM_MAX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const parsed = decodeStoredRoomWorkersData(raw);
      if (!validateStoredRoomWorkersData(parsed, coordinatorId, roomId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return null;
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readBaseRoomData(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<StoredFamilyChatRoomData | null> {
    const targetPath = roomFilePath(roomId);
    try {
      await ensureTree(false);
      await ensurePrivateDirectory(roomsDir, false);
      const raw = await readPrivateFile(targetPath, {
        maxBytes: PAVRA_FAMILY_ROOM_MAX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const base = decodeStoredRoomData(raw);
      if (!validateStoredRoomData(base, coordinatorId, roomId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return base;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return null;
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readRoomData(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<StoredFamilyChatRoomData> {
    const base =
      (await readBaseRoomData(coordinatorId, roomId)) ??
      defaultStoredFamilyChatRoomData(coordinatorId, roomId);

    const workersData = await readRoomWorkersData(coordinatorId, roomId);
    if (workersData === null) {
      return base;
    }

    const restoredBaseMessages = base.messages.map((message) => {
      const fullMentions = workersData.workerMentionsByMessageId[message.id];
      return fullMentions !== undefined ? { ...message, mentions: fullMentions } : message;
    });
    const baseIds = new Set(restoredBaseMessages.map((msg) => msg.id));
    const baseSeqs = new Set(restoredBaseMessages.map((msg) => msg.seq));
    const compatibleWorkerMessages = workersData.workerMessages.filter(
      (msg) => msg.seq < base.nextSeq && !baseIds.has(msg.id) && !baseSeqs.has(msg.seq),
    );
    let mergedMessages = [...restoredBaseMessages, ...compatibleWorkerMessages].toSorted(
      (left, right) => left.seq - right.seq,
    );
    if (mergedMessages.length > PAVRA_FAMILY_ROOM_MESSAGES_MAX) {
      mergedMessages = mergedMessages.slice(mergedMessages.length - PAVRA_FAMILY_ROOM_MESSAGES_MAX);
    }

    const retainedAiIds = new Set(
      mergedMessages
        .filter((msg) => msg.author.kind === "pavra" || msg.author.kind === "worker")
        .map((msg) => msg.id),
    );
    const hydratedOwnerTexts: Record<string, string> = {};
    if (workersData.ownerMessageTexts !== undefined) {
      for (const [messageId, ownerText] of Object.entries(workersData.ownerMessageTexts)) {
        if (retainedAiIds.has(messageId)) {
          hydratedOwnerTexts[messageId] = ownerText;
        }
      }
    }

    const merged: StoredFamilyChatRoomData = {
      ...base,
      messages: mergedMessages,
      ...(Object.keys(hydratedOwnerTexts).length > 0
        ? { ownerMessageTexts: hydratedOwnerTexts }
        : {}),
    };
    if (!validateStoredRoomData(merged, coordinatorId, roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return merged;
  }

  async function writeRoomData(
    coordinatorId: string,
    data: StoredFamilyChatRoomData,
    activeTriggerMessageIds: ReadonlySet<string> = new Set(),
  ): Promise<StoredFamilyChatRoomData> {
    const targetPath = roomFilePath(data.roomId);
    const workersTargetPath = roomWorkersFilePath(data.roomId);
    const { ownerMessageTexts: rawOwnerMessageTexts, ...basePrunableInput } = data;
    const pruned = pruneStoredRoomData(basePrunableInput, activeTriggerMessageIds);
    if (!validateStoredRoomData(pruned, coordinatorId, data.roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }

    // Split worker-authored messages, worker mentions, owner-only unredacted `@Pavra` texts,
    // and worker invocation metadata into sibling `rooms/<roomId>.workers.json` so
    // `rooms/<roomId>.json` stays 100% strictly 2.12.0 rollback-compatible and member-safe.
    const baseMessages: PavraFamilyMessage[] = [];
    const workerMessages: PavraFamilyMessage[] = [];
    const workerMentionsByMessageId: Record<string, readonly PavraFamilyMention[]> = {};
    const ownerMessageTexts: Record<string, string> = {};
    const workerMessageMetaById: Record<string, StoredWorkerMessageMeta> = {};
    const returnedMessages: PavraFamilyMessage[] = [];
    for (const message of pruned.messages) {
      if (message.author.kind === "worker") {
        // Persist canonical member-safe text in `<roomId>.workers.json` `workerMessages` and keep
        // any owner-only unredacted original in `ownerMessageTexts`.
        const memberSafeText = sanitizeAndRedactFamilyWorkerReply(message.text) ?? "[redacted]";
        const safeWorkerMessage: PavraFamilyMessage =
          memberSafeText === message.text ? message : { ...message, text: memberSafeText };
        workerMessages.push(safeWorkerMessage);
        returnedMessages.push(safeWorkerMessage);
        const preservedOwnerText = rawOwnerMessageTexts?.[message.id];
        if (preservedOwnerText !== undefined && preservedOwnerText !== memberSafeText) {
          ownerMessageTexts[message.id] = preservedOwnerText;
        }
        if (message.invocationId !== null) {
          const requestId = `family-room-${message.invocationId}`;
          workerMessageMetaById[message.id] = {
            invocationId: message.invocationId,
            requestId,
            sendKey: taskKey("direct-send", message.author.id, requestId),
          };
        }
        continue;
      }
      if (message.author.kind === "pavra") {
        // Keep `<roomId>.json` unconditionally member-safe even across rollback to 2.12.0.
        const memberSafeText = sanitizeAndRedactFamilyWorkerReply(message.text) ?? "[redacted]";
        const safePavraMessage: PavraFamilyMessage =
          memberSafeText === message.text ? message : { ...message, text: memberSafeText };
        baseMessages.push(safePavraMessage);
        returnedMessages.push(safePavraMessage);
        const preservedOwnerText = rawOwnerMessageTexts?.[message.id];
        if (preservedOwnerText !== undefined && preservedOwnerText !== memberSafeText) {
          ownerMessageTexts[message.id] = preservedOwnerText;
        }
        continue;
      }
      returnedMessages.push(message);
      if (message.mentions.some((mention) => mention.target.kind === "worker")) {
        workerMentionsByMessageId[message.id] = message.mentions;
        baseMessages.push({
          ...message,
          mentions: message.mentions.filter((mention) => mention.target.kind !== "worker"),
        });
      } else {
        baseMessages.push(message);
      }
    }

    const baseData = {
      version: pruned.version,
      coordinatorId: pruned.coordinatorId,
      roomId: pruned.roomId,
      nextSeq: pruned.nextSeq,
      messages: baseMessages,
      idempotencyIndex: pruned.idempotencyIndex,
    };
    const baseRaw = encodeStoredRoomData(baseData);
    if (utf8Encoder.encode(baseRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }

    const hasOwnerMessageTexts = Object.keys(ownerMessageTexts).length > 0;
    const hasWorkerMessageMeta = Object.keys(workerMessageMetaById).length > 0;
    const hasWorkersData =
      workerMessages.length > 0 ||
      Object.keys(workerMentionsByMessageId).length > 0 ||
      hasOwnerMessageTexts ||
      hasWorkerMessageMeta;
    const workersRaw = hasWorkersData
      ? encodeStoredRoomWorkersData({
          version: 1,
          coordinatorId,
          roomId: data.roomId,
          workerMessages,
          workerMentionsByMessageId,
          ...(hasOwnerMessageTexts ? { ownerMessageTexts } : {}),
          ...(hasWorkerMessageMeta ? { workerMessageMetaById } : {}),
        })
      : null;
    if (
      workersRaw !== null &&
      utf8Encoder.encode(workersRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES
    ) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }

    try {
      await ensureTree(true);
      await ensurePrivateDirectory(roomsDir, true);
      if (workersRaw !== null) {
        await assertSafeExistingTarget(workersTargetPath);
        await replacePrivateFile(workersTargetPath, workersRaw, { syncDir: true });
      } else {
        await removePrivateFileIfExists(workersTargetPath);
      }
      await assertSafeExistingTarget(targetPath);
      await replacePrivateFile(targetPath, baseRaw, { syncDir: true });
      return {
        ...pruned,
        messages: returnedMessages,
        ...(hasOwnerMessageTexts ? { ownerMessageTexts } : {}),
      };
    } catch (cause) {
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function totalStoredFileBytes(): Promise<number> {
    try {
      await ensureTree(false);
      await ensurePrivateDirectory(filesDir, false);
    } catch (cause) {
      if (isMissingFileError(cause)) return 0;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    let total = 0;
    const roomDirs = await NodeFSP.readdir(filesDir);
    for (const roomName of roomDirs) {
      const roomDir = NodePath.join(filesDir, roomName);
      const roomStat = await NodeFSP.lstat(roomDir);
      if (!roomStat.isDirectory()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const files = await NodeFSP.readdir(roomDir);
      for (const fileName of files) {
        if (fileName.endsWith(".tmp")) continue;
        const filePath = NodePath.join(roomDir, fileName);
        const fileStat = await NodeFSP.lstat(filePath);
        if (!fileStat.isFile()) {
          throw new FamilyChatStoreError({ reason: "unavailable" });
        }
        total += fileStat.size;
      }
    }
    return total;
  }

  async function writeFileSnapshotsAtomic(
    roomId: PavraFamilyRoomId,
    snapshots: ReadonlyArray<FamilyFileSnapshotWriteInput>,
  ): Promise<void> {
    if (snapshots.length === 0) return;
    if (snapshots.length > PAVRA_FAMILY_SHARED_FILES_MAX) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }
    let batchBytes = 0;
    const seenIds = new Set<string>();
    for (const snapshot of snapshots) {
      if (
        !isUuid(snapshot.fileId) ||
        seenIds.has(snapshot.fileId) ||
        snapshot.bytes.byteLength < 1 ||
        snapshot.bytes.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES
      ) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      seenIds.add(snapshot.fileId);
      batchBytes += snapshot.bytes.byteLength;
    }
    const existingBytes = await totalStoredFileBytes();
    if (existingBytes + batchBytes > PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }
    const targetDir = roomFilesDirPath(roomId);
    let createdRoomDir = false;
    try {
      await ensureTree(true);
      await ensurePrivateDirectory(filesDir, true);
      await ensurePrivateDirectory(targetDir, true);
      createdRoomDir = true;
      for (const snapshot of snapshots) {
        const destPath = fileSnapshotPath(roomId, snapshot.fileId);
        await assertSafeExistingTarget(destPath);
        await replacePrivateBinaryFile(destPath, snapshot.bytes);
      }
    } catch (cause) {
      if (createdRoomDir) {
        await NodeFSP.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readFileSnapshot(
    roomId: PavraFamilyRoomId,
    fileId: PavraFamilySharedFileId,
    expectedSha256: string,
  ): Promise<Uint8Array> {
    const targetPath = fileSnapshotPath(roomId, fileId);
    try {
      await ensureTree(false);
      await ensurePrivateDirectory(filesDir, false);
      await ensurePrivateDirectory(roomFilesDirPath(roomId), false);
      const bytes = await readPrivateBinaryFile(targetPath, PAVRA_FAMILY_SHARED_FILE_MAX_BYTES);
      const actualSha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      if (!timingSafeEqualUtf8(actualSha256, expectedSha256)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return bytes;
    } catch (cause) {
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function deleteRoomFiles(roomId: PavraFamilyRoomId): Promise<void> {
    const targetDir = roomFilesDirPath(roomId);
    try {
      const stat = await NodeFSP.lstat(targetDir);
      if (stat.isSymbolicLink()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      await NodeFSP.rm(targetDir, { recursive: true, force: true });
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function deleteRoomStorage(roomId: PavraFamilyRoomId): Promise<void> {
    const roomPath = roomFilePath(roomId);
    const workersRoomPath = roomWorkersFilePath(roomId);
    await deleteRoomFiles(roomId);
    try {
      const workersStat = await NodeFSP.lstat(workersRoomPath);
      if (workersStat.isSymbolicLink()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      await NodeFSP.rm(workersRoomPath, { force: true });
    } catch (cause) {
      if (!isMissingFileError(cause)) {
        if (isFamilyChatStoreError(cause)) throw cause;
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
    }
    try {
      const stat = await NodeFSP.lstat(roomPath);
      if (stat.isSymbolicLink()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      await NodeFSP.rm(roomPath, { force: true });
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function pruneOrphanedRoomWorkersFiles(liveRoomIds: ReadonlySet<string>): Promise<number> {
    let entries: string[];
    try {
      await ensureTree(false);
      await ensurePrivateDirectory(roomsDir, false);
      entries = await NodeFSP.readdir(roomsDir);
    } catch (cause) {
      if (isMissingFileError(cause)) return 0;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    let pruned = 0;
    for (const name of entries) {
      if (!name.endsWith(".workers.json")) continue;
      const roomId = name.slice(0, -".workers.json".length);
      if (!isUuid(roomId) || liveRoomIds.has(roomId)) continue;
      // Isolate per-file permission/symlink/unlink errors so one unsafe orphan file never aborts
      // startup reconciliation or skips `clearSilentReturnKeys` for other workers.
      try {
        await removePrivateFileIfExists(NodePath.join(roomsDir, name));
        pruned += 1;
      } catch {
        // Leave unsafe/foreign file untouched and continue pruning remaining orphans.
      }
    }
    return pruned;
  }

  async function reconcileOrphanedInvocationsWithDetails(
    coordinatorId: string,
    nowIso: string,
  ): Promise<{
    readonly count: number;
    readonly failedWorkerInvocations: ReadonlyArray<{
      readonly invocationId: string;
      readonly workerId: string;
      readonly requestId: string;
    }>;
    readonly recoveredCompletedWorkerDeliveries: ReadonlyArray<{
      readonly invocationId: string;
      readonly workerId: string;
      readonly requestId: string;
    }>;
    readonly pendingSilentReturnCleanupKeys: ReadonlyArray<StoredPendingSilentReturnCleanupKey>;
    readonly pendingAckRoomDeliveries: ReadonlyArray<StoredPendingSilentReturnCleanupKey>;
    readonly pendingRoomCancellations: ReadonlyArray<StoredPendingRoomCancellation>;
    readonly prunedOrphanWorkerFiles: number;
  }> {
    const rawWorkersIndex = await readWorkersIndex(coordinatorId);
    const index = await readIndex(coordinatorId);
    const liveRoomIds = new Set(index.rooms.map((room) => room.id));
    const roomLastSeqById = new Map(index.rooms.map((room) => [room.id, room.lastSeq]));
    const ownerManagedRoomIds = new Set(
      index.rooms
        .filter(
          (room) =>
            (room.kind === "group" || room.kind === "topic") &&
            room.participantIds.includes("owner"),
        )
        .map((room) => room.id),
    );

    const failedWorkerInvocations: Array<{
      readonly invocationId: string;
      readonly workerId: string;
      readonly requestId: string;
    }> = [];
    const recoveredCompletedWorkerDeliveries: Array<{
      readonly invocationId: string;
      readonly workerId: string;
      readonly requestId: string;
    }> = [];
    const newOrphanRoomCancellations: StoredPendingRoomCancellation[] = [];
    const seenFailedWorkerInvocations = new Set<string>();
    const recordFailedWorkerInvocation = (invocation: PavraFamilyInvocation) => {
      if (
        invocation.targetKind !== "worker" ||
        invocation.workerId === undefined ||
        seenFailedWorkerInvocations.has(invocation.id)
      ) {
        return;
      }
      seenFailedWorkerInvocations.add(invocation.id);
      failedWorkerInvocations.push({
        invocationId: invocation.id,
        workerId: invocation.workerId,
        requestId: `family-room-${invocation.id}`,
      });
    };

    let hasStaleWorkersIndex = false;
    if (rawWorkersIndex !== null) {
      for (const roomId of Object.keys(rawWorkersIndex.roomWorkers)) {
        if (!ownerManagedRoomIds.has(roomId)) {
          hasStaleWorkersIndex = true;
        }
      }
      for (const inv of rawWorkersIndex.workerInvocations) {
        if (!ownerManagedRoomIds.has(inv.roomId)) {
          hasStaleWorkersIndex = true;
          if (inv.status === "queued" || inv.status === "running") {
            recordFailedWorkerInvocation(inv);
          }
        }
      }
      if (rawWorkersIndex.ownerLastMessagePreviews !== undefined) {
        for (const [roomId, entry] of Object.entries(rawWorkersIndex.ownerLastMessagePreviews)) {
          if (!ownerManagedRoomIds.has(roomId) || roomLastSeqById.get(roomId) !== entry.seq) {
            hasStaleWorkersIndex = true;
          }
        }
      }
    }

    const roomWorkersDataCache = new Map<string, StoredFamilyChatRoomWorkersData | null>();
    const loadRoomWorkersCached = async (
      roomId: PavraFamilyRoomId,
    ): Promise<StoredFamilyChatRoomWorkersData | null> => {
      if (roomWorkersDataCache.has(roomId)) {
        return roomWorkersDataCache.get(roomId)!;
      }
      let loaded: StoredFamilyChatRoomWorkersData | null = null;
      try {
        loaded = await readRoomWorkersData(coordinatorId, roomId);
      } catch {
        loaded = null;
      }
      roomWorkersDataCache.set(roomId, loaded);
      return loaded;
    };

    const roomBaseDataCache = new Map<string, StoredFamilyChatRoomData | null>();
    const loadBaseRoomCached = async (
      roomId: PavraFamilyRoomId,
    ): Promise<StoredFamilyChatRoomData | null> => {
      if (roomBaseDataCache.has(roomId)) {
        return roomBaseDataCache.get(roomId)!;
      }
      let loaded: StoredFamilyChatRoomData | null = null;
      try {
        loaded = await readBaseRoomData(coordinatorId, roomId);
      } catch {
        loaded = null;
      }
      roomBaseDataCache.set(roomId, loaded);
      return loaded;
    };

    const repairBaseRoomNextSeqIfNeeded = async (
      roomId: PavraFamilyRoomId,
      workersData: StoredFamilyChatRoomWorkersData,
      matchedWorkerMsg: PavraFamilyMessage,
    ): Promise<boolean> => {
      const base = await loadBaseRoomCached(roomId);
      if (base === null) return false;
      const collidesWithBase = base.messages.some(
        (msg) => msg.id === matchedWorkerMsg.id || msg.seq === matchedWorkerMsg.seq,
      );
      if (collidesWithBase) return false;
      if (matchedWorkerMsg.seq >= base.nextSeq) {
        const maxSidecarSeq = workersData.workerMessages.reduce(
          (maxSeq, msg) => Math.max(maxSeq, msg.seq),
          matchedWorkerMsg.seq,
        );
        const repairedBase = {
          version: base.version,
          coordinatorId: base.coordinatorId,
          roomId: base.roomId,
          nextSeq: Math.max(base.nextSeq, maxSidecarSeq + 1),
          messages: base.messages,
          idempotencyIndex: base.idempotencyIndex,
        };
        if (!validateStoredRoomData(repairedBase, coordinatorId, roomId)) {
          return false;
        }
        const repairedRaw = encodeStoredRoomData(repairedBase);
        if (utf8Encoder.encode(repairedRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
          return false;
        }
        const targetPath = roomFilePath(roomId);
        await ensureTree(true);
        await ensurePrivateDirectory(roomsDir, true);
        await assertSafeExistingTarget(targetPath);
        await replacePrivateFile(targetPath, repairedRaw, { syncDir: true });
        roomBaseDataCache.set(roomId, repairedBase);
      }
      // Verify the recovered message is actually readable via merged `readRoomData` BEFORE
      // marking the invocation `completed`, updating `index.json`, or queueing delivery ack!
      const verified = await readRoomData(coordinatorId, roomId);
      return verified.messages.some(
        (msg) => msg.id === matchedWorkerMsg.id && msg.seq === matchedWorkerMsg.seq,
      );
    };

    const recoveredRoomMessageByRoomId = new Map<
      string,
      { readonly message: PavraFamilyMessage; readonly ownerText?: string | undefined }
    >();
    let reconciled = 0;
    const nextInvocations: PavraFamilyInvocation[] = [];
    for (const invocation of index.invocations) {
      if (invocation.status !== "queued" && invocation.status !== "running") {
        nextInvocations.push(invocation);
        continue;
      }
      reconciled += 1;
      if (
        invocation.targetKind === "worker" &&
        invocation.workerId !== undefined &&
        ownerManagedRoomIds.has(invocation.roomId)
      ) {
        const expectedRequestId = `family-room-${invocation.id}`;
        const expectedSendKey = taskKey("direct-send", invocation.workerId, expectedRequestId);
        const workersData = await loadRoomWorkersCached(invocation.roomId);
        const matchedWorkerMsg = workersData?.workerMessages.find((msg) => {
          const meta = workersData.workerMessageMetaById?.[msg.id];
          if (meta) {
            return (
              meta.invocationId === invocation.id ||
              meta.requestId === expectedRequestId ||
              meta.sendKey === expectedSendKey
            );
          }
          return (
            msg.invocationId === invocation.id &&
            msg.author.kind === "worker" &&
            msg.author.id === invocation.workerId
          );
        });
        if (matchedWorkerMsg && workersData !== null) {
          // Crash occurred after `<roomId>.workers.json` persisted the worker reply, possibly
          // BEFORE `<roomId>.json` (`base.nextSeq`) or `index.json` committed. Repair `<roomId>.json`
          // first and confirm visibility in merged `readRoomData` BEFORE marking completed / acking!
          let visibleAfterRepair = false;
          try {
            visibleAfterRepair = await repairBaseRoomNextSeqIfNeeded(
              invocation.roomId,
              workersData,
              matchedWorkerMsg,
            );
          } catch {
            visibleAfterRepair = false;
          }
          if (visibleAfterRepair) {
            recoveredCompletedWorkerDeliveries.push({
              invocationId: invocation.id,
              workerId: invocation.workerId,
              requestId: expectedRequestId,
            });
            const existingRecovered = recoveredRoomMessageByRoomId.get(invocation.roomId);
            if (!existingRecovered || matchedWorkerMsg.seq > existingRecovered.message.seq) {
              recoveredRoomMessageByRoomId.set(invocation.roomId, {
                message: matchedWorkerMsg,
                ownerText: workersData.ownerMessageTexts?.[matchedWorkerMsg.id],
              });
            }
            nextInvocations.push({
              ...invocation,
              status: "completed" as const,
              replyMessageId: matchedWorkerMsg.id,
              errorCode: null,
              updatedAt: matchedWorkerMsg.createdAt,
            });
            continue;
          }
        }
        // Member-triggered orphaned worker turns must be cancelled before silent-return cleanup.
        const baseForAuthor = await loadBaseRoomCached(invocation.roomId);
        const triggerMsg = baseForAuthor?.messages.find(
          (msg) => msg.id === invocation.triggerMessageId,
        );
        if (triggerMsg?.author.kind === "member") {
          newOrphanRoomCancellations.push({
            workerId: invocation.workerId,
            requestId: expectedRequestId,
            sendKey: expectedSendKey,
            roomId: invocation.roomId,
            invocationId: invocation.id,
            triggerAuthorKind: "member",
            triggerAuthorId: triggerMsg.author.id,
            reason: "orphan_reconcile",
            createdAt: nowIso,
          });
        }
      }
      recordFailedWorkerInvocation(invocation);
      nextInvocations.push({
        ...invocation,
        status: "failed" as const,
        errorCode: "unavailable" as const,
        updatedAt: nowIso,
      });
    }

    let repairedRoomMetadata = false;
    const nextRooms = index.rooms.map((room) => {
      const recovered = recoveredRoomMessageByRoomId.get(room.id);
      if (!recovered) return room;
      const { message: recoveredMsg, ownerText } = recovered;
      if (recoveredMsg.seq <= room.lastSeq && room.lastMessagePreview !== null) {
        return room;
      }
      repairedRoomMetadata = true;
      const memberSafePreview = formatMessagePreview(
        sanitizeAndRedactFamilyWorkerReply(recoveredMsg.text) ?? "[redacted]",
      );
      const hasFamilyMembers = room.participantIds.some((id) => id !== "owner");
      const ownerPreview = !hasFamilyMembers
        ? formatMessagePreview(ownerText ?? recoveredMsg.text)
        : null;
      const { ownerLastMessagePreview: _oldOwnerPreview, ...roomRest } = room;
      const nextActivityAt =
        Date.parse(recoveredMsg.createdAt) >= Date.parse(room.lastActivityAt)
          ? recoveredMsg.createdAt
          : room.lastActivityAt;
      return {
        ...roomRest,
        lastSeq: Math.max(room.lastSeq, recoveredMsg.seq),
        lastActivityAt: nextActivityAt,
        lastMessagePreview: memberSafePreview,
        ...(ownerPreview !== null && ownerPreview !== memberSafePreview
          ? { ownerLastMessagePreview: ownerPreview }
          : {}),
      };
    });

    const recoveredKeySet = new Set(
      recoveredCompletedWorkerDeliveries.map((entry) => `${entry.workerId}:${entry.requestId}`),
    );
    const existingPendingCleanup = (index.pendingSilentReturnCleanupKeys ?? []).filter(
      (entry) => !recoveredKeySet.has(`${entry.workerId}:${entry.requestId}`),
    );
    const boundedPendingCleanupKeys = appendPendingSilentReturnCleanupKeys(
      existingPendingCleanup,
      failedWorkerInvocations.map(({ workerId, requestId }) => ({ workerId, requestId })),
    );
    const boundedPendingAckDeliveries = appendPendingSilentReturnCleanupKeys(
      index.pendingAckRoomDeliveries,
      recoveredCompletedWorkerDeliveries.map(({ workerId, requestId }) => ({
        workerId,
        requestId,
      })),
    );
    const existingPendingCancellations = (index.pendingRoomCancellations ?? []).filter(
      (entry) => !recoveredKeySet.has(`${entry.workerId}:${entry.requestId}`),
    );
    const mergedPendingRoomCancellations = appendPendingRoomCancellations(
      existingPendingCancellations,
      newOrphanRoomCancellations,
    );
    const pendingCleanupChanged =
      boundedPendingCleanupKeys.length !== (index.pendingSilentReturnCleanupKeys?.length ?? 0);
    const pendingAckChanged =
      boundedPendingAckDeliveries.length !== (index.pendingAckRoomDeliveries?.length ?? 0);
    const pendingCancelsChanged =
      mergedPendingRoomCancellations.length !== (index.pendingRoomCancellations?.length ?? 0);

    if (
      reconciled > 0 ||
      hasStaleWorkersIndex ||
      repairedRoomMetadata ||
      pendingCleanupChanged ||
      pendingAckChanged ||
      pendingCancelsChanged
    ) {
      const {
        pendingSilentReturnCleanupKeys: _oldPending,
        pendingAckRoomDeliveries: _oldAck,
        pendingRoomCancellations: _oldCancels,
        ...indexRest
      } = index;
      await writeIndex(coordinatorId, {
        ...indexRest,
        rooms: nextRooms,
        invocations: nextInvocations,
        ...(boundedPendingCleanupKeys.length > 0
          ? { pendingSilentReturnCleanupKeys: boundedPendingCleanupKeys }
          : {}),
        ...(boundedPendingAckDeliveries.length > 0
          ? { pendingAckRoomDeliveries: boundedPendingAckDeliveries }
          : {}),
        ...(mergedPendingRoomCancellations.length > 0
          ? { pendingRoomCancellations: mergedPendingRoomCancellations }
          : {}),
      });
    }
    let prunedOrphanWorkerFiles = 0;
    try {
      prunedOrphanWorkerFiles = await pruneOrphanedRoomWorkersFiles(liveRoomIds);
    } catch {
      // Never let orphan file cleanup errors abort returning pending cleanup keys.
    }
    return {
      count: reconciled,
      failedWorkerInvocations,
      recoveredCompletedWorkerDeliveries,
      pendingSilentReturnCleanupKeys: boundedPendingCleanupKeys,
      pendingAckRoomDeliveries: boundedPendingAckDeliveries,
      pendingRoomCancellations: mergedPendingRoomCancellations,
      prunedOrphanWorkerFiles,
    };
  }

  async function acknowledgePendingRoomCancellations(
    coordinatorId: string,
    confirmedKeys: ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>,
  ): Promise<void> {
    if (confirmedKeys.length === 0) return;
    const confirmedSet = new Set(
      confirmedKeys.map((entry) => `${entry.workerId}:${entry.requestId}`),
    );
    const index = await readIndex(coordinatorId);
    const existing = index.pendingRoomCancellations;
    if (!existing || existing.length === 0) return;
    const remaining = existing.filter(
      (entry) => !confirmedSet.has(`${entry.workerId}:${entry.requestId}`),
    );
    if (remaining.length === existing.length) return;
    const { pendingRoomCancellations: _oldCancels, ...indexRest } = index;
    await writeIndex(coordinatorId, {
      ...indexRest,
      ...(remaining.length > 0 ? { pendingRoomCancellations: remaining } : {}),
    });
  }

  async function acknowledgeSilentReturnCleanupKeys(
    coordinatorId: string,
    clearedKeys: ReadonlyArray<StoredPendingSilentReturnCleanupKey>,
  ): Promise<void> {
    if (clearedKeys.length === 0) return;
    const clearedSet = new Set(clearedKeys.map((entry) => `${entry.workerId}:${entry.requestId}`));
    const index = await readIndex(coordinatorId);
    const existing = index.pendingSilentReturnCleanupKeys;
    if (!existing || existing.length === 0) return;
    const remaining = existing.filter(
      (entry) => !clearedSet.has(`${entry.workerId}:${entry.requestId}`),
    );
    if (remaining.length === existing.length) return;
    const { pendingSilentReturnCleanupKeys: _oldPending, ...indexRest } = index;
    await writeIndex(coordinatorId, {
      ...indexRest,
      ...(remaining.length > 0 ? { pendingSilentReturnCleanupKeys: remaining } : {}),
    });
  }

  async function acknowledgePendingRoomDeliveryAcks(
    coordinatorId: string,
    ackedKeys: ReadonlyArray<StoredPendingSilentReturnCleanupKey>,
  ): Promise<void> {
    if (ackedKeys.length === 0) return;
    const ackedSet = new Set(ackedKeys.map((entry) => `${entry.workerId}:${entry.requestId}`));
    const index = await readIndex(coordinatorId);
    const existing = index.pendingAckRoomDeliveries;
    if (!existing || existing.length === 0) return;
    const remaining = existing.filter(
      (entry) => !ackedSet.has(`${entry.workerId}:${entry.requestId}`),
    );
    if (remaining.length === existing.length) return;
    const { pendingAckRoomDeliveries: _oldAck, ...indexRest } = index;
    await writeIndex(coordinatorId, {
      ...indexRest,
      ...(remaining.length > 0 ? { pendingAckRoomDeliveries: remaining } : {}),
    });
  }

  async function reconcileOrphanedInvocations(
    coordinatorId: string,
    nowIso: string,
  ): Promise<number> {
    const result = await reconcileOrphanedInvocationsWithDetails(coordinatorId, nowIso);
    return result.count;
  }

  return {
    rootDir,
    indexPath,
    workersIndexPath,
    roomsDir,
    filesDir,
    roomWorkersFilePath,
    readIndex,
    writeIndex,
    readRoomData,
    writeRoomData,
    totalStoredFileBytes,
    writeFileSnapshotsAtomic,
    readFileSnapshot,
    deleteRoomFiles,
    deleteRoomStorage,
    pruneOrphanedRoomWorkersFiles,
    reconcileOrphanedInvocations,
    reconcileOrphanedInvocationsWithDetails,
    acknowledgeSilentReturnCleanupKeys,
    acknowledgePendingRoomDeliveryAcks,
    acknowledgePendingRoomCancellations,
  };
}

export type { StoredIdempotencyEntry };
