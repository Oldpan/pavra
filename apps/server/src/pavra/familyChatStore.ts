// oxlint-disable effecttsgo/node-builtin-import -- Family chat files live under private 0700/0600 directories using O_NOFOLLOW and atomic renames.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_ROOM_MESSAGES_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PAVRA_FAMILY_ROOM_WORKERS_MAX,
  PAVRA_FAMILY_SHARED_FILES_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PavraFamilyActorId,
  PavraFamilyHumanActorId,
  PavraFamilyInvocation,
  PavraFamilyMessage,
  PavraFamilyMessageId,
  PavraFamilyMessagePreview,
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
  normalizeFamilyMentionKey,
  pruneStoredRoomData,
  type StoredIdempotencyEntry,
} from "./familyChatLogic.ts";
import { validInstant } from "./goalTracking.ts";

const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const utf8Encoder = new TextEncoder();
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());

export const StoredFamilyChatRoomSchema = Schema.Struct({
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
  // Optional on disk so existing v1 rooms load cleanly with default `workers: []`.
  workers: Schema.optionalKey(
    Schema.Array(PavraFamilyRoomWorker).check(Schema.isMaxLength(PAVRA_FAMILY_ROOM_WORKERS_MAX)),
  ),
});
export type StoredFamilyChatRoom = typeof StoredFamilyChatRoomSchema.Type;

export const StoredFamilyReadCursorEntrySchema = Schema.Struct({
  roomId: PavraFamilyRoomId,
  actorId: PavraFamilyHumanActorId,
  lastReadSeq: NonNegativeInt,
  readAt: IsoDateTime,
});
export type StoredFamilyReadCursorEntry = typeof StoredFamilyReadCursorEntrySchema.Type;

export const StoredFamilyChatIndexSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  rooms: Schema.Array(StoredFamilyChatRoomSchema).check(Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX)),
  readCursors: Schema.Array(StoredFamilyReadCursorEntrySchema),
  directPavraRoomByMember: Schema.Record(uuid, PavraFamilyRoomId),
  dmRoomByPair: Schema.Record(Schema.String, PavraFamilyRoomId),
  invocations: Schema.Array(PavraFamilyInvocation),
});
export type StoredFamilyChatIndex = typeof StoredFamilyChatIndexSchema.Type;

const StoredIdempotencyEntrySchema = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  messageId: PavraFamilyMessageId,
  invocationId: Schema.NullOr(uuid),
  payloadHash: hex64,
  seq: PositiveInt,
});

export const StoredFamilyChatRoomDataSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  roomId: PavraFamilyRoomId,
  nextSeq: PositiveInt,
  messages: Schema.Array(PavraFamilyMessage).check(
    Schema.isMaxLength(PAVRA_FAMILY_ROOM_MESSAGES_MAX),
  ),
  idempotencyIndex: Schema.Array(StoredIdempotencyEntrySchema),
});
export type StoredFamilyChatRoomData = typeof StoredFamilyChatRoomDataSchema.Type;

const indexJson = Schema.fromJsonString(StoredFamilyChatIndexSchema);
const decodeStoredIndex = Schema.decodeUnknownSync(indexJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredIndex = Schema.encodeSync(indexJson);

const roomDataJson = Schema.fromJsonString(StoredFamilyChatRoomDataSchema);
const decodeStoredRoomData = Schema.decodeUnknownSync(roomDataJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredRoomData = Schema.encodeSync(roomDataJson);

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

export function familyChatStore(stateDir: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const rootDir = familyChatRootPath(stateDir);
  const indexPath = NodePath.join(rootDir, "index.json");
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

  async function readIndex(coordinatorId: string): Promise<StoredFamilyChatIndex> {
    try {
      await ensureTree(false);
      const raw = await readPrivateFile(indexPath, {
        maxBytes: MAX_INDEX_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).byteLength > MAX_INDEX_BYTES) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      const parsed = decodeStoredIndex(raw);
      if (!validateStoredIndex(parsed, coordinatorId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return defaultStoredFamilyChatIndex(coordinatorId);
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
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
    const raw = encodeStoredIndex(normalized);
    if (utf8Encoder.encode(raw).byteLength > MAX_INDEX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }
    try {
      await ensureTree(true);
      await assertSafeExistingTarget(indexPath);
      await replacePrivateFile(indexPath, raw, { syncDir: true });
      return normalized;
    } catch (cause) {
      if (isFamilyChatStoreError(cause)) throw cause;
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function readRoomData(
    coordinatorId: string,
    roomId: PavraFamilyRoomId,
  ): Promise<StoredFamilyChatRoomData> {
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
      const parsed = decodeStoredRoomData(raw);
      if (!validateStoredRoomData(parsed, coordinatorId, roomId)) {
        throw new FamilyChatStoreError({ reason: "unavailable" });
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return defaultStoredFamilyChatRoomData(coordinatorId, roomId);
      }
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
  }

  async function writeRoomData(
    coordinatorId: string,
    data: StoredFamilyChatRoomData,
    activeTriggerMessageIds: ReadonlySet<string> = new Set(),
  ): Promise<StoredFamilyChatRoomData> {
    const targetPath = roomFilePath(data.roomId);
    const pruned = pruneStoredRoomData(data, activeTriggerMessageIds);
    if (!validateStoredRoomData(pruned, coordinatorId, data.roomId)) {
      throw new FamilyChatStoreError({ reason: "unavailable" });
    }
    const raw = encodeStoredRoomData(pruned);
    if (utf8Encoder.encode(raw).byteLength > PAVRA_FAMILY_ROOM_MAX_BYTES) {
      throw new FamilyChatStoreError({ reason: "limit" });
    }
    try {
      await ensureTree(true);
      await ensurePrivateDirectory(roomsDir, true);
      await assertSafeExistingTarget(targetPath);
      await replacePrivateFile(targetPath, raw, { syncDir: true });
      return pruned;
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
    await deleteRoomFiles(roomId);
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

  async function reconcileOrphanedInvocations(
    coordinatorId: string,
    nowIso: string,
  ): Promise<number> {
    const index = await readIndex(coordinatorId);
    let reconciled = 0;
    const nextInvocations = index.invocations.map((invocation) => {
      if (invocation.status === "queued" || invocation.status === "running") {
        reconciled += 1;
        return {
          ...invocation,
          status: "failed" as const,
          errorCode: "unavailable" as const,
          updatedAt: nowIso,
        };
      }
      return invocation;
    });
    if (reconciled === 0) return 0;
    await writeIndex(coordinatorId, { ...index, invocations: nextInvocations });
    return reconciled;
  }

  return {
    rootDir,
    indexPath,
    roomsDir,
    filesDir,
    readIndex,
    writeIndex,
    readRoomData,
    writeRoomData,
    totalStoredFileBytes,
    writeFileSnapshotsAtomic,
    readFileSnapshot,
    deleteRoomFiles,
    deleteRoomStorage,
    reconcileOrphanedInvocations,
  };
}

export type { StoredIdempotencyEntry };
