// oxlint-disable effecttsgo/node-builtin-import -- Family chat files live under private 0700/0600 directories using O_NOFOLLOW and atomic renames.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import {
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
} from "@t3tools/contracts/pavraFamilyChat";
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
  sanitizeAndRedactHistoricalFamilyAssistantReply,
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

export function canonicalContentDigest(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function isCanonicalMemberSafeMessage(
  roomData: Pick<StoredFamilyChatRoomData, "canonicalMemberSafeMessageDigests">,
  message: Pick<PavraFamilyMessage, "id" | "text">,
): boolean {
  const expected = roomData.canonicalMemberSafeMessageDigests?.[message.id];
  return expected !== undefined && expected === canonicalContentDigest(message.text);
}

export function pendingRecoveryEntryKey(entry: {
  readonly workerId: string;
  readonly requestId: string;
}): string {
  return `${entry.workerId}:${entry.requestId}`;
}

export function buildRepairedRoomFromMessage(
  room: StoredFamilyChatRoom,
  latestMsg: PavraFamilyMessage,
  options: {
    readonly ownerText?: string | undefined;
    readonly isCanonical?: boolean | undefined;
  },
): StoredFamilyChatRoom | null {
  const isNewerSeq = latestMsg.seq > room.lastSeq;
  const missingPreviewAtCurrentSeq =
    latestMsg.seq === room.lastSeq && room.lastMessagePreview === null;
  const newerActivityAtCurrentSeq =
    latestMsg.seq === room.lastSeq &&
    Date.parse(latestMsg.createdAt) > Date.parse(room.lastActivityAt);
  if (!isNewerSeq && !missingPreviewAtCurrentSeq && !newerActivityAtCurrentSeq) {
    return null;
  }
  const isAiMessage = latestMsg.author.kind === "worker" || latestMsg.author.kind === "pavra";
  const memberSafePreview = isAiMessage
    ? formatMessagePreview(
        (options.isCanonical === true
          ? sanitizeAndRedactFamilyWorkerReply(latestMsg.text)
          : sanitizeAndRedactHistoricalFamilyAssistantReply(latestMsg.text)) ?? "[redacted]",
      )
    : formatMessagePreview(latestMsg.text);
  const hasFamilyMembers = room.participantIds.some((id) => id !== "owner");
  const ownerPreview =
    isAiMessage && !hasFamilyMembers
      ? formatMessagePreview(options.ownerText ?? latestMsg.text)
      : null;
  const { ownerLastMessagePreview: _oldOwnerPreview, ...roomRest } = room;
  const nextActivityAt =
    Date.parse(latestMsg.createdAt) >= Date.parse(room.lastActivityAt)
      ? latestMsg.createdAt
      : room.lastActivityAt;
  return {
    ...roomRest,
    lastSeq: Math.max(room.lastSeq, latestMsg.seq),
    lastActivityAt: nextActivityAt,
    lastMessagePreview: memberSafePreview,
    ...(memberSafePreview !== null ? { hasCanonicalPreview: true } : {}),
    ...(ownerPreview !== null && ownerPreview !== memberSafePreview
      ? { ownerLastMessagePreview: ownerPreview }
      : {}),
  };
}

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
  // True when `lastMessagePreview` was digest-verified against `canonicalPreviewByRoomId` in
  // `workers-index.json` at the current `lastSeq` (never written to `index.json`).
  hasCanonicalPreview: Schema.optionalKey(Schema.Boolean),
});
export type StoredFamilyChatRoom = typeof StoredFamilyChatRoomSchema.Type;

export const StoredWorkerInvocationMetaSchema = Schema.Struct({
  triggerAuthorKind: Schema.optionalKey(Schema.Literals(["owner", "member"])),
  triggerMemberId: Schema.optionalKey(uuid),
});
export type StoredWorkerInvocationMeta = typeof StoredWorkerInvocationMetaSchema.Type;

export const StoredOwnerMessagePreviewEntrySchema = Schema.Struct({
  seq: NonNegativeInt,
  preview: PavraFamilyMessagePreview,
});
export type StoredOwnerMessagePreviewEntry = typeof StoredOwnerMessagePreviewEntrySchema.Type;

export const StoredCanonicalPreviewEntrySchema = Schema.Struct({
  seq: NonNegativeInt,
  digest: hex64,
});
export type StoredCanonicalPreviewEntry = typeof StoredCanonicalPreviewEntrySchema.Type;

export const StoredPendingSilentReturnCleanupKeySchema = Schema.Struct({
  workerId: hex64,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
});
export type StoredPendingSilentReturnCleanupKey =
  typeof StoredPendingSilentReturnCleanupKeySchema.Type;

export const StoredPendingAckRoomDeliverySchema = Schema.Struct({
  workerId: hex64,
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150)),
  // Originating room and persisted reply coordinates so pending ack verification can prove
  // merged visibility, genuine room deletion, or specific-sequence retention ageing even if the
  // owner leaves a still-live group or older history is pruned. Optional only for decoding legacy
  // pre-upgrade entries (which are never retired when verification is inconclusive).
  roomId: Schema.optionalKey(PavraFamilyRoomId),
  replyMessageId: Schema.optionalKey(PavraFamilyMessageId),
  replySeq: Schema.optionalKey(PositiveInt),
});
export type StoredPendingAckRoomDelivery = typeof StoredPendingAckRoomDeliverySchema.Type;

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
 * Merges pending room delivery acknowledgement records without EVER silently evicting unresolved
 * entries. Upgrades any existing legacy entry when an addition supplies originating room/reply
 * metadata.
 */
export function appendPendingAckRoomDeliveries(
  existing: ReadonlyArray<StoredPendingAckRoomDelivery> | undefined,
  additions: ReadonlyArray<StoredPendingAckRoomDelivery>,
): readonly StoredPendingAckRoomDelivery[] {
  const byKey = new Map<string, number>();
  const merged: StoredPendingAckRoomDelivery[] = [];
  const mergeEntry = (entry: StoredPendingAckRoomDelivery) => {
    const key = `${entry.workerId}:${entry.requestId}`;
    const existingIndex = byKey.get(key);
    if (existingIndex === undefined) {
      byKey.set(key, merged.length);
      merged.push(entry);
      return;
    }
    const prev = merged[existingIndex]!;
    const roomId = prev.roomId ?? entry.roomId;
    const replyMessageId = prev.replyMessageId ?? entry.replyMessageId;
    const replySeq = prev.replySeq ?? entry.replySeq;
    if (
      roomId !== prev.roomId ||
      replyMessageId !== prev.replyMessageId ||
      replySeq !== prev.replySeq
    ) {
      merged[existingIndex] = {
        workerId: prev.workerId,
        requestId: prev.requestId,
        ...(roomId !== undefined ? { roomId } : {}),
        ...(replyMessageId !== undefined ? { replyMessageId } : {}),
        ...(replySeq !== undefined ? { replySeq } : {}),
      };
    }
  };
  for (const entry of existing ?? []) {
    mergeEntry(entry);
  }
  for (const entry of additions) {
    mergeEntry(entry);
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
  workerInvocationMetaById: Schema.optionalKey(
    Schema.Record(PavraFamilyInvocationId, StoredWorkerInvocationMetaSchema),
  ),
  ownerLastMessagePreviews: Schema.optionalKey(
    Schema.Record(PavraFamilyRoomId, StoredOwnerMessagePreviewEntrySchema),
  ),
  canonicalPreviewByRoomId: Schema.optionalKey(
    Schema.Record(PavraFamilyRoomId, StoredCanonicalPreviewEntrySchema),
  ),
  // Legacy untrusted bare-seq provenance field decoded only for backwards compatibility and
  // ignored on read (never written).
  canonicalPreviewSeqByRoomId: Schema.optionalKey(Schema.Record(PavraFamilyRoomId, NonNegativeInt)),
  pendingSilentReturnCleanupKeys: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingAckRoomDeliveries: Schema.optionalKey(Schema.Array(StoredPendingAckRoomDeliverySchema)),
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
  workerInvocationMetaById: Schema.optionalKey(
    Schema.Record(PavraFamilyInvocationId, StoredWorkerInvocationMetaSchema),
  ),
  pendingSilentReturnCleanupKeys: Schema.optionalKey(
    Schema.Array(StoredPendingSilentReturnCleanupKeySchema),
  ),
  pendingAckRoomDeliveries: Schema.optionalKey(Schema.Array(StoredPendingAckRoomDeliverySchema)),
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
  // Digest-verified canonical Phase-2 / migrated member-safe `@Pavra` and worker message digests
  // (`messageId -> sha256(safePersistedText)`) hydrated from sibling `<roomId>.workers.json`.
  // NEVER written to `<roomId>.json`.
  canonicalMemberSafeMessageDigests: Schema.optionalKey(Schema.Record(PavraFamilyMessageId, hex64)),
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
  canonicalMemberSafeMessageDigests: Schema.optionalKey(Schema.Record(PavraFamilyMessageId, hex64)),
  // Legacy untrusted bare-ID provenance field decoded only for backwards compatibility and
  // ignored on read (never written).
  canonicalMemberSafeMessageIds: Schema.optionalKey(Schema.Array(PavraFamilyMessageId)),
});
export type StoredFamilyChatRoomWorkersData = typeof StoredFamilyChatRoomWorkersDataSchema.Type;

export type WorkerInvocationTriggerAuthor =
  | { readonly kind: "owner" }
  | { readonly kind: "member"; readonly memberId?: string | undefined }
  | { readonly kind: "unknown" };

/**
 * Resolves worker invocation trigger authorship preferring persisted provenance metadata in
 * `workers-index.json`, falling back to retained messages / protected idempotency entries only
 * for legacy invocations lacking persisted `triggerAuthorKind`. Returns `{ kind: "unknown" }`
 * when provenance cannot be established so revocation/recovery can fail closed conservatively.
 */
export function resolveWorkerInvocationTriggerAuthor(input: {
  readonly invocation: Pick<PavraFamilyInvocation, "id" | "triggerMessageId">;
  readonly meta?: StoredWorkerInvocationMeta | undefined;
  readonly roomData?: StoredFamilyChatRoomData | null | undefined;
  readonly activeEntry?:
    | {
        readonly triggerAuthorKind?: "owner" | "member" | undefined;
        readonly triggerAuthorId?: PavraFamilyHumanActorId | undefined;
      }
    | undefined;
}): WorkerInvocationTriggerAuthor {
  if (input.meta?.triggerAuthorKind === "owner") {
    return { kind: "owner" };
  }
  if (input.meta?.triggerAuthorKind === "member") {
    return {
      kind: "member",
      ...(input.meta.triggerMemberId !== undefined ? { memberId: input.meta.triggerMemberId } : {}),
    };
  }
  const triggerMsg = input.roomData?.messages.find(
    (msg) => msg.id === input.invocation.triggerMessageId,
  );
  if (triggerMsg) {
    if (triggerMsg.author.kind === "owner") return { kind: "owner" };
    if (triggerMsg.author.kind === "member") {
      return { kind: "member", memberId: triggerMsg.author.id };
    }
  }
  const idemEntry = input.roomData?.idempotencyIndex.find(
    (entry) =>
      entry.messageId === input.invocation.triggerMessageId ||
      entry.invocationId === input.invocation.id,
  );
  if (idemEntry) {
    const sep = idemEntry.key.indexOf(":");
    if (sep > 0) {
      const actorPrefix = idemEntry.key.slice(0, sep);
      if (actorPrefix === "owner") return { kind: "owner" };
      if (isUuid(actorPrefix)) {
        return { kind: "member", memberId: actorPrefix };
      }
    }
  }
  if (input.activeEntry?.triggerAuthorKind === "owner") {
    return { kind: "owner" };
  }
  if (input.activeEntry?.triggerAuthorKind === "member") {
    return {
      kind: "member",
      ...(input.activeEntry.triggerAuthorId !== undefined &&
      input.activeEntry.triggerAuthorId !== "owner"
        ? { memberId: input.activeEntry.triggerAuthorId }
        : {}),
    };
  }
  return { kind: "unknown" };
}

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
  if (data.workerInvocationMetaById !== undefined) {
    for (const invocationId of Object.keys(data.workerInvocationMetaById)) {
      if (!isUuid(invocationId)) return false;
    }
  }
  if (data.ownerLastMessagePreviews !== undefined) {
    for (const roomId of Object.keys(data.ownerLastMessagePreviews)) {
      if (!isUuid(roomId)) return false;
    }
  }
  if (data.canonicalPreviewByRoomId !== undefined) {
    for (const roomId of Object.keys(data.canonicalPreviewByRoomId)) {
      if (!isUuid(roomId)) return false;
    }
  }
  if (data.canonicalPreviewSeqByRoomId !== undefined) {
    for (const roomId of Object.keys(data.canonicalPreviewSeqByRoomId)) {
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
  if (data.canonicalMemberSafeMessageDigests !== undefined) {
    const digestKeys = Object.keys(data.canonicalMemberSafeMessageDigests);
    if (digestKeys.length > PAVRA_FAMILY_ROOM_MESSAGES_MAX) return false;
    for (const messageId of digestKeys) {
      if (!isUuid(messageId)) return false;
    }
  }
  if (data.canonicalMemberSafeMessageIds !== undefined) {
    if (data.canonicalMemberSafeMessageIds.length > PAVRA_FAMILY_ROOM_MESSAGES_MAX) return false;
    for (const messageId of data.canonicalMemberSafeMessageIds) {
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

  async function hasAnyPersistedRecoveryOrRoomState(): Promise<boolean> {
    try {
      await NodeFSP.lstat(workersIndexPath);
      return true;
    } catch (cause) {
      if (!isMissingFileError(cause)) {
        return true;
      }
    }
    try {
      const entries = await NodeFSP.readdir(roomsDir);
      if (entries.length > 0) {
        return true;
      }
    } catch (cause) {
      if (!isMissingFileError(cause)) {
        return true;
      }
    }
    return false;
  }

  async function readBaseIndexIfExists(
    coordinatorId: string,
  ): Promise<StoredFamilyChatIndex | null> {
    try {
      await ensureTree(false);
      const raw = await readPrivateFile(indexPath, {
        maxBytes: MAX_INDEX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > MAX_INDEX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const base = decodeStoredBaseIndex(raw);
      if (!validateStoredIndex(base, coordinatorId)) {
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

  async function readIndex(coordinatorId: string): Promise<StoredFamilyChatIndex> {
    const existingBase = await readBaseIndexIfExists(coordinatorId);
    if (existingBase === null) {
      // Fail closed when `index.json` is missing while `workers-index.json` or room files exist on
      // disk, so recovery never mistakes a missing index for a fresh/empty store.
      if (await hasAnyPersistedRecoveryOrRoomState()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return defaultStoredFamilyChatIndex(coordinatorId);
    }
    const base = existingBase;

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
      const canonicalPreviewEntry = workersIndex.canonicalPreviewByRoomId?.[room.id];
      const hasCanonicalPreview =
        room.lastMessagePreview !== null &&
        canonicalPreviewEntry !== undefined &&
        canonicalPreviewEntry.seq === room.lastSeq &&
        canonicalPreviewEntry.digest === canonicalContentDigest(room.lastMessagePreview);
      if (
        (attached === undefined || attached.length === 0) &&
        ownerPreview === undefined &&
        !hasCanonicalPreview
      ) {
        return room;
      }
      return {
        ...room,
        ...(attached !== undefined && attached.length > 0 ? { workers: attached } : {}),
        ...(ownerPreview !== undefined ? { ownerLastMessagePreview: ownerPreview } : {}),
        ...(hasCanonicalPreview ? { hasCanonicalPreview: true } : {}),
      };
    });
    const seenInvocationIds = new Set(base.invocations.map((inv) => inv.id));
    const mergedInvocations: PavraFamilyInvocation[] = [...base.invocations];
    const keptWorkerInvocationIds = new Set<string>();
    for (const inv of workersIndex.workerInvocations) {
      if (!ownerManagedRoomIds.has(inv.roomId) || seenInvocationIds.has(inv.id)) continue;
      seenInvocationIds.add(inv.id);
      keptWorkerInvocationIds.add(inv.id);
      mergedInvocations.push(inv);
    }

    const hydratedWorkerInvocationMetaById: Record<string, StoredWorkerInvocationMeta> = {};
    if (workersIndex.workerInvocationMetaById !== undefined) {
      for (const [invId, meta] of Object.entries(workersIndex.workerInvocationMetaById)) {
        if (keptWorkerInvocationIds.has(invId)) {
          hydratedWorkerInvocationMetaById[invId] = meta;
        }
      }
    }

    const pendingCleanupKeys = workersIndex.pendingSilentReturnCleanupKeys;
    const pendingAckDeliveries = workersIndex.pendingAckRoomDeliveries;
    const pendingRoomCancellations = workersIndex.pendingRoomCancellations;
    const merged: StoredFamilyChatIndex = {
      ...base,
      rooms: mergedRooms,
      invocations: mergedInvocations,
      ...(Object.keys(hydratedWorkerInvocationMetaById).length > 0
        ? { workerInvocationMetaById: hydratedWorkerInvocationMetaById }
        : {}),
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
    const prunedInvocations = pruneStoredInvocations(data.invocations);
    const survivingWorkerInvIds = new Set(
      prunedInvocations.filter((inv) => inv.targetKind === "worker").map((inv) => inv.id),
    );
    const filteredWorkerInvocationMetaById: Record<string, StoredWorkerInvocationMeta> = {};
    if (data.workerInvocationMetaById !== undefined) {
      for (const [invId, meta] of Object.entries(data.workerInvocationMetaById)) {
        if (survivingWorkerInvIds.has(invId)) {
          filteredWorkerInvocationMetaById[invId] = meta;
        }
      }
    }
    const { workerInvocationMetaById: _rawMeta, ...dataWithoutMeta } = data;
    const normalized: StoredFamilyChatIndex = {
      ...dataWithoutMeta,
      invocations: prunedInvocations,
      ...(Object.keys(filteredWorkerInvocationMetaById).length > 0
        ? { workerInvocationMetaById: filteredWorkerInvocationMetaById }
        : {}),
    };
    if (!validateStoredIndex(normalized, coordinatorId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }

    // Split into strict 2.12.0-compatible `index.json` + private sibling `workers-index.json`.
    const roomWorkers: Record<string, readonly PavraFamilyRoomWorker[]> = {};
    const ownerLastMessagePreviews: Record<string, StoredOwnerMessagePreviewEntry> = {};
    const canonicalPreviewByRoomId: Record<string, StoredCanonicalPreviewEntry> = {};
    const baseRooms = normalized.rooms.map((room) => {
      const { workers, ownerLastMessagePreview, hasCanonicalPreview, ...baseRoom } = room;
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
      if (hasCanonicalPreview === true && baseRoom.lastMessagePreview !== null) {
        canonicalPreviewByRoomId[room.id] = {
          seq: room.lastSeq,
          digest: canonicalContentDigest(baseRoom.lastMessagePreview),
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
    const hasCanonicalPreviews = Object.keys(canonicalPreviewByRoomId).length > 0;
    const hasWorkerInvocationMeta = Object.keys(filteredWorkerInvocationMetaById).length > 0;
    const hasWorkersState =
      Object.keys(roomWorkers).length > 0 ||
      workerInvocations.length > 0 ||
      hasWorkerInvocationMeta ||
      hasOwnerPreviews ||
      hasCanonicalPreviews ||
      pendingCleanupKeys.length > 0 ||
      pendingAckDeliveries.length > 0 ||
      pendingRoomCancellations.length > 0;
    const workersRaw = hasWorkersState
      ? encodeStoredWorkersIndex({
          version: 1,
          coordinatorId,
          roomWorkers,
          workerInvocations,
          ...(hasWorkerInvocationMeta
            ? { workerInvocationMetaById: filteredWorkerInvocationMetaById }
            : {}),
          ...(hasOwnerPreviews ? { ownerLastMessagePreviews } : {}),
          ...(hasCanonicalPreviews ? { canonicalPreviewByRoomId } : {}),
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

    const retainedAiById = new Map<string, PavraFamilyMessage>();
    for (const msg of mergedMessages) {
      if (msg.author.kind === "pavra" || msg.author.kind === "worker") {
        retainedAiById.set(msg.id, msg);
      }
    }
    const hydratedOwnerTexts: Record<string, string> = {};
    if (workersData.ownerMessageTexts !== undefined) {
      for (const [messageId, ownerText] of Object.entries(workersData.ownerMessageTexts)) {
        if (retainedAiById.has(messageId)) {
          hydratedOwnerTexts[messageId] = ownerText;
        }
      }
    }
    // Only trust digest-verified canonical provenance; ignore older untrusted bare ID lists.
    const hydratedCanonicalDigests: Record<string, string> = {};
    if (workersData.canonicalMemberSafeMessageDigests !== undefined) {
      for (const [messageId, storedDigest] of Object.entries(
        workersData.canonicalMemberSafeMessageDigests,
      )) {
        const msg = retainedAiById.get(messageId);
        if (msg !== undefined && canonicalContentDigest(msg.text) === storedDigest) {
          hydratedCanonicalDigests[messageId] = storedDigest;
        }
      }
    }

    const merged: StoredFamilyChatRoomData = {
      ...base,
      messages: mergedMessages,
      ...(Object.keys(hydratedOwnerTexts).length > 0
        ? { ownerMessageTexts: hydratedOwnerTexts }
        : {}),
      ...(Object.keys(hydratedCanonicalDigests).length > 0
        ? { canonicalMemberSafeMessageDigests: hydratedCanonicalDigests }
        : {}),
    };
    if (!validateStoredRoomData(merged, coordinatorId, roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return merged;
  }

  /**
   * Durably repairs `<roomId>.json`'s `nextSeq` if `<roomId>.workers.json` holds recoverable
   * worker messages at `seq >= base.nextSeq` (from an earlier split-write crash/failure), and
   * fails with `unavailable` if repair cannot complete so subsequent room mutations cannot
   * allocate a colliding sequence or rewrite the sidecar without the recoverable reply.
   */
  async function repairOutstandingSidecarNextSeq(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<void> {
    const workersData = await readRoomWorkersData(coordinatorId, roomId);
    if (workersData === null || workersData.workerMessages.length === 0) return;
    const base = await readBaseRoomData(coordinatorId, roomId);
    if (base === null) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    const baseIds = new Set(base.messages.map((msg) => msg.id));
    const baseSeqs = new Set(base.messages.map((msg) => msg.seq));
    let maxSidecarSeq = base.nextSeq - 1;
    for (const msg of workersData.workerMessages) {
      if (baseIds.has(msg.id) || baseSeqs.has(msg.seq)) continue;
      if (msg.seq > maxSidecarSeq) {
        maxSidecarSeq = msg.seq;
      }
    }
    if (maxSidecarSeq < base.nextSeq) return;
    const repairedBase = {
      version: base.version,
      coordinatorId: base.coordinatorId,
      roomId: base.roomId,
      nextSeq: Math.max(base.nextSeq, maxSidecarSeq + 1),
      messages: base.messages,
      idempotencyIndex: base.idempotencyIndex,
    };
    if (!validateStoredRoomData(repairedBase, coordinatorId, roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    const repairedRaw = encodeStoredRoomData(repairedBase);
    if (utf8Encoder.encode(repairedRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }
    try {
      const targetPath = roomFilePath(roomId);
      await ensureTree(true);
      await ensurePrivateDirectory(roomsDir, true);
      await assertSafeExistingTarget(targetPath);
      await replacePrivateFile(targetPath, repairedRaw, { syncDir: true });
    } catch (cause) {
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readRoomDataForMutation(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<StoredFamilyChatRoomData> {
    await repairOutstandingSidecarNextSeq(coordinatorId, roomId);
    return await readRoomData(coordinatorId, roomId);
  }

  async function writeRoomData(
    coordinatorId: string,
    data: StoredFamilyChatRoomData,
    activeTriggerMessageIds: ReadonlySet<string> = new Set(),
  ): Promise<StoredFamilyChatRoomData> {
    // Defense-in-depth: refuse to overwrite recoverable sidecar worker replies sitting at
    // `seq >= onDiskBase.nextSeq` (or orphaned without a base file) unless already merged into
    // `data.messages`.
    const existingWorkers = await readRoomWorkersData(coordinatorId, data.roomId);
    if (existingWorkers !== null && existingWorkers.workerMessages.length > 0) {
      const existingBase = await readBaseRoomData(coordinatorId, data.roomId);
      const incomingIds = new Set(data.messages.map((msg) => msg.id));
      if (existingBase === null) {
        if (existingWorkers.workerMessages.some((msg) => !incomingIds.has(msg.id))) {
          throw new FamilyChatStoreError({ reason: "unavailable" });
        }
      } else {
        const existingBaseIds = new Set(existingBase.messages.map((msg) => msg.id));
        const existingBaseSeqs = new Set(existingBase.messages.map((msg) => msg.seq));
        const hasUnmergedSidecarReply = existingWorkers.workerMessages.some(
          (msg) =>
            msg.seq >= existingBase.nextSeq &&
            !existingBaseIds.has(msg.id) &&
            !existingBaseSeqs.has(msg.seq) &&
            !incomingIds.has(msg.id),
        );
        if (hasUnmergedSidecarReply) {
          throw new FamilyChatStoreError({ reason: "unavailable" });
        }
      }
    }
    const targetPath = roomFilePath(data.roomId);
    const workersTargetPath = roomWorkersFilePath(data.roomId);
    const {
      ownerMessageTexts: rawOwnerMessageTexts,
      canonicalMemberSafeMessageDigests: rawCanonicalDigests,
      ...basePrunableInput
    } = data;
    const pruned = pruneStoredRoomData(basePrunableInput, activeTriggerMessageIds);
    if (!validateStoredRoomData(pruned, coordinatorId, data.roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }

    // Split worker-authored messages, worker mentions, owner-only unredacted `@Pavra` texts,
    // digest-verified canonical member-safe provenance, and worker invocation metadata into sibling
    // `rooms/<roomId>.workers.json` so `rooms/<roomId>.json` stays 100% strictly 2.12.0
    // rollback-compatible and member-safe.
    const baseMessages: PavraFamilyMessage[] = [];
    const workerMessages: PavraFamilyMessage[] = [];
    const workerMentionsByMessageId: Record<string, readonly PavraFamilyMention[]> = {};
    const ownerMessageTexts: Record<string, string> = {};
    const workerMessageMetaById: Record<string, StoredWorkerMessageMeta> = {};
    const canonicalMemberSafeMessageDigests: Record<string, string> = {};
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
        const safeDigest = canonicalContentDigest(memberSafeText);
        if (rawCanonicalDigests?.[message.id] === safeDigest) {
          canonicalMemberSafeMessageDigests[message.id] = safeDigest;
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
        const safeDigest = canonicalContentDigest(memberSafeText);
        if (rawCanonicalDigests?.[message.id] === safeDigest) {
          canonicalMemberSafeMessageDigests[message.id] = safeDigest;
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
    const hasCanonicalDigests = Object.keys(canonicalMemberSafeMessageDigests).length > 0;
    const hasWorkersData =
      workerMessages.length > 0 ||
      Object.keys(workerMentionsByMessageId).length > 0 ||
      hasOwnerMessageTexts ||
      hasWorkerMessageMeta ||
      hasCanonicalDigests;
    const workersRaw = hasWorkersData
      ? encodeStoredRoomWorkersData({
          version: 1,
          coordinatorId,
          roomId: data.roomId,
          workerMessages,
          workerMentionsByMessageId,
          ...(hasOwnerMessageTexts ? { ownerMessageTexts } : {}),
          ...(hasWorkerMessageMeta ? { workerMessageMetaById } : {}),
          ...(hasCanonicalDigests ? { canonicalMemberSafeMessageDigests } : {}),
        })
      : null;
    if (
      workersRaw !== null &&
      utf8Encoder.encode(workersRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES
    ) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }

    try {
      // Persist an empty base `index.json` before creating the first room file on a genuinely
      // fresh store so a crash between room creation and `writeIndex` never locks the store; fail
      // closed if `index.json` is missing alongside existing recovery or room files.
      const existingBaseIndex = await readBaseIndexIfExists(coordinatorId);
      if (existingBaseIndex === null) {
        if (await hasAnyPersistedRecoveryOrRoomState()) {
          throw new FamilyChatStoreError({ reason: "unavailable" });
        }
        await writeIndex(coordinatorId, defaultStoredFamilyChatIndex(coordinatorId));
      }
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
        ...(hasCanonicalDigests ? { canonicalMemberSafeMessageDigests } : {}),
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
      readonly roomId: PavraFamilyRoomId;
      readonly replyMessageId: PavraFamilyMessageId;
      readonly replySeq: number;
    }>;
    readonly pendingSilentReturnCleanupKeys: ReadonlyArray<StoredPendingSilentReturnCleanupKey>;
    readonly pendingAckRoomDeliveries: ReadonlyArray<StoredPendingAckRoomDelivery>;
    readonly pendingRoomCancellations: ReadonlyArray<StoredPendingRoomCancellation>;
    readonly prunedOrphanWorkerFiles: number;
  }> {
    const existingBaseIndex = await readBaseIndexIfExists(coordinatorId);
    if (existingBaseIndex === null) {
      // Fail closed before rewriting indexes or pruning sidecars when `index.json` is missing
      // alongside persisted recovery or room files.
      if (await hasAnyPersistedRecoveryOrRoomState()) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return {
        count: 0,
        failedWorkerInvocations: [],
        recoveredCompletedWorkerDeliveries: [],
        pendingSilentReturnCleanupKeys: [],
        pendingAckRoomDeliveries: [],
        pendingRoomCancellations: [],
        prunedOrphanWorkerFiles: 0,
      };
    }
    const rawWorkersIndex = await readWorkersIndex(coordinatorId);
    const index = await readIndex(coordinatorId);
    const liveRoomIds = new Set(index.rooms.map((room) => room.id));
    const roomLastSeqById = new Map(index.rooms.map((room) => [room.id, room.lastSeq]));
    const roomLastPreviewById = new Map(
      index.rooms.map((room) => [room.id, room.lastMessagePreview]),
    );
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
      readonly roomId: PavraFamilyRoomId;
      readonly replyMessageId: PavraFamilyMessageId;
      readonly replySeq: number;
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
      const survivingWorkerInvIds = new Set<string>();
      for (const inv of rawWorkersIndex.workerInvocations) {
        if (!ownerManagedRoomIds.has(inv.roomId)) {
          hasStaleWorkersIndex = true;
          if (inv.status === "queued" || inv.status === "running") {
            recordFailedWorkerInvocation(inv);
            const authorMeta = rawWorkersIndex.workerInvocationMetaById?.[inv.id];
            if (authorMeta?.triggerAuthorKind !== "owner" && inv.workerId !== undefined) {
              const expectedRequestId = `family-room-${inv.id}`;
              newOrphanRoomCancellations.push({
                workerId: inv.workerId,
                requestId: expectedRequestId,
                sendKey: taskKey("direct-send", inv.workerId, expectedRequestId),
                roomId: inv.roomId,
                invocationId: inv.id,
                triggerAuthorKind: "member",
                ...(authorMeta?.triggerMemberId !== undefined
                  ? { triggerAuthorId: authorMeta.triggerMemberId }
                  : {}),
                reason: "orphan_reconcile",
                createdAt: nowIso,
              });
            }
          }
        } else {
          survivingWorkerInvIds.add(inv.id);
        }
      }
      if (rawWorkersIndex.workerInvocationMetaById !== undefined) {
        for (const invId of Object.keys(rawWorkersIndex.workerInvocationMetaById)) {
          if (!survivingWorkerInvIds.has(invId)) {
            hasStaleWorkersIndex = true;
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
      if (rawWorkersIndex.canonicalPreviewByRoomId !== undefined) {
        for (const [roomId, entry] of Object.entries(rawWorkersIndex.canonicalPreviewByRoomId)) {
          const basePreview = roomLastPreviewById.get(roomId);
          if (
            !liveRoomIds.has(roomId) ||
            roomLastSeqById.get(roomId) !== entry.seq ||
            basePreview === undefined ||
            basePreview === null ||
            canonicalContentDigest(basePreview) !== entry.digest
          ) {
            hasStaleWorkersIndex = true;
          }
        }
      }
      if (rawWorkersIndex.canonicalPreviewSeqByRoomId !== undefined) {
        hasStaleWorkersIndex = true;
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

    const repairBaseRoomNextSeqForPendingSidecar = async (
      roomId: PavraFamilyRoomId,
      workersData: StoredFamilyChatRoomWorkersData,
    ): Promise<void> => {
      const base = await loadBaseRoomCached(roomId);
      if (base === null) return;
      const baseIds = new Set(base.messages.map((msg) => msg.id));
      const baseSeqs = new Set(base.messages.map((msg) => msg.seq));
      let maxSidecarSeq = base.nextSeq - 1;
      for (const msg of workersData.workerMessages) {
        if (baseIds.has(msg.id) || baseSeqs.has(msg.seq)) continue;
        if (msg.seq > maxSidecarSeq) {
          maxSidecarSeq = msg.seq;
        }
      }
      if (maxSidecarSeq < base.nextSeq) return;
      const repairedBase = {
        version: base.version,
        coordinatorId: base.coordinatorId,
        roomId: base.roomId,
        nextSeq: Math.max(base.nextSeq, maxSidecarSeq + 1),
        messages: base.messages,
        idempotencyIndex: base.idempotencyIndex,
      };
      if (!validateStoredRoomData(repairedBase, coordinatorId, roomId)) return;
      const repairedRaw = encodeStoredRoomData(repairedBase);
      if (utf8Encoder.encode(repairedRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) return;
      const targetPath = roomFilePath(roomId);
      await ensureTree(true);
      await ensurePrivateDirectory(roomsDir, true);
      await assertSafeExistingTarget(targetPath);
      await replacePrivateFile(targetPath, repairedRaw, { syncDir: true });
      roomBaseDataCache.set(roomId, repairedBase);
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
        await repairBaseRoomNextSeqForPendingSidecar(roomId, workersData);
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
      {
        readonly message: PavraFamilyMessage;
        readonly ownerText?: string | undefined;
        readonly isCanonical?: boolean;
      }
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
              roomId: invocation.roomId,
              replyMessageId: matchedWorkerMsg.id,
              replySeq: matchedWorkerMsg.seq,
            });
            const existingRecovered = recoveredRoomMessageByRoomId.get(invocation.roomId);
            if (!existingRecovered || matchedWorkerMsg.seq > existingRecovered.message.seq) {
              recoveredRoomMessageByRoomId.set(invocation.roomId, {
                message: matchedWorkerMsg,
                ownerText: workersData.ownerMessageTexts?.[matchedWorkerMsg.id],
                isCanonical:
                  workersData.canonicalMemberSafeMessageDigests?.[matchedWorkerMsg.id] ===
                  canonicalContentDigest(matchedWorkerMsg.text),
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
        // Member-triggered (and conservatively unknown-provenance) orphaned worker turns must be
        // cancelled before silent-return cleanup so pruned trigger messages never bypass cancel.
        const persistedMeta = index.workerInvocationMetaById?.[invocation.id];
        const baseForAuthor =
          persistedMeta?.triggerAuthorKind === undefined
            ? await loadBaseRoomCached(invocation.roomId)
            : null;
        const resolvedAuthor = resolveWorkerInvocationTriggerAuthor({
          invocation,
          meta: persistedMeta,
          roomData: baseForAuthor,
        });
        if (resolvedAuthor.kind !== "owner") {
          newOrphanRoomCancellations.push({
            workerId: invocation.workerId,
            requestId: expectedRequestId,
            sendKey: expectedSendKey,
            roomId: invocation.roomId,
            invocationId: invocation.id,
            triggerAuthorKind: "member",
            ...(resolvedAuthor.kind === "member" && resolvedAuthor.memberId !== undefined
              ? { triggerAuthorId: resolvedAuthor.memberId }
              : {}),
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

    // P2-6: Detect crash between `workers-index.json` commit (completed invocation / pending ack /
    // ownerLastMessagePreviews) and `index.json` commit (`lastSeq`, `lastMessagePreview`,
    // `lastActivityAt`). Inspect merged `readRoomData` (repairing `base.nextSeq` first if needed)
    // and durably repair `index.json` BEFORE any pending delivery ack can be retired.
    const roomsNeedingSummaryRepair = new Set<PavraFamilyRoomId>();
    const invocationById = new Map<string, PavraFamilyInvocation>();
    for (const inv of rawWorkersIndex?.workerInvocations ?? []) {
      invocationById.set(inv.id, inv);
    }
    for (const inv of nextInvocations) {
      invocationById.set(inv.id, inv);
    }
    const pendingAckEntries = index.pendingAckRoomDeliveries ?? [];
    let hasUnmatchedPendingAck = false;
    for (const ack of pendingAckEntries) {
      let matchedAnyRoom = false;
      if (ack.roomId !== undefined && liveRoomIds.has(ack.roomId)) {
        roomsNeedingSummaryRepair.add(ack.roomId);
        matchedAnyRoom = true;
      }
      if (ack.requestId.startsWith("family-room-")) {
        const inv = invocationById.get(ack.requestId.slice("family-room-".length));
        if (inv && liveRoomIds.has(inv.roomId)) {
          roomsNeedingSummaryRepair.add(inv.roomId);
          matchedAnyRoom = true;
        }
      }
      for (const room of index.rooms) {
        if ((room.workers ?? []).some((worker) => worker.workerId === ack.workerId)) {
          roomsNeedingSummaryRepair.add(room.id);
          matchedAnyRoom = true;
        }
      }
      if (!matchedAnyRoom) {
        hasUnmatchedPendingAck = true;
      }
    }
    if (hasUnmatchedPendingAck) {
      for (const room of index.rooms) {
        roomsNeedingSummaryRepair.add(room.id);
      }
    }
    if (rawWorkersIndex?.ownerLastMessagePreviews !== undefined) {
      for (const [roomId, entry] of Object.entries(rawWorkersIndex.ownerLastMessagePreviews)) {
        const baseLastSeq = roomLastSeqById.get(roomId);
        if (baseLastSeq !== undefined && entry.seq > baseLastSeq) {
          roomsNeedingSummaryRepair.add(roomId);
        }
      }
    }
    if (rawWorkersIndex?.canonicalPreviewByRoomId !== undefined) {
      for (const [roomId, entry] of Object.entries(rawWorkersIndex.canonicalPreviewByRoomId)) {
        const baseLastSeq = roomLastSeqById.get(roomId);
        if (baseLastSeq !== undefined && entry.seq > baseLastSeq) {
          roomsNeedingSummaryRepair.add(roomId);
        }
      }
    }
    for (const inv of nextInvocations) {
      if (
        inv.targetKind === "worker" &&
        inv.status === "completed" &&
        liveRoomIds.has(inv.roomId)
      ) {
        roomsNeedingSummaryRepair.add(inv.roomId);
      }
    }
    for (const roomId of roomsNeedingSummaryRepair) {
      try {
        const workersData = await loadRoomWorkersCached(roomId);
        if (workersData !== null) {
          await repairBaseRoomNextSeqForPendingSidecar(roomId, workersData);
        }
        const mergedRoomData = await readRoomData(coordinatorId, roomId);
        const latestMsg = mergedRoomData.messages.at(-1);
        if (latestMsg) {
          const existingRecovered = recoveredRoomMessageByRoomId.get(roomId);
          if (!existingRecovered || latestMsg.seq >= existingRecovered.message.seq) {
            recoveredRoomMessageByRoomId.set(roomId, {
              message: latestMsg,
              ownerText: mergedRoomData.ownerMessageTexts?.[latestMsg.id],
              isCanonical: isCanonicalMemberSafeMessage(mergedRoomData, latestMsg),
            });
          }
        }
      } catch {
        // Leave individual unreadable room untouched so other rooms still reconcile cleanly.
      }
    }

    let repairedRoomMetadata = false;
    const nextRooms = index.rooms.map((room) => {
      const recovered = recoveredRoomMessageByRoomId.get(room.id);
      if (!recovered) return room;
      const repairedRoom = buildRepairedRoomFromMessage(room, recovered.message, {
        ownerText: recovered.ownerText,
        isCanonical: recovered.isCanonical,
      });
      if (repairedRoom === null) return room;
      repairedRoomMetadata = true;
      return repairedRoom;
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
    // Enrich legacy pending acks from matching raw worker invocations (and retained sidecar
    // replies) BEFORE pruning stale worker invocations in `writeIndex`, so genuine deleted-room
    // and owner-left-room provenance survives reconciliation in the same atomic index write.
    let enrichedExistingPendingAck = false;
    const enrichedExistingPendingAcks: StoredPendingAckRoomDelivery[] = [];
    for (const ack of index.pendingAckRoomDeliveries ?? []) {
      const invocationId = ack.requestId.startsWith("family-room-")
        ? ack.requestId.slice("family-room-".length)
        : null;
      const rawInv = invocationId !== null ? invocationById.get(invocationId) : undefined;
      const roomId = ack.roomId ?? rawInv?.roomId;
      let replyMessageId = ack.replyMessageId ?? rawInv?.replyMessageId ?? undefined;
      let replySeq = ack.replySeq;
      // Inspect any retained sidecar (including for deleted rooms) BEFORE `pruneOrphanedRoomWorkersFiles`
      // deletes it so `replyMessageId` and `replySeq` are preserved alongside `roomId`.
      if (roomId !== undefined && (replyMessageId === undefined || replySeq === undefined)) {
        try {
          const workersData = await loadRoomWorkersCached(roomId);
          const expectedSendKey = taskKey("direct-send", ack.workerId, ack.requestId);
          const matched = workersData?.workerMessages.find((msg) => {
            if (replyMessageId !== undefined && msg.id === replyMessageId) return true;
            const meta = workersData.workerMessageMetaById?.[msg.id];
            if (meta) {
              return (
                meta.sendKey === expectedSendKey ||
                meta.requestId === ack.requestId ||
                (invocationId !== null && meta.invocationId === invocationId)
              );
            }
            return (
              msg.author.kind === "worker" &&
              msg.author.id === ack.workerId &&
              invocationId !== null &&
              msg.invocationId === invocationId
            );
          });
          if (matched) {
            replyMessageId ??= matched.id;
            replySeq ??= matched.seq;
          }
        } catch {
          // Keep whatever provenance was already recovered from `rawInv`.
        }
      }
      if (
        roomId !== ack.roomId ||
        replyMessageId !== ack.replyMessageId ||
        replySeq !== ack.replySeq
      ) {
        enrichedExistingPendingAck = true;
        enrichedExistingPendingAcks.push({
          workerId: ack.workerId,
          requestId: ack.requestId,
          ...(roomId !== undefined ? { roomId } : {}),
          ...(replyMessageId !== undefined ? { replyMessageId } : {}),
          ...(replySeq !== undefined ? { replySeq } : {}),
        });
      } else {
        enrichedExistingPendingAcks.push(ack);
      }
    }
    const boundedPendingAckDeliveries = appendPendingAckRoomDeliveries(
      enrichedExistingPendingAcks,
      recoveredCompletedWorkerDeliveries.map(
        ({ workerId, requestId, roomId, replyMessageId, replySeq }) => ({
          workerId,
          requestId,
          roomId,
          replyMessageId,
          replySeq,
        }),
      ),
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
      enrichedExistingPendingAck ||
      boundedPendingAckDeliveries.length !== (index.pendingAckRoomDeliveries?.length ?? 0) ||
      recoveredCompletedWorkerDeliveries.length > 0;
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

  /**
   * Recovers a worker reply already persisted in `<roomId>.workers.json`, repairing
   * `<roomId>.json`'s `nextSeq` if needed and verifying merged visibility via `readRoomData`.
   */
  async function recoverPersistedWorkerReplyIfPresent(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
    invocationId: string,
    workerId: string,
    requestId: string,
  ): Promise<{
    readonly message: PavraFamilyMessage;
    readonly ownerText?: string | undefined;
    readonly isCanonical: boolean;
  } | null> {
    const workersData = await readRoomWorkersData(coordinatorId, roomId);
    if (workersData === null) return null;
    const expectedSendKey = taskKey("direct-send", workerId, requestId);
    const matchedWorkerMsg = workersData.workerMessages.find((msg) => {
      const meta = workersData.workerMessageMetaById?.[msg.id];
      if (meta) {
        return (
          meta.invocationId === invocationId ||
          meta.requestId === requestId ||
          meta.sendKey === expectedSendKey
        );
      }
      return (
        msg.invocationId === invocationId &&
        msg.author.kind === "worker" &&
        msg.author.id === workerId
      );
    });
    if (!matchedWorkerMsg) return null;

    const base = await readBaseRoomData(coordinatorId, roomId);
    if (base === null) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    const collidesWithBase = base.messages.some(
      (msg) => msg.id === matchedWorkerMsg.id || msg.seq === matchedWorkerMsg.seq,
    );
    if (collidesWithBase) {
      return null;
    }
    if (matchedWorkerMsg.seq >= base.nextSeq) {
      const baseIds = new Set(base.messages.map((msg) => msg.id));
      const baseSeqs = new Set(base.messages.map((msg) => msg.seq));
      let maxSidecarSeq = base.nextSeq - 1;
      for (const msg of workersData.workerMessages) {
        if (baseIds.has(msg.id) || baseSeqs.has(msg.seq)) continue;
        if (msg.seq > maxSidecarSeq) maxSidecarSeq = msg.seq;
      }
      if (maxSidecarSeq >= base.nextSeq) {
        const repairedBase = {
          version: base.version,
          coordinatorId: base.coordinatorId,
          roomId: base.roomId,
          nextSeq: Math.max(base.nextSeq, maxSidecarSeq + 1),
          messages: base.messages,
          idempotencyIndex: base.idempotencyIndex,
        };
        if (!validateStoredRoomData(repairedBase, coordinatorId, roomId)) {
          throw new FamilyChatStoreError({ reason: "unavailable" });
        }
        const repairedRaw = encodeStoredRoomData(repairedBase);
        if (utf8Encoder.encode(repairedRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
          throw new FamilyChatStoreError({ reason: "limit" });
        }
        const targetPath = roomFilePath(roomId);
        await ensureTree(true);
        await ensurePrivateDirectory(roomsDir, true);
        await assertSafeExistingTarget(targetPath);
        await replacePrivateFile(targetPath, repairedRaw, { syncDir: true });
      }
    }
    const merged = await readRoomData(coordinatorId, roomId);
    const visibleMsg = merged.messages.find(
      (msg) => msg.id === matchedWorkerMsg.id && msg.seq === matchedWorkerMsg.seq,
    );
    if (!visibleMsg) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    return {
      message: visibleMsg,
      ownerText: merged.ownerMessageTexts?.[visibleMsg.id],
      isCanonical: isCanonicalMemberSafeMessage(merged, visibleMsg),
    };
  }

  /**
   * Repairs `<roomId>.json` (`nextSeq`) and `index.json` room summaries for pending acks and
   * returns only the `${workerId}:${requestId}` keys with verified merged visibility on disk (or
   * positive evidence that the originating room was deleted or the specific reply sequence aged out
   * of room retention). Unresolved/inconclusive entries are NEVER retired.
   */
  async function repairPendingAckRoomSummaries(
    coordinatorId: string,
    ackEntries: ReadonlyArray<StoredPendingAckRoomDelivery>,
  ): Promise<ReadonlySet<string>> {
    const verifiedAckKeys = new Set<string>();
    if (ackEntries.length === 0) return verifiedAckKeys;
    // Never treat any room as deleted when `index.json` is absent on disk.
    const existingBaseIndex = await readBaseIndexIfExists(coordinatorId);
    if (existingBaseIndex === null) return verifiedAckKeys;
    const rawWorkersIndex = await readWorkersIndex(coordinatorId);
    const index = await readIndex(coordinatorId);
    const liveRoomById = new Map(index.rooms.map((room) => [room.id, room]));
    // Include unfiltered `rawWorkersIndex.workerInvocations` so rooms the owner left while still
    // live remain identifiable when resolving legacy pending acknowledgements.
    const invocationById = new Map<string, PavraFamilyInvocation>();
    for (const inv of rawWorkersIndex?.workerInvocations ?? []) {
      invocationById.set(inv.id, inv);
    }
    for (const inv of index.invocations) {
      invocationById.set(inv.id, inv);
    }
    const allLiveRoomIds = index.rooms.map((room) => room.id);

    const candidateRoomIds = new Set<PavraFamilyRoomId>();
    const targetRoomIdByAckKey = new Map<string, PavraFamilyRoomId | null>();
    for (const ack of ackEntries) {
      const ackKey = pendingRecoveryEntryKey(ack);
      const invocationId = ack.requestId.startsWith("family-room-")
        ? ack.requestId.slice("family-room-".length)
        : null;
      const inv = invocationId !== null ? invocationById.get(invocationId) : undefined;
      const targetRoomId = ack.roomId ?? inv?.roomId ?? null;
      targetRoomIdByAckKey.set(ackKey, targetRoomId);
      if (targetRoomId !== null) {
        if (liveRoomById.has(targetRoomId)) {
          candidateRoomIds.add(targetRoomId);
        }
        continue;
      }
      // Truly legacy entry with neither persisted `roomId` nor a matching invocation record:
      // inspect ALL live rooms (including still-live groups the owner left).
      for (const roomId of allLiveRoomIds) {
        candidateRoomIds.add(roomId);
      }
    }
    if (rawWorkersIndex?.ownerLastMessagePreviews !== undefined) {
      for (const [roomId, entry] of Object.entries(rawWorkersIndex.ownerLastMessagePreviews)) {
        const room = liveRoomById.get(roomId);
        if (room !== undefined && entry.seq > room.lastSeq) {
          candidateRoomIds.add(roomId);
        }
      }
    }
    if (rawWorkersIndex?.canonicalPreviewByRoomId !== undefined) {
      for (const [roomId, entry] of Object.entries(rawWorkersIndex.canonicalPreviewByRoomId)) {
        const room = liveRoomById.get(roomId);
        if (room !== undefined && entry.seq > room.lastSeq) {
          candidateRoomIds.add(roomId);
        }
      }
    }

    interface InspectedAckRoom {
      readonly ok: boolean;
      readonly workersData: StoredFamilyChatRoomWorkersData | null;
      readonly mergedRoomData: StoredFamilyChatRoomData | null;
    }
    const inspectedByRoomId = new Map<string, InspectedAckRoom>();
    const latestByRoomId = new Map<
      string,
      {
        readonly message: PavraFamilyMessage;
        readonly ownerText?: string | undefined;
        readonly isCanonical: boolean;
      }
    >();

    for (const roomId of candidateRoomIds) {
      try {
        // Require `<roomId>.json` to exist on disk; never silently treat a missing base room file
        // as repaired (which would cause `readRoomData` to substitute an empty `{ nextSeq: 1 }`
        // and hide persisted worker replies while retiring delivery receipts).
        const base = await readBaseRoomData(coordinatorId, roomId);
        if (base === null) {
          inspectedByRoomId.set(roomId, {
            ok: false,
            workersData: null,
            mergedRoomData: null,
          });
          continue;
        }
        const workersData = await readRoomWorkersData(coordinatorId, roomId);
        if (workersData !== null) {
          const baseIds = new Set(base.messages.map((msg) => msg.id));
          const baseSeqs = new Set(base.messages.map((msg) => msg.seq));
          let maxSidecarSeq = base.nextSeq - 1;
          for (const msg of workersData.workerMessages) {
            if (baseIds.has(msg.id) || baseSeqs.has(msg.seq)) continue;
            if (msg.seq > maxSidecarSeq) maxSidecarSeq = msg.seq;
          }
          if (maxSidecarSeq >= base.nextSeq) {
            const repairedBase = {
              version: base.version,
              coordinatorId: base.coordinatorId,
              roomId: base.roomId,
              nextSeq: Math.max(base.nextSeq, maxSidecarSeq + 1),
              messages: base.messages,
              idempotencyIndex: base.idempotencyIndex,
            };
            if (!validateStoredRoomData(repairedBase, coordinatorId, roomId)) {
              inspectedByRoomId.set(roomId, {
                ok: false,
                workersData,
                mergedRoomData: null,
              });
              continue;
            }
            const repairedRaw = encodeStoredRoomData(repairedBase);
            if (utf8Encoder.encode(repairedRaw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
              inspectedByRoomId.set(roomId, {
                ok: false,
                workersData,
                mergedRoomData: null,
              });
              continue;
            }
            const targetPath = roomFilePath(roomId);
            await ensureTree(true);
            await ensurePrivateDirectory(roomsDir, true);
            await assertSafeExistingTarget(targetPath);
            await replacePrivateFile(targetPath, repairedRaw, { syncDir: true });
          }
        }
        const mergedRoomData = await readRoomData(coordinatorId, roomId);
        inspectedByRoomId.set(roomId, {
          ok: true,
          workersData,
          mergedRoomData,
        });
        const latestMsg = mergedRoomData.messages.at(-1);
        if (latestMsg) {
          latestByRoomId.set(roomId, {
            message: latestMsg,
            ownerText: mergedRoomData.ownerMessageTexts?.[latestMsg.id],
            isCanonical: isCanonicalMemberSafeMessage(mergedRoomData, latestMsg),
          });
        }
      } catch {
        inspectedByRoomId.set(roomId, {
          ok: false,
          workersData: null,
          mergedRoomData: null,
        });
      }
    }

    let repaired = false;
    const nextRooms = index.rooms.map((room) => {
      const latest = latestByRoomId.get(room.id);
      if (!latest) return room;
      const repairedRoom = buildRepairedRoomFromMessage(room, latest.message, {
        ownerText: latest.ownerText,
        isCanonical: latest.isCanonical,
      });
      if (repairedRoom === null) return room;
      repaired = true;
      return repairedRoom;
    });
    if (repaired) {
      await writeIndex(coordinatorId, {
        ...index,
        rooms: nextRooms,
      });
    }

    const finalRoomById = new Map(nextRooms.map((room) => [room.id, room]));
    const findMatchingReply = (
      messages: readonly PavraFamilyMessage[],
      workersData: StoredFamilyChatRoomWorkersData | null,
      ack: StoredPendingAckRoomDelivery,
      invocationId: string | null,
      invocation: PavraFamilyInvocation | undefined,
    ): PavraFamilyMessage | undefined => {
      const expectedSendKey = taskKey("direct-send", ack.workerId, ack.requestId);
      return messages.find((msg) => {
        if (ack.replyMessageId !== undefined && msg.id === ack.replyMessageId) {
          return true;
        }
        const meta = workersData?.workerMessageMetaById?.[msg.id];
        if (meta) {
          return (
            meta.sendKey === expectedSendKey ||
            meta.requestId === ack.requestId ||
            (invocationId !== null && meta.invocationId === invocationId)
          );
        }
        return (
          msg.author.kind === "worker" &&
          msg.author.id === ack.workerId &&
          ((invocation?.replyMessageId !== null &&
            invocation?.replyMessageId !== undefined &&
            msg.id === invocation.replyMessageId) ||
            (invocationId !== null && msg.invocationId === invocationId))
        );
      });
    };

    const verifyAckInRoom = (
      roomId: PavraFamilyRoomId,
      ack: StoredPendingAckRoomDelivery,
      invocationId: string | null,
      invocation: PavraFamilyInvocation | undefined,
    ): boolean => {
      const inspected = inspectedByRoomId.get(roomId);
      if (!inspected || !inspected.ok || inspected.mergedRoomData === null) {
        return false;
      }
      const finalRoom = finalRoomById.get(roomId);
      if (!finalRoom) return false;
      const sidecarReply = inspected.workersData
        ? findMatchingReply(
            inspected.workersData.workerMessages,
            inspected.workersData,
            ack,
            invocationId,
            invocation,
          )
        : undefined;
      if (sidecarReply !== undefined) {
        const visibleInMerged = inspected.mergedRoomData.messages.some(
          (msg) =>
            msg.id === sidecarReply.id &&
            msg.seq === sidecarReply.seq &&
            (ack.replySeq === undefined || msg.seq === ack.replySeq),
        );
        return visibleInMerged && finalRoom.lastSeq >= sidecarReply.seq;
      }
      const visibleReply = findMatchingReply(
        inspected.mergedRoomData.messages,
        inspected.workersData,
        ack,
        invocationId,
        invocation,
      );
      if (visibleReply !== undefined) {
        return (
          (ack.replySeq === undefined || visibleReply.seq === ack.replySeq) &&
          finalRoom.lastSeq >= visibleReply.seq
        );
      }
      // Reply is not present in either sidecar or merged messages. ONLY treat it as legitimately
      // aged out when we have positive evidence that THIS SPECIFIC reply sequence fell below the
      // oldest retained sequence in the room. Never retire when `ack.replySeq` is absent or still
      // within/above the retained window!
      if (ack.replySeq !== undefined) {
        const oldestRetained = inspected.mergedRoomData.messages[0];
        const newestRetained = inspected.mergedRoomData.messages.at(-1);
        return (
          oldestRetained !== undefined &&
          newestRetained !== undefined &&
          ack.replySeq < oldestRetained.seq &&
          finalRoom.lastSeq >= newestRetained.seq
        );
      }
      return false;
    };

    for (const ack of ackEntries) {
      const ackKey = pendingRecoveryEntryKey(ack);
      const invocationId = ack.requestId.startsWith("family-room-")
        ? ack.requestId.slice("family-room-".length)
        : null;
      const inv = invocationId !== null ? invocationById.get(invocationId) : undefined;
      const targetRoomId = targetRoomIdByAckKey.get(ackKey) ?? null;
      if (targetRoomId !== null) {
        if (!liveRoomById.has(targetRoomId)) {
          // Originating room was genuinely deleted from `index.json`: nothing left to preserve.
          verifiedAckKeys.add(ackKey);
          continue;
        }
        if (verifyAckInRoom(targetRoomId, ack, invocationId, inv)) {
          verifiedAckKeys.add(ackKey);
        }
        continue;
      }
      // Truly legacy entry with no `roomId` and no matching invocation record: only verify if we
      // positively locate and verify the reply in a live room; otherwise preserve unresolved!
      for (const roomId of allLiveRoomIds) {
        const inspected = inspectedByRoomId.get(roomId);
        if (!inspected || !inspected.ok || inspected.mergedRoomData === null) continue;
        const matched =
          (inspected.workersData &&
            findMatchingReply(
              inspected.workersData.workerMessages,
              inspected.workersData,
              ack,
              invocationId,
              undefined,
            ) !== undefined) ||
          findMatchingReply(
            inspected.mergedRoomData.messages,
            inspected.workersData,
            ack,
            invocationId,
            undefined,
          ) !== undefined;
        if (matched && verifyAckInRoom(roomId, ack, invocationId, undefined)) {
          verifiedAckKeys.add(ackKey);
          break;
        }
      }
    }

    return verifiedAckKeys;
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
    ackedKeys: ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>,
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
    readRoomDataForMutation,
    writeRoomData,
    totalStoredFileBytes,
    writeFileSnapshotsAtomic,
    readFileSnapshot,
    deleteRoomFiles,
    deleteRoomStorage,
    pruneOrphanedRoomWorkersFiles,
    reconcileOrphanedInvocations,
    reconcileOrphanedInvocationsWithDetails,
    recoverPersistedWorkerReplyIfPresent,
    repairPendingAckRoomSummaries,
    acknowledgeSilentReturnCleanupKeys,
    acknowledgePendingRoomDeliveryAcks,
    acknowledgePendingRoomCancellations,
  };
}

export type { StoredIdempotencyEntry };
