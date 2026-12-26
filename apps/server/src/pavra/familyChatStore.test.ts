// oxlint-disable effecttsgo/node-builtin-import -- Verify private 0700/0600 permissions, symlink refusal, atomic file budgets, and orphan reconciliation on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import { PavraFamilyAvatar, PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES,
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_ROOM_MESSAGES_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PavraFamilyClientMessageId,
  PavraFamilyDisplayName,
  PavraFamilyHumanActorId,
  PavraFamilyInvocationId,
  PavraFamilyInvocationStatus,
  PavraFamilyMessageId,
  PavraFamilyMessagePreview,
  PavraFamilyMessageText,
  PavraFamilyRoomId,
  PavraFamilyRoomKind,
  PavraFamilyRoomOrigin,
  PavraFamilyRoomTitle,
} from "@t3tools/contracts/pavraFamilyChat";
import * as Schema from "effect/Schema";

import {
  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT,
  appendPendingRoomCancellations,
  appendPendingSilentReturnCleanupKeys,
  canonicalContentDigest,
  defaultStoredFamilyChatIndex,
  defaultStoredFamilyChatRoomData,
  familyChatStore,
  isFamilyChatStoreError,
  pendingRecoveryEntryKey,
} from "./familyChatStore.ts";
import { taskKey } from "./taskLedger.ts";

const HOST_ID = "a".repeat(64);
const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const FILE_1_ID = "22222222-2222-4222-8222-222222222222";
const FILE_2_ID = "33333333-3333-4333-8333-333333333333";
const INVOCATION_ID = "44444444-4444-4444-8444-444444444444";
const TRIGGER_MSG_ID = "55555555-5555-4555-8555-555555555555";
const ALICE_ID = "66666666-6666-4666-8666-666666666666";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-family-chat-store-"));
  try {
    return await fn(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

describe("familyChatStore", () => {
  it("writes 0700 dirs and 0600 files atomically, verifies SHA-256 on file reads, and refuses symlinks", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      const index = {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_ID,
            kind: "group" as const,
            title: "Family",
            participantIds: ["owner" as const, ALICE_ID],
            createdBy: "owner" as const,
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 0,
            lastMessagePreview: null,
            assistantEnabled: false,
            readOnly: false,
            origin: null,
          },
        ],
      };
      await store.writeIndex(HOST_ID, index);
      await store.writeRoomData(HOST_ID, defaultStoredFamilyChatRoomData(HOST_ID, ROOM_ID));

      const bytes = new TextEncoder().encode("hello shared file");
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      await store.writeFileSnapshotsAtomic(ROOM_ID, [{ fileId: FILE_1_ID, bytes }]);

      if (process.getuid !== undefined) {
        expect((await NodeFSP.stat(store.rootDir)).mode & 0o777).toBe(0o700);
        expect((await NodeFSP.stat(store.indexPath)).mode & 0o777).toBe(0o600);
        expect(
          (await NodeFSP.stat(NodePath.join(store.filesDir, ROOM_ID, `${FILE_1_ID}.bin`))).mode &
            0o777,
        ).toBe(0o600);
      }

      const loaded = await store.readFileSnapshot(ROOM_ID, FILE_1_ID, sha256);
      expect(Buffer.from(loaded).toString("utf8")).toBe("hello shared file");

      // Wrong SHA-256 fails closed.
      await expect(store.readFileSnapshot(ROOM_ID, FILE_1_ID, "0".repeat(64))).rejects.toThrow();

      // Symlinked file snapshot fails closed.
      const outside = NodePath.join(stateDir, "outside.bin");
      await NodeFSP.writeFile(outside, bytes, { mode: 0o600 });
      const snapPath = NodePath.join(store.filesDir, ROOM_ID, `${FILE_1_ID}.bin`);
      await NodeFSP.unlink(snapPath);
      await NodeFSP.symlink(outside, snapPath);
      await expect(store.readFileSnapshot(ROOM_ID, FILE_1_ID, sha256)).rejects.toThrow();
    });
  });

  it("enforces the 64 MiB total family files budget atomically and rolls back partial copies on failure", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      // Write 32 × 2 MiB = 64 MiB across 8 rooms (4 files each) to reach exact cap.
      const chunk = new Uint8Array(PAVRA_FAMILY_SHARED_FILE_MAX_BYTES).fill(0x41);
      const fullCount = PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES / PAVRA_FAMILY_SHARED_FILE_MAX_BYTES;
      let written = 0;
      for (let roomIdx = 0; written < fullCount; roomIdx += 1) {
        const roomId = `10000000-0000-4000-8000-${roomIdx.toString(16).padStart(12, "0")}`;
        const batch = [];
        for (let fileIdx = 0; fileIdx < 4 && written < fullCount; fileIdx += 1) {
          batch.push({
            fileId: `20000000-0000-4000-8000-${written.toString(16).padStart(12, "0")}`,
            bytes: chunk,
          });
          written += 1;
        }
        await store.writeFileSnapshotsAtomic(roomId, batch);
      }

      const overBudgetRoom = "99999999-9999-4999-8999-999999999999";
      let caught: unknown;
      try {
        await store.writeFileSnapshotsAtomic(overBudgetRoom, [
          { fileId: FILE_2_ID, bytes: new Uint8Array([1, 2, 3]) },
        ]);
      } catch (error) {
        caught = error;
      }
      expect(isFamilyChatStoreError(caught)).toBe(true);
      if (isFamilyChatStoreError(caught)) {
        expect(caught.reason).toBe("limit");
      }
      // Partial room directory must not be left behind.
      await expect(NodeFSP.stat(NodePath.join(store.filesDir, overBudgetRoom))).rejects.toThrow();
    });
  });

  it("reconciles orphaned queued and running invocations fail-closed on restart", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        invocations: [
          {
            id: INVOCATION_ID,
            roomId: ROOM_ID,
            triggerMessageId: TRIGGER_MSG_ID,
            targetKind: "pavra",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:00:01.000Z",
          },
        ],
      });

      const count = await store.reconcileOrphanedInvocations(HOST_ID, "2026-12-17T12:05:00.000Z");
      expect(count).toBe(1);
      const after = await store.readIndex(HOST_ID);
      expect(after.invocations[0]).toMatchObject({
        id: INVOCATION_ID,
        status: "failed",
        errorCode: "unavailable",
        updatedAt: "2026-12-17T12:05:00.000Z",
      });
    });
  });

  it("loads existing v1 on-disk room JSON cleanly without workers and reconciles orphaned worker invocations", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      await NodeFSP.mkdir(store.rootDir, { recursive: true, mode: 0o700 });
      const legacyV1Index = {
        version: 1,
        coordinatorId: HOST_ID,
        rooms: [
          {
            id: ROOM_ID,
            kind: "group",
            title: "Legacy v1 Group",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 3,
            lastMessagePreview: "hello",
            assistantEnabled: true,
            readOnly: false,
            origin: null,
          },
        ],
        readCursors: [],
        directPavraRoomByMember: {},
        dmRoomByPair: {},
        invocations: [
          {
            id: INVOCATION_ID,
            roomId: ROOM_ID,
            triggerMessageId: TRIGGER_MSG_ID,
            targetKind: "worker",
            workerId: "b".repeat(64),
            workerName: "前端",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:00:01.000Z",
          },
        ],
      };
      await NodeFSP.writeFile(store.indexPath, JSON.stringify(legacyV1Index), { mode: 0o600 });

      const loaded = await store.readIndex(HOST_ID);
      expect(loaded.rooms).toHaveLength(1);
      expect(loaded.rooms[0]?.workers).toBeUndefined();
      expect(loaded.rooms[0]?.workers ?? []).toEqual([]);

      const count = await store.reconcileOrphanedInvocations(HOST_ID, "2026-12-17T12:06:00.000Z");
      expect(count).toBe(1);
      const after = await store.readIndex(HOST_ID);
      expect(after.invocations[0]).toMatchObject({
        id: INVOCATION_ID,
        targetKind: "worker",
        workerName: "前端",
        status: "failed",
        errorCode: "unavailable",
      });
    });
  });

  it("keeps index.json and rooms/<roomId>.json 100% strictly 2.12.0 rollback-decodable via sibling worker stores", async () => {
    await withTempDir(async (dir) => {
      const store = familyChatStore(dir);
      const WORKER_ID = "c".repeat(64);
      const PAVRA_INV_ID = "66666666-6666-4666-8666-666666666661";
      const WORKER_INV_ID = "66666666-6666-4666-8666-666666666662";
      const HUMAN_MSG_ID = "77777777-7777-4777-8777-777777777771";
      const WORKER_MSG_ID = "77777777-7777-4777-8777-777777777772";
      const ROLLBACK_MSG_ID = "77777777-7777-4777-8777-777777777773";
      const CLIENT_MSG_ID = "88888888-8888-4888-8888-888888888881";

      // Exact 2.12.0 strict on-disk schemas (NO room `workers`, ONLY `pavra` invocations,
      // NO `worker` actor kind, NO `worker` mention target).
      const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
      const uuid = Schema.String.check(Schema.isUUID());
      const Legacy212ActorId = Schema.Union([
        Schema.Literal("owner"),
        Schema.Literal("pavra"),
        uuid,
      ]);
      const Legacy212ActorRef = Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("owner"),
          id: Schema.Literal("owner"),
          name: PavraFamilyDisplayName,
          avatar: PavraFamilyAvatar,
        }),
        Schema.Struct({
          kind: Schema.Literal("member"),
          id: uuid,
          name: PavraFamilyDisplayName,
          avatar: PavraFamilyAvatar,
        }),
        Schema.Struct({
          kind: Schema.Literal("pavra"),
          id: Schema.Literal("pavra"),
          name: PavraFamilyDisplayName,
          avatar: PavraFamilyAvatar,
        }),
      ]);
      const Legacy212MentionTarget = Schema.Union([
        Schema.Struct({ kind: Schema.Literal("human"), actorId: PavraFamilyHumanActorId }),
        Schema.Struct({ kind: Schema.Literal("pavra"), targetId: Schema.Literal("pavra") }),
        Schema.Struct({ kind: Schema.Literal("machine"), machineId: hex64 }),
      ]);
      const Legacy212Mention = Schema.Struct({
        target: Legacy212MentionTarget,
        displayLabel: PavraFamilyDisplayName,
        offset: Schema.optionalKey(Schema.Int),
        length: Schema.optionalKey(Schema.Int),
      });
      const Legacy212Message = Schema.Struct({
        id: PavraFamilyMessageId,
        roomId: PavraFamilyRoomId,
        seq: PositiveInt,
        clientMessageId: Schema.NullOr(PavraFamilyClientMessageId),
        author: Legacy212ActorRef,
        text: PavraFamilyMessageText,
        mentions: Schema.Array(Legacy212Mention).check(
          Schema.isMaxLength(PAVRA_FAMILY_MENTIONS_MAX),
        ),
        replyToMessageId: Schema.NullOr(PavraFamilyMessageId),
        invocationId: Schema.NullOr(PavraFamilyInvocationId),
        createdAt: IsoDateTime,
      });
      const Legacy212Invocation = Schema.Struct({
        id: PavraFamilyInvocationId,
        roomId: PavraFamilyRoomId,
        triggerMessageId: PavraFamilyMessageId,
        targetKind: Schema.Literal("pavra"),
        status: PavraFamilyInvocationStatus,
        replyMessageId: Schema.NullOr(PavraFamilyMessageId),
        errorCode: Schema.NullOr(PavraFamilyErrorCode),
        createdAt: IsoDateTime,
        updatedAt: IsoDateTime,
      });
      const Legacy212Index = Schema.Struct({
        version: Schema.Literal(1),
        coordinatorId: hex64,
        rooms: Schema.Array(
          Schema.Struct({
            id: PavraFamilyRoomId,
            kind: PavraFamilyRoomKind,
            title: PavraFamilyRoomTitle,
            participantIds: Schema.Array(PavraFamilyHumanActorId).check(
              Schema.isMinLength(1),
              Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
            ),
            createdBy: Legacy212ActorId,
            createdAt: IsoDateTime,
            lastActivityAt: IsoDateTime,
            lastSeq: NonNegativeInt,
            lastMessagePreview: Schema.NullOr(PavraFamilyMessagePreview),
            assistantEnabled: Schema.Boolean,
            readOnly: Schema.Boolean,
            origin: PavraFamilyRoomOrigin,
          }),
        ).check(Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX)),
        readCursors: Schema.Array(
          Schema.Struct({
            roomId: PavraFamilyRoomId,
            actorId: PavraFamilyHumanActorId,
            lastReadSeq: NonNegativeInt,
            readAt: IsoDateTime,
          }),
        ),
        directPavraRoomByMember: Schema.Record(uuid, PavraFamilyRoomId),
        dmRoomByPair: Schema.Record(Schema.String, PavraFamilyRoomId),
        invocations: Schema.Array(Legacy212Invocation),
      });
      const Legacy212RoomData = Schema.Struct({
        version: Schema.Literal(1),
        coordinatorId: hex64,
        roomId: PavraFamilyRoomId,
        nextSeq: PositiveInt,
        messages: Schema.Array(Legacy212Message).check(
          Schema.isMaxLength(PAVRA_FAMILY_ROOM_MESSAGES_MAX),
        ),
        idempotencyIndex: Schema.Array(
          Schema.Struct({
            key: Schema.String,
            messageId: PavraFamilyMessageId,
            invocationId: Schema.NullOr(uuid),
            payloadHash: hex64,
            seq: PositiveInt,
          }),
        ),
      });
      const decodeLegacyIndex = Schema.decodeUnknownSync(Schema.fromJsonString(Legacy212Index), {
        errors: "first",
        onExcessProperty: "error",
      });
      const decodeLegacyRoomData = Schema.decodeUnknownSync(
        Schema.fromJsonString(Legacy212RoomData),
        { errors: "first", onExcessProperty: "error" },
      );

      await store.writeIndex(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        rooms: [
          {
            id: ROOM_ID,
            kind: "group",
            title: "Family + Worker",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:01:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Worker reply",
            assistantEnabled: true,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_ID,
                workerName: "前端",
                machineName: "Mac",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        readCursors: [],
        directPavraRoomByMember: {},
        dmRoomByPair: {},
        invocations: [
          {
            id: PAVRA_INV_ID,
            roomId: ROOM_ID,
            triggerMessageId: HUMAN_MSG_ID,
            targetKind: "pavra",
            status: "completed",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:00:05.000Z",
          },
          {
            id: WORKER_INV_ID,
            roomId: ROOM_ID,
            triggerMessageId: HUMAN_MSG_ID,
            targetKind: "worker",
            workerId: WORKER_ID,
            workerName: "前端",
            status: "completed",
            replyMessageId: WORKER_MSG_ID,
            errorCode: null,
            createdAt: "2026-12-17T12:00:10.000Z",
            updatedAt: "2026-12-17T12:00:15.000Z",
          },
        ],
      });

      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_ID,
        nextSeq: 3,
        messages: [
          {
            id: HUMAN_MSG_ID,
            roomId: ROOM_ID,
            seq: 1,
            clientMessageId: CLIENT_MSG_ID,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@前端 check build",
            mentions: [
              {
                target: { kind: "worker", workerId: WORKER_ID },
                displayLabel: "前端",
                offset: 0,
                length: 3,
              },
            ],
            replyToMessageId: null,
            invocationId: WORKER_INV_ID,
            createdAt: "2026-12-17T12:00:10.000Z",
          },
          {
            id: WORKER_MSG_ID,
            roomId: ROOM_ID,
            seq: 2,
            clientMessageId: null,
            author: {
              kind: "worker",
              id: WORKER_ID,
              name: "前端",
              avatar: null,
              machineName: "Mac",
            },
            text: "Build is green.",
            mentions: [],
            replyToMessageId: HUMAN_MSG_ID,
            invocationId: WORKER_INV_ID,
            createdAt: "2026-12-17T12:00:15.000Z",
          },
        ],
        idempotencyIndex: [
          {
            key: `owner:${CLIENT_MSG_ID}`,
            messageId: HUMAN_MSG_ID,
            invocationId: WORKER_INV_ID,
            payloadHash: "d".repeat(64),
            seq: 1,
          },
        ],
      });

      // Sibling worker files exist with private 0600 permissions.
      expect((await NodeFSP.stat(store.workersIndexPath)).mode & 0o077).toBe(0);
      expect((await NodeFSP.stat(store.roomWorkersFilePath(ROOM_ID))).mode & 0o077).toBe(0);

      // Raw `index.json` and `rooms/<roomId>.json` strictly decode under exact 2.12.0 schemas!
      const rawIndex = await NodeFSP.readFile(store.indexPath, "utf8");
      const decodedLegacyIndex = decodeLegacyIndex(rawIndex);
      expect(decodedLegacyIndex.rooms).toHaveLength(1);
      expect(decodedLegacyIndex.invocations).toHaveLength(1);
      expect(decodedLegacyIndex.invocations[0]?.id).toBe(PAVRA_INV_ID);

      const roomJsonPath = NodePath.join(store.roomsDir, `${ROOM_ID}.json`);
      const rawRoom = await NodeFSP.readFile(roomJsonPath, "utf8");
      const decodedLegacyRoom = decodeLegacyRoomData(rawRoom);
      expect(decodedLegacyRoom.nextSeq).toBe(3);
      expect(decodedLegacyRoom.messages).toHaveLength(1);
      expect(decodedLegacyRoom.messages[0]?.mentions).toEqual([]);

      // Re-reading through the new store restores workers, worker invocations, worker messages, and worker mentions!
      const roundTrippedIndex = await store.readIndex(HOST_ID);
      expect(roundTrippedIndex.rooms[0]?.workers?.[0]?.workerName).toBe("前端");
      expect(roundTrippedIndex.invocations).toHaveLength(2);

      // Simulate a 2.12.0 rollback appending seq=3 directly to `rooms/<roomId>.json`, then re-upgrading.
      const mutatedLegacy = {
        ...decodedLegacyRoom,
        nextSeq: 4,
        messages: [
          ...decodedLegacyRoom.messages,
          {
            id: ROLLBACK_MSG_ID,
            roomId: ROOM_ID,
            seq: 3,
            clientMessageId: null,
            author: { kind: "owner" as const, id: "owner" as const, name: "Owner", avatar: null },
            text: "Sent while rolled back on 2.12.0",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:02:00.000Z",
          },
        ],
      };
      await NodeFSP.writeFile(roomJsonPath, JSON.stringify(mutatedLegacy), { mode: 0o600 });

      const mergedAfterReupgrade = await store.readRoomData(HOST_ID, ROOM_ID);
      expect(mergedAfterReupgrade.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
      expect(mergedAfterReupgrade.messages[0]?.mentions[0]?.target).toEqual({
        kind: "worker",
        workerId: WORKER_ID,
      });
      expect(mergedAfterReupgrade.messages[1]?.author.kind).toBe("worker");
      expect(mergedAfterReupgrade.messages[2]?.text).toBe("Sent while rolled back on 2.12.0");

      // Deleting room storage removes both `.json` and `.workers.json`.
      await store.deleteRoomStorage(ROOM_ID);
      await expect(NodeFSP.stat(store.roomWorkersFilePath(ROOM_ID))).rejects.toThrow();
    });
  });

  it("drops workers-index entries for deleted or ownerless rooms on read and prunes orphaned rooms/*.workers.json during reconciliation (P3-4)", async () => {
    await withTempDir(async (dir) => {
      const store = familyChatStore(dir);
      const ROOM_OWNER_LEFT = "11111111-1111-4111-8111-111111111101";
      const ROOM_DELETED_IN_ROLLBACK = "11111111-1111-4111-8111-111111111102";
      const ROOM_LIVE = "11111111-1111-4111-8111-111111111103";
      const WORKER_A = "a".repeat(64);
      const WORKER_B = "b".repeat(64);
      const WORKER_C = "c".repeat(64);
      const INV_OWNER_LEFT = "99999999-9999-4999-8999-999999999901";
      const INV_DELETED_RUNNING = "99999999-9999-4999-8999-999999999902";
      const INV_LIVE_RUNNING = "99999999-9999-4999-8999-999999999903";
      const MSG_A = "88888888-8888-4888-8888-888888888801";
      const MSG_B = "88888888-8888-4888-8888-888888888802";
      const MSG_C = "88888888-8888-4888-8888-888888888803";

      await store.writeIndex(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        rooms: [
          {
            id: ROOM_OWNER_LEFT,
            kind: "group",
            title: "Owner Left Room",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: "hi",
            assistantEnabled: true,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_A,
                workerName: "worker-a",
                machineName: "Mac",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
          {
            id: ROOM_DELETED_IN_ROLLBACK,
            kind: "group",
            title: "Deleted In Rollback",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: "bye",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_B,
                workerName: "worker-b",
                machineName: "Mac",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
          {
            id: ROOM_LIVE,
            kind: "group",
            title: "Live Room",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: "active",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_C,
                workerName: "worker-c",
                machineName: "Mac",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        readCursors: [],
        directPavraRoomByMember: {},
        dmRoomByPair: {},
        invocations: [
          {
            id: INV_OWNER_LEFT,
            roomId: ROOM_OWNER_LEFT,
            triggerMessageId: MSG_A,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "worker-a",
            status: "completed",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:00:05.000Z",
          },
          {
            id: INV_DELETED_RUNNING,
            roomId: ROOM_DELETED_IN_ROLLBACK,
            triggerMessageId: MSG_B,
            targetKind: "worker",
            workerId: WORKER_B,
            workerName: "worker-b",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:10.000Z",
            updatedAt: "2026-12-17T12:00:11.000Z",
          },
          {
            id: INV_LIVE_RUNNING,
            roomId: ROOM_LIVE,
            triggerMessageId: MSG_C,
            targetKind: "worker",
            workerId: WORKER_C,
            workerName: "worker-c",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:12.000Z",
            updatedAt: "2026-12-17T12:00:13.000Z",
          },
        ],
      });

      // Write `.workers.json` files for both the deleted room and live room.
      for (const [roomId, workerId, msgId] of [
        [ROOM_DELETED_IN_ROLLBACK, WORKER_B, MSG_B],
        [ROOM_LIVE, WORKER_C, MSG_C],
      ] as const) {
        await store.writeRoomData(HOST_ID, {
          version: 1,
          coordinatorId: HOST_ID,
          roomId,
          nextSeq: 2,
          messages: [
            {
              id: msgId,
              roomId,
              seq: 1,
              clientMessageId: null,
              author: {
                kind: "worker",
                id: workerId,
                name: "worker",
                avatar: null,
              },
              text: "Worker reply",
              mentions: [],
              replyToMessageId: null,
              invocationId: null,
              createdAt: "2026-12-17T12:00:10.000Z",
            },
          ],
          idempotencyIndex: [],
        });
      }

      // Simulate a 2.12.0 rollback: owner leaves ROOM_OWNER_LEFT and ROOM_DELETED_IN_ROLLBACK
      // is deleted from `index.json` + `rooms/<id>.json`, leaving `workers-index.json` and
      // `rooms/<ROOM_DELETED_IN_ROLLBACK>.workers.json` untouched on disk!
      const rawBase = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<{
          id: string;
          participantIds: string[];
          assistantEnabled: boolean;
        }>;
      };
      rawBase.rooms = rawBase.rooms
        .filter((r) => r.id !== ROOM_DELETED_IN_ROLLBACK)
        .map((r) =>
          r.id === ROOM_OWNER_LEFT
            ? { ...r, participantIds: [ALICE_ID], assistantEnabled: false }
            : r,
        );
      await NodeFSP.writeFile(store.indexPath, JSON.stringify(rawBase), { mode: 0o600 });
      await NodeFSP.rm(NodePath.join(store.roomsDir, `${ROOM_DELETED_IN_ROLLBACK}.json`), {
        force: true,
      });

      // On read/load: stale workers and worker invocations for deleted OR ownerless rooms are dropped!
      const loaded = await store.readIndex(HOST_ID);
      expect(loaded.rooms.find((r) => r.id === ROOM_OWNER_LEFT)?.workers).toBeUndefined();
      expect(loaded.rooms.find((r) => r.id === ROOM_LIVE)?.workers?.[0]?.workerId).toBe(WORKER_C);
      expect(loaded.invocations.map((inv) => inv.id)).toEqual([INV_LIVE_RUNNING]);

      // On startup reconciliation: rewrites workers-index.json cleanly, reports failed worker
      // invocations (including orphaned running worker invocation from deleted room), and prunes
      // orphaned `rooms/<ROOM_DELETED_IN_ROLLBACK>.workers.json` while keeping live room files!
      const details = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:05:00.000Z",
      );
      expect(details.count).toBe(1);
      expect(details.prunedOrphanWorkerFiles).toBe(1);
      expect(details.failedWorkerInvocations).toEqual(
        expect.arrayContaining([
          {
            invocationId: INV_DELETED_RUNNING,
            workerId: WORKER_B,
            requestId: `family-room-${INV_DELETED_RUNNING}`,
          },
          {
            invocationId: INV_LIVE_RUNNING,
            workerId: WORKER_C,
            requestId: `family-room-${INV_LIVE_RUNNING}`,
          },
        ]),
      );

      // Orphaned `.workers.json` was removed; live room's `.workers.json` remains intact.
      await expect(
        NodeFSP.stat(store.roomWorkersFilePath(ROOM_DELETED_IN_ROLLBACK)),
      ).rejects.toThrow();
      await expect(NodeFSP.stat(store.roomWorkersFilePath(ROOM_LIVE))).resolves.toBeDefined();

      // Rewritten `workers-index.json` only contains ROOM_LIVE's workers and invocations.
      const cleanedWorkersIndex = JSON.parse(
        await NodeFSP.readFile(store.workersIndexPath, "utf8"),
      ) as {
        readonly roomWorkers: Record<string, unknown>;
        readonly workerInvocations: ReadonlyArray<{ readonly id: string }>;
      };
      expect(Object.keys(cleanedWorkersIndex.roomWorkers)).toEqual([ROOM_LIVE]);
      expect(cleanedWorkersIndex.workerInvocations.map((inv) => inv.id)).toEqual([
        INV_LIVE_RUNNING,
      ]);
    });
  });

  it("isolates unsafe orphan .workers.json errors, persists retryable pendingSilentReturnCleanupKeys, keeps index.json & rooms/<id>.json member-safe via ownerLastMessagePreviews + ownerMessageTexts, and recovers durable worker messages without duplicate fallback (P1-2, P2-7)", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      const ROOM_LIVE = "77777777-7777-4777-8777-777777777701";
      const ROOM_ORPHAN_UNSAFE = "77777777-7777-4777-8777-777777777702";
      const ROOM_ORPHAN_CLEAN = "77777777-7777-4777-8777-777777777703";
      const INV_ORPHAN_WORKER = "88888888-8888-4888-8888-888888888801";
      const TRIGGER_MSG_ORPHAN = "88888888-8888-4888-8888-888888888802";
      const INV_CRASH_AFTER_WRITE_ROOM = "88888888-8888-4888-8888-888888888803";
      const WORKER_MSG_RECOVERED = "88888888-8888-4888-8888-888888888804";
      const PAVRA_MSG_OWNER_ONLY = "88888888-8888-4888-8888-888888888805";
      const WORKER_A = "c1".repeat(32);

      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_LIVE,
            kind: "group",
            title: "Owner Collab",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:01:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Owner redacted [redacted path]",
            ownerLastMessagePreview: "Owner unredacted /Users/oldpan/.ssh/id_ed25519",
            assistantEnabled: true,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_A,
                workerName: "coder",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        invocations: [
          {
            id: INV_ORPHAN_WORKER,
            roomId: ROOM_LIVE,
            triggerMessageId: TRIGGER_MSG_ORPHAN,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "coder",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:10.000Z",
            updatedAt: "2026-12-17T12:00:11.000Z",
          },
        ],
      });

      // Verify `index.json` stays strictly 2.12.0-compatible AND natively member-safe (no
      // `ownerLastMessagePreview` field, no raw secret/path in `lastMessagePreview`), while
      // `workers-index.json` carries `ownerLastMessagePreviews`.
      const rawIndexJson = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<Record<string, unknown>>;
      };
      expect(rawIndexJson.rooms[0]).not.toHaveProperty("ownerLastMessagePreview");
      expect(rawIndexJson.rooms[0]?.lastMessagePreview).toBe("Owner redacted [redacted path]");

      // Verify `writeRoomData` stores member-safe redacted `@Pavra` text in `<roomId>.json`
      // and keeps `ownerMessageTexts` exclusively in `<roomId>.workers.json`.
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_LIVE,
        nextSeq: 3,
        messages: [
          {
            id: PAVRA_MSG_OWNER_ONLY,
            roomId: ROOM_LIVE,
            seq: 2,
            clientMessageId: null,
            author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
            text: "Echoing ghp_1234567890abcdefghijklmnop at /Users/oldpan/.ssh/id_ed25519",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:01:00.000Z",
          },
        ],
        idempotencyIndex: [],
        ownerMessageTexts: {
          [PAVRA_MSG_OWNER_ONLY]:
            "Echoing ghp_1234567890abcdefghijklmnop at /Users/oldpan/.ssh/id_ed25519",
        },
      });
      const rawRoomFileText = await NodeFSP.readFile(
        NodePath.join(store.roomsDir, `${ROOM_LIVE}.json`),
        "utf8",
      );
      expect(rawRoomFileText).not.toContain("ghp_1234567890abcdefghijklmnop");
      expect(rawRoomFileText).not.toContain("/Users/oldpan/.ssh/id_ed25519");
      expect(rawRoomFileText).toContain("[redacted secret]");
      expect(rawRoomFileText).toContain("[redacted path]");
      expect(rawRoomFileText).not.toContain("ownerMessageTexts");

      const hydratedRoom = await store.readRoomData(HOST_ID, ROOM_LIVE);
      expect(hydratedRoom.messages[0]?.text).not.toContain("ghp_1234567890abcdefghijklmnop");
      expect(hydratedRoom.ownerMessageTexts?.[PAVRA_MSG_OWNER_ONLY]).toBe(
        "Echoing ghp_1234567890abcdefghijklmnop at /Users/oldpan/.ssh/id_ed25519",
      );

      // Plant TWO orphan `.workers.json` files: one with unsafe permissions (0o644) and one clean (0o600).
      const unsafeOrphanPath = store.roomWorkersFilePath(ROOM_ORPHAN_UNSAFE);
      const cleanOrphanPath = store.roomWorkersFilePath(ROOM_ORPHAN_CLEAN);
      await NodeFSP.writeFile(unsafeOrphanPath, "{}", { mode: 0o644 });
      await NodeFSP.chmod(unsafeOrphanPath, 0o644);
      await NodeFSP.writeFile(cleanOrphanPath, "{}", { mode: 0o600 });

      // First reconciliation MUST NOT throw on the unsafe orphan file, MUST prune the clean orphan,
      // and MUST persist `pendingSilentReturnCleanupKeys` in `workers-index.json`.
      const first = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:05:00.000Z",
      );
      expect(first.count).toBe(1);
      expect(first.prunedOrphanWorkerFiles).toBe(1);
      expect(first.pendingSilentReturnCleanupKeys).toEqual([
        { workerId: WORKER_A, requestId: `family-room-${INV_ORPHAN_WORKER}` },
      ]);
      await expect(NodeFSP.stat(cleanOrphanPath)).rejects.toThrow();
      await expect(NodeFSP.stat(unsafeOrphanPath)).resolves.toBeDefined();

      // Simulate crash BEFORE `acknowledgeSilentReturnCleanupKeys`: second reconciliation still
      // returns the pending key so `clearSilentReturnKeys` retries automatically on next startup!
      const second = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:06:00.000Z",
      );
      expect(second.count).toBe(0);
      expect(second.pendingSilentReturnCleanupKeys).toEqual([
        { workerId: WORKER_A, requestId: `family-room-${INV_ORPHAN_WORKER}` },
      ]);

      // After `acknowledgeSilentReturnCleanupKeys`, pending keys are cleared from `workers-index.json`.
      await store.acknowledgeSilentReturnCleanupKeys(
        HOST_ID,
        second.pendingSilentReturnCleanupKeys,
      );
      const third = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:07:00.000Z",
      );
      expect(third.pendingSilentReturnCleanupKeys).toEqual([]);

      // Hydrated room preserves BOTH member-safe `lastMessagePreview` and `ownerLastMessagePreview`.
      const loaded = await store.readIndex(HOST_ID);
      expect(loaded.rooms[0]?.lastMessagePreview).toBe("Owner redacted [redacted path]");
      expect(loaded.rooms[0]?.ownerLastMessagePreview).toBe(
        "Owner unredacted /Users/oldpan/.ssh/id_ed25519",
      );

      // Window 1 crash recovery: simulate crash AFTER `writeRoomData` persisted the worker reply
      // (with invocationId / sendKey tag in `<roomId>.workers.json`) BEFORE `writeIndex` updated
      // the running invocation or room `lastSeq`.
      await store.writeIndex(HOST_ID, {
        ...loaded,
        invocations: [
          ...loaded.invocations,
          {
            id: INV_CRASH_AFTER_WRITE_ROOM,
            roomId: ROOM_LIVE,
            triggerMessageId: TRIGGER_MSG_ORPHAN,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "coder",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:08:00.000Z",
            updatedAt: "2026-12-17T12:08:01.000Z",
          },
        ],
      });
      await store.writeRoomData(HOST_ID, {
        ...hydratedRoom,
        nextSeq: 4,
        ownerMessageTexts: {
          ...hydratedRoom.ownerMessageTexts,
          [WORKER_MSG_RECOVERED]: "Persisted worker result /Users/oldpan/.ssh/id_ed25519",
        },
        messages: [
          ...hydratedRoom.messages,
          {
            id: WORKER_MSG_RECOVERED,
            roomId: ROOM_LIVE,
            seq: 3,
            clientMessageId: null,
            author: { kind: "worker", id: WORKER_A, name: "coder", avatar: null },
            text: "Persisted worker result [redacted path]",
            mentions: [],
            replyToMessageId: TRIGGER_MSG_ORPHAN,
            invocationId: INV_CRASH_AFTER_WRITE_ROOM,
            createdAt: "2026-12-17T12:08:05.000Z",
          },
        ],
      });
      const recovered = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:09:00.000Z",
      );
      expect(recovered.count).toBe(1);
      expect(recovered.failedWorkerInvocations).toEqual([]);
      expect(recovered.pendingSilentReturnCleanupKeys).toEqual([]);
      expect(recovered.recoveredCompletedWorkerDeliveries).toEqual([
        {
          invocationId: INV_CRASH_AFTER_WRITE_ROOM,
          workerId: WORKER_A,
          requestId: `family-room-${INV_CRASH_AFTER_WRITE_ROOM}`,
          roomId: ROOM_LIVE,
          replyMessageId: WORKER_MSG_RECOVERED,
          replySeq: 3,
        },
      ]);
      expect(recovered.pendingAckRoomDeliveries).toEqual([
        {
          workerId: WORKER_A,
          requestId: `family-room-${INV_CRASH_AFTER_WRITE_ROOM}`,
          roomId: ROOM_LIVE,
          replyMessageId: WORKER_MSG_RECOVERED,
          replySeq: 3,
        },
      ]);
      const afterRecover = await store.readIndex(HOST_ID);
      expect(
        afterRecover.invocations.find((inv) => inv.id === INV_CRASH_AFTER_WRITE_ROOM),
      ).toMatchObject({
        status: "completed",
        replyMessageId: WORKER_MSG_RECOVERED,
        errorCode: null,
      });
      expect(afterRecover.rooms[0]?.lastSeq).toBe(3);
      expect(afterRecover.rooms[0]?.lastMessagePreview).toBe(
        "Persisted worker result [redacted path]",
      );
      expect(afterRecover.rooms[0]?.ownerLastMessagePreview).toBe(
        "Persisted worker result /Users/oldpan/.ssh/id_ed25519",
      );
      await store.acknowledgePendingRoomDeliveryAcks(HOST_ID, recovered.pendingAckRoomDeliveries);
      expect((await store.readIndex(HOST_ID)).pendingAckRoomDeliveries).toBeUndefined();

      // If a 2.12.0 rollback advances `lastSeq` in `index.json`, stale `ownerLastMessagePreviews`
      // for the older `seq` is ignored on read!
      const rolledBack = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<{ lastSeq: number; lastMessagePreview: string | null }>;
      };
      rolledBack.rooms[0]!.lastSeq = 4;
      rolledBack.rooms[0]!.lastMessagePreview = "Plain newer human message";
      await NodeFSP.writeFile(store.indexPath, JSON.stringify(rolledBack), { mode: 0o600 });
      const afterRollback = await store.readIndex(HOST_ID);
      expect(afterRollback.rooms[0]?.lastMessagePreview).toBe("Plain newer human message");
      expect(afterRollback.rooms[0]?.ownerLastMessagePreview).toBeUndefined();
    });
  });

  it("repairs base room nextSeq before acking a partial sidecar write (P2-5) and never silently evicts unresolved recovery queues (P2-9)", async () => {
    await withTempDir(async (dir) => {
      const store = familyChatStore(dir);
      const ROOM_ID = "12121212-1212-4121-8121-121212121212";
      const WORKER_ID = "f".repeat(64);
      const TRIGGER_MSG_ID = "23232323-2323-4232-8232-232323232323";
      const WORKER_MSG_ID = "34343434-3434-4343-8343-343434343434";
      const INV_PARTIAL = "45454545-4545-4454-8454-454545454545";

      // Setup room with 1 human message (`nextSeq = 2`) and running worker invocation.
      await store.writeIndex(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        rooms: [
          {
            id: ROOM_ID,
            kind: "group",
            title: "Partial Write Room",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: "@coder run",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_ID,
                workerName: "coder",
                machineName: "Mac",
                allowMemberMentions: false,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        readCursors: [],
        directPavraRoomByMember: {},
        dmRoomByPair: {},
        invocations: [
          {
            id: INV_PARTIAL,
            roomId: ROOM_ID,
            triggerMessageId: TRIGGER_MSG_ID,
            targetKind: "worker",
            workerId: WORKER_ID,
            workerName: "coder",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:05.000Z",
            updatedAt: "2026-12-17T12:00:06.000Z",
          },
        ],
      });
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_ID,
        nextSeq: 2,
        messages: [
          {
            id: TRIGGER_MSG_ID,
            roomId: ROOM_ID,
            seq: 1,
            clientMessageId: "56565656-5656-4565-8565-565656565656",
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@coder run",
            mentions: [
              {
                target: { kind: "worker", workerId: WORKER_ID },
                displayLabel: "coder",
                offset: 0,
                length: 6,
              },
            ],
            replyToMessageId: null,
            invocationId: INV_PARTIAL,
            createdAt: "2026-12-17T12:00:05.000Z",
          },
        ],
        idempotencyIndex: [],
      });

      // Simulate crash right after writing `<roomId>.workers.json` (`seq === base.nextSeq === 2`)
      // and BEFORE updating `<roomId>.json` (`base.nextSeq` is still `2`)!
      const reqId = `family-room-${INV_PARTIAL}`;
      await NodeFSP.writeFile(
        store.roomWorkersFilePath(ROOM_ID),
        JSON.stringify({
          version: 1,
          coordinatorId: HOST_ID,
          roomId: ROOM_ID,
          workerMessages: [
            {
              id: WORKER_MSG_ID,
              roomId: ROOM_ID,
              seq: 2,
              clientMessageId: null,
              author: {
                kind: "worker",
                id: WORKER_ID,
                name: "coder",
                avatar: null,
                machineName: "Mac",
              },
              text: "Recovered partial sidecar reply",
              mentions: [],
              replyToMessageId: TRIGGER_MSG_ID,
              invocationId: INV_PARTIAL,
              createdAt: "2026-12-17T12:00:10.000Z",
            },
          ],
          workerMentionsByMessageId: {
            [TRIGGER_MSG_ID]: [
              {
                target: { kind: "worker", workerId: WORKER_ID },
                displayLabel: "coder",
                offset: 0,
                length: 6,
              },
            ],
          },
          workerMessageMetaById: {
            [WORKER_MSG_ID]: {
              invocationId: INV_PARTIAL,
              requestId: reqId,
              sendKey: taskKey("direct-send", WORKER_ID, reqId),
            },
          },
        }),
        { mode: 0o600 },
      );

      // Before reconciliation, `readRoomData` hides `seq = 2` because `base.nextSeq === 2`.
      const beforeRepair = await store.readRoomData(HOST_ID, ROOM_ID);
      expect(beforeRepair.messages.map((m) => m.seq)).toEqual([1]);

      // Startup reconciliation MUST repair `<roomId>.json` (`nextSeq = 3`) FIRST, verify merged
      // `readRoomData` includes `seq = 2`, mark invocation `completed`, and queue delivery ack!
      const details = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:01:00.000Z",
      );
      expect(details.count).toBe(1);
      expect(details.failedWorkerInvocations).toEqual([]);
      expect(details.pendingSilentReturnCleanupKeys).toEqual([]);
      expect(details.pendingAckRoomDeliveries).toEqual([
        {
          workerId: WORKER_ID,
          requestId: reqId,
          roomId: ROOM_ID,
          replyMessageId: WORKER_MSG_ID,
          replySeq: 2,
        },
      ]);

      const afterRepair = await store.readRoomData(HOST_ID, ROOM_ID);
      expect(afterRepair.nextSeq).toBe(3);
      expect(afterRepair.messages.map((m) => m.seq)).toEqual([1, 2]);
      expect(afterRepair.messages[1]?.text).toBe("Recovered partial sidecar reply");

      // P2-9: Unresolved recovery queues (`pendingSilentReturnCleanupKeys`,
      // `pendingAckRoomDeliveries`, `pendingRoomCancellations`) MUST NEVER be silently evicted
      // even when exceeding 1,024 entries!
      const overCapCount = PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT + 5;
      const cleanupEntries = Array.from({ length: overCapCount }, (_, i) => ({
        workerId: WORKER_ID,
        requestId: `family-room-cleanup-${i}`,
      }));
      const cancelEntries = Array.from({ length: overCapCount }, (_, i) => {
        const cancelReqId = `family-room-cancel-${i}`;
        return {
          workerId: WORKER_ID,
          requestId: cancelReqId,
          sendKey: taskKey("direct-send", WORKER_ID, cancelReqId),
          roomId: ROOM_ID,
          reason: "permission_revoked" as const,
          createdAt: "2026-12-17T12:02:00.000Z",
        };
      });
      expect(appendPendingSilentReturnCleanupKeys([], cleanupEntries)).toHaveLength(overCapCount);
      expect(appendPendingRoomCancellations([], cancelEntries)).toHaveLength(overCapCount);

      const idx = await store.readIndex(HOST_ID);
      await store.writeIndex(HOST_ID, {
        ...idx,
        pendingSilentReturnCleanupKeys: cleanupEntries,
        pendingAckRoomDeliveries: cleanupEntries,
        pendingRoomCancellations: cancelEntries,
      });
      const reloaded = await store.readIndex(HOST_ID);
      expect(reloaded.pendingSilentReturnCleanupKeys).toHaveLength(overCapCount);
      expect(reloaded.pendingSilentReturnCleanupKeys?.[0]?.requestId).toBe("family-room-cleanup-0");
      expect(reloaded.pendingAckRoomDeliveries).toHaveLength(overCapCount);
      expect(reloaded.pendingRoomCancellations).toHaveLength(overCapCount);
      expect(reloaded.pendingRoomCancellations?.[0]?.requestId).toBe("family-room-cancel-0");
    });
  });

  it("persists trigger provenance in workers-index.json across pruned triggers (P1-3), keeps canonical provenance in sidecars (P1-2), and repairs stale index.json on crash between index writes before ack retirement (P2-6)", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      const ROOM_P13 = "d1000000-0000-4000-8000-000000000001";
      const ROOM_P26 = "d2000000-0000-4000-8000-000000000001";
      const WORKER_A = "e1".repeat(32);
      const WORKER_B = "e2".repeat(32);
      const WORKER_C = "e3".repeat(32);
      const INV_MEMBER_PRUNED = "d1000000-0000-4000-8000-000000000011";
      const INV_UNKNOWN_PRUNED = "d1000000-0000-4000-8000-000000000012";
      const INV_OWNER_PRUNED = "d1000000-0000-4000-8000-000000000013";
      const INV_COMPLETED_CRASH = "d2000000-0000-4000-8000-000000000014";
      const PRUNED_TRIGGER_1 = "d1000000-0000-4000-8000-000000000021";
      const PRUNED_TRIGGER_2 = "d1000000-0000-4000-8000-000000000022";
      const PRUNED_TRIGGER_3 = "d1000000-0000-4000-8000-000000000023";
      const NEWER_MSG = "d1000000-0000-4000-8000-000000000024";
      const P26_TRIGGER_MSG = "d2000000-0000-4000-8000-000000000025";
      const P26_WORKER_MSG = "d2000000-0000-4000-8000-000000000026";
      const P26_REQ_ID = `family-room-${INV_COMPLETED_CRASH}`;

      // 1. P1-3: Room history pruned ALL trigger messages while 3 worker invocations are active:
      //    - INV_MEMBER_PRUNED: persisted `triggerAuthorKind: "member"` in `workerInvocationMetaById`
      //    - INV_UNKNOWN_PRUNED: legacy invocation lacking `workerInvocationMetaById` & trigger msg
      //    - INV_OWNER_PRUNED: persisted `triggerAuthorKind: "owner"` in `workerInvocationMetaById`
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_P13,
        nextSeq: 10,
        messages: [
          {
            id: NEWER_MSG,
            roomId: ROOM_P13,
            seq: 9,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "Much later message after pruning",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:10:00.000Z",
          },
        ],
        idempotencyIndex: [],
      });

      // 2. P2-6 & P1-1: Room with trigger seq=1 and completed worker reply seq=2 persisted on disk
      //    (including `canonicalMemberSafeMessageDigests` in `<roomId>.workers.json`).
      const p26SafeText = "Summary ready for [redacted path]";
      const p26SafeDigest = canonicalContentDigest(p26SafeText);
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_P26,
        nextSeq: 3,
        messages: [
          {
            id: P26_TRIGGER_MSG,
            roomId: ROOM_P26,
            seq: 1,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@coder summarize",
            mentions: [],
            replyToMessageId: null,
            invocationId: INV_COMPLETED_CRASH,
            createdAt: "2026-12-17T12:00:00.000Z",
          },
          {
            id: P26_WORKER_MSG,
            roomId: ROOM_P26,
            seq: 2,
            clientMessageId: null,
            author: {
              kind: "worker",
              id: WORKER_C,
              name: "coder",
              avatar: null,
              machineName: "Mac",
            },
            text: "Summary ready for /Users/oldpan/secret",
            mentions: [],
            replyToMessageId: P26_TRIGGER_MSG,
            invocationId: INV_COMPLETED_CRASH,
            createdAt: "2026-12-17T12:05:00.000Z",
          },
        ],
        idempotencyIndex: [],
        ownerMessageTexts: {
          [P26_WORKER_MSG]: "Summary ready for /Users/oldpan/secret",
        },
        canonicalMemberSafeMessageDigests: {
          [P26_WORKER_MSG]: p26SafeDigest,
        },
      });

      // Verify `<roomId>.json` stays 2.12.0-clean (no `canonicalMemberSafeMessageDigests` or legacy
      // `canonicalMemberSafeMessageIds`) while `<roomId>.workers.json` stores digest provenance.
      const rawP26Room = JSON.parse(
        await NodeFSP.readFile(NodePath.join(store.roomsDir, `${ROOM_P26}.json`), "utf8"),
      ) as Record<string, unknown>;
      expect(rawP26Room).not.toHaveProperty("canonicalMemberSafeMessageDigests");
      expect(rawP26Room).not.toHaveProperty("canonicalMemberSafeMessageIds");
      const rawP26Workers = JSON.parse(
        await NodeFSP.readFile(store.roomWorkersFilePath(ROOM_P26), "utf8"),
      ) as {
        canonicalMemberSafeMessageDigests?: Record<string, string>;
        canonicalMemberSafeMessageIds?: string[];
      };
      expect(rawP26Workers.canonicalMemberSafeMessageDigests).toEqual({
        [P26_WORKER_MSG]: p26SafeDigest,
      });
      expect(rawP26Workers.canonicalMemberSafeMessageIds).toBeUndefined();

      // Write full index first, then overwrite ONLY `index.json` back to stale pre-completion
      // metadata (`lastSeq: 1`, old preview, old `lastActivityAt`) to simulate a crash between
      // `workers-index.json` commit and `index.json` commit!
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_P13,
            kind: "group",
            title: "Pruned Triggers",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:10:00.000Z",
            lastSeq: 9,
            lastMessagePreview: "Much later message after pruning",
            hasCanonicalPreview: true,
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_A,
                workerName: "worker-a",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
              {
                workerId: WORKER_B,
                workerName: "worker-b",
                allowMemberMentions: true,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
          {
            id: ROOM_P26,
            kind: "group",
            title: "Crash Index Split",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:05:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Summary ready for [redacted path]",
            ownerLastMessagePreview: "Summary ready for /Users/oldpan/secret",
            hasCanonicalPreview: true,
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_C,
                workerName: "coder",
                allowMemberMentions: false,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        invocations: [
          {
            id: INV_MEMBER_PRUNED,
            roomId: ROOM_P13,
            triggerMessageId: PRUNED_TRIGGER_1,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "worker-a",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:01.000Z",
            updatedAt: "2026-12-17T12:00:02.000Z",
          },
          {
            id: INV_UNKNOWN_PRUNED,
            roomId: ROOM_P13,
            triggerMessageId: PRUNED_TRIGGER_2,
            targetKind: "worker",
            workerId: WORKER_B,
            workerName: "worker-b",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:03.000Z",
            updatedAt: "2026-12-17T12:00:04.000Z",
          },
          {
            id: INV_OWNER_PRUNED,
            roomId: ROOM_P13,
            triggerMessageId: PRUNED_TRIGGER_3,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "worker-a",
            status: "running",
            replyMessageId: null,
            errorCode: null,
            createdAt: "2026-12-17T12:00:05.000Z",
            updatedAt: "2026-12-17T12:00:06.000Z",
          },
          {
            id: INV_COMPLETED_CRASH,
            roomId: ROOM_P26,
            triggerMessageId: P26_TRIGGER_MSG,
            targetKind: "worker",
            workerId: WORKER_C,
            workerName: "coder",
            status: "completed",
            replyMessageId: P26_WORKER_MSG,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:05:00.000Z",
          },
        ],
        workerInvocationMetaById: {
          [INV_MEMBER_PRUNED]: { triggerAuthorKind: "member", triggerMemberId: ALICE_ID },
          [INV_OWNER_PRUNED]: { triggerAuthorKind: "owner" },
        },
        pendingAckRoomDeliveries: [{ workerId: WORKER_C, requestId: P26_REQ_ID }],
      });

      // Verify `index.json` does NOT contain `workerInvocationMetaById` or `hasCanonicalPreview`.
      const rawIndexBeforeCrash = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<Record<string, unknown>>;
      };
      expect(rawIndexBeforeCrash).not.toHaveProperty("workerInvocationMetaById");
      expect(rawIndexBeforeCrash.rooms[0]).not.toHaveProperty("hasCanonicalPreview");

      // Simulate crash between `workers-index.json` write and `index.json` write: rewind ONLY
      // ROOM_P26 inside `index.json` back to stale `lastSeq: 1`, old preview, old `lastActivityAt`!
      const staleBaseIndex = {
        ...rawIndexBeforeCrash,
        rooms: rawIndexBeforeCrash.rooms.map((room) =>
          room.id === ROOM_P26
            ? {
                ...room,
                lastSeq: 1,
                lastActivityAt: "2026-12-17T12:00:00.000Z",
                lastMessagePreview: "@coder summarize",
              }
            : room,
        ),
      };
      await NodeFSP.writeFile(store.indexPath, JSON.stringify(staleBaseIndex), { mode: 0o600 });

      // Startup reconciliation records `pendingRoomCancellations` for pruned member/unknown
      // triggers (never owner), and durably repairs stale `index.json` before acks retire.
      const details = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:15:00.000Z",
      );
      expect(details.pendingRoomCancellations.map((c) => c.invocationId).toSorted()).toEqual(
        [INV_MEMBER_PRUNED, INV_UNKNOWN_PRUNED].toSorted(),
      );
      expect(
        details.pendingRoomCancellations.find((c) => c.invocationId === INV_MEMBER_PRUNED)
          ?.triggerAuthorId,
      ).toBe(ALICE_ID);
      expect(details.pendingAckRoomDeliveries).toEqual([
        {
          workerId: WORKER_C,
          requestId: P26_REQ_ID,
          roomId: ROOM_P26,
          replyMessageId: P26_WORKER_MSG,
          replySeq: 2,
        },
      ]);

      const rawIndexAfterRepair = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<{
          id: string;
          lastSeq: number;
          lastActivityAt: string;
          lastMessagePreview: string | null;
        }>;
      };
      const repairedBaseP26 = rawIndexAfterRepair.rooms.find((r) => r.id === ROOM_P26)!;
      expect(repairedBaseP26.lastSeq).toBe(2);
      expect(repairedBaseP26.lastActivityAt).toBe("2026-12-17T12:05:00.000Z");
      expect(repairedBaseP26.lastMessagePreview).toBe("Summary ready for [redacted path]");

      const hydratedAfterRepair = await store.readIndex(HOST_ID);
      const hydratedP26 = hydratedAfterRepair.rooms.find((r) => r.id === ROOM_P26)!;
      expect(hydratedP26.ownerLastMessagePreview).toBe("Summary ready for /Users/oldpan/secret");
      expect(hydratedP26.hasCanonicalPreview).toBe(true);
    });
  });

  it("binds canonical message & preview provenance to SHA-256 digests across split-write crashes and ignores untrusted bare IDs/seqs (P1-1), and refuses to verify pending acks when <roomId>.json is missing (P2-4)", async () => {
    await withTempDir(async (stateDir) => {
      const store = familyChatStore(stateDir);
      const ROOM_DIGEST = "e1000000-0000-4000-8000-000000000001";
      const ROOM_MISSING_BASE = "e1000000-0000-4000-8000-000000000002";
      const ROOM_HEALTHY = "e1000000-0000-4000-8000-000000000003";
      const PAVRA_MSG_ID = "e2000000-0000-4000-8000-000000000001";
      const WORKER_A = "7".repeat(64);
      const WORKER_B = "8".repeat(64);
      const INV_MISSING = "e3000000-0000-4000-8000-000000000001";
      const INV_HEALTHY = "e3000000-0000-4000-8000-000000000002";
      const TRIGGER_MISSING = "e4000000-0000-4000-8000-000000000001";
      const REPLY_MISSING = "e4000000-0000-4000-8000-000000000002";
      const TRIGGER_HEALTHY = "e4000000-0000-4000-8000-000000000003";
      const REPLY_HEALTHY = "e4000000-0000-4000-8000-000000000004";
      const reqMissing = `family-room-${INV_MISSING}`;
      const reqHealthy = `family-room-${INV_HEALTHY}`;

      const unredactedText = "wordA/home/example";
      const safeRedactedText = "wordA[redacted path]";

      // 1. [P1-1] Write `<roomId>.json` with unredacted legacy `@Pavra` text and
      //    `<roomId>.workers.json` with canonical digest of the redacted text (simulating crash
      //    after sidecar write, before base `<roomId>.json` replace), PLUS legacy bare IDs.
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_DIGEST,
        nextSeq: 2,
        messages: [
          {
            id: PAVRA_MSG_ID,
            roomId: ROOM_DIGEST,
            seq: 1,
            clientMessageId: null,
            author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
            text: unredactedText,
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:00:00.000Z",
          },
        ],
        idempotencyIndex: [],
      });
      await NodeFSP.writeFile(
        store.roomWorkersFilePath(ROOM_DIGEST),
        JSON.stringify({
          version: 1,
          coordinatorId: HOST_ID,
          roomId: ROOM_DIGEST,
          workerMessages: [],
          workerMentionsByMessageId: {},
          canonicalMemberSafeMessageDigests: {
            [PAVRA_MSG_ID]: canonicalContentDigest(safeRedactedText),
          },
          canonicalMemberSafeMessageIds: [PAVRA_MSG_ID],
        }),
        { mode: 0o600 },
      );
      const readDigestMismatch = await store.readRoomData(HOST_ID, ROOM_DIGEST);
      // Digest mismatch MUST fail closed (NOT trust canonical provenance or legacy bare IDs)!
      expect(readDigestMismatch.canonicalMemberSafeMessageDigests).toBeUndefined();

      // Same check at `workers-index.json` vs `index.json` boundary:
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_DIGEST,
            kind: "group",
            title: "Digest Crash",
            participantIds: ["owner", ALICE_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: safeRedactedText,
            hasCanonicalPreview: true,
            assistantEnabled: true,
            readOnly: false,
            origin: null,
          },
        ],
      });
      // Rewind ONLY `index.json` preview back to unredacted legacy text (same `lastSeq: 1`), and
      // also inject legacy untrusted `canonicalPreviewSeqByRoomId` into `workers-index.json`.
      const rawIdx = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
        rooms: Array<Record<string, unknown>>;
      };
      await NodeFSP.writeFile(
        store.indexPath,
        JSON.stringify({
          ...rawIdx,
          rooms: rawIdx.rooms.map((r) =>
            r.id === ROOM_DIGEST ? { ...r, lastMessagePreview: unredactedText } : r,
          ),
        }),
        { mode: 0o600 },
      );
      const rawWIdx = JSON.parse(await NodeFSP.readFile(store.workersIndexPath, "utf8")) as Record<
        string,
        unknown
      >;
      await NodeFSP.writeFile(
        store.workersIndexPath,
        JSON.stringify({
          ...rawWIdx,
          canonicalPreviewSeqByRoomId: { [ROOM_DIGEST]: 1 },
        }),
        { mode: 0o600 },
      );
      const hydratedMismatchIdx = await store.readIndex(HOST_ID);
      expect(
        hydratedMismatchIdx.rooms.find((r) => r.id === ROOM_DIGEST)?.hasCanonicalPreview,
      ).toBeUndefined();

      // 2. [P2-4] Missing `<roomId>.json` MUST leave that room's pending ack unverified while
      //    verifying an unrelated healthy room's pending ack in the same batch.
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_MISSING_BASE,
        nextSeq: 3,
        messages: [
          {
            id: TRIGGER_MISSING,
            roomId: ROOM_MISSING_BASE,
            seq: 1,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@alpha check",
            mentions: [],
            replyToMessageId: null,
            invocationId: INV_MISSING,
            createdAt: "2026-12-17T12:00:00.000Z",
          },
          {
            id: REPLY_MISSING,
            roomId: ROOM_MISSING_BASE,
            seq: 2,
            clientMessageId: null,
            author: { kind: "worker", id: WORKER_A, name: "alpha", avatar: null },
            text: "Alpha completed reply",
            mentions: [],
            replyToMessageId: TRIGGER_MISSING,
            invocationId: INV_MISSING,
            createdAt: "2026-12-17T12:01:00.000Z",
          },
        ],
        idempotencyIndex: [],
        canonicalMemberSafeMessageDigests: {
          [REPLY_MISSING]: canonicalContentDigest("Alpha completed reply"),
        },
      });
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_HEALTHY,
        nextSeq: 3,
        messages: [
          {
            id: TRIGGER_HEALTHY,
            roomId: ROOM_HEALTHY,
            seq: 1,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@beta check",
            mentions: [],
            replyToMessageId: null,
            invocationId: INV_HEALTHY,
            createdAt: "2026-12-17T12:00:00.000Z",
          },
          {
            id: REPLY_HEALTHY,
            roomId: ROOM_HEALTHY,
            seq: 2,
            clientMessageId: null,
            author: { kind: "worker", id: WORKER_B, name: "beta", avatar: null },
            text: "Beta completed reply",
            mentions: [],
            replyToMessageId: TRIGGER_HEALTHY,
            invocationId: INV_HEALTHY,
            createdAt: "2026-12-17T12:02:00.000Z",
          },
        ],
        idempotencyIndex: [],
        canonicalMemberSafeMessageDigests: {
          [REPLY_HEALTHY]: canonicalContentDigest("Beta completed reply"),
        },
      });
      const ackMissing = {
        workerId: WORKER_A,
        requestId: reqMissing,
        roomId: ROOM_MISSING_BASE,
        replyMessageId: REPLY_MISSING,
        replySeq: 2,
      };
      const ackHealthy = {
        workerId: WORKER_B,
        requestId: reqHealthy,
        roomId: ROOM_HEALTHY,
        replyMessageId: REPLY_HEALTHY,
        replySeq: 2,
      };
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_MISSING_BASE,
            kind: "group",
            title: "Missing Base",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:01:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Alpha completed reply",
            hasCanonicalPreview: true,
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_A,
                workerName: "alpha",
                allowMemberMentions: false,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
          {
            id: ROOM_HEALTHY,
            kind: "group",
            title: "Healthy Room",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:00:00.000Z",
            lastSeq: 1,
            lastMessagePreview: "@beta check",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_B,
                workerName: "beta",
                allowMemberMentions: false,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:00:00.000Z",
              },
            ],
          },
        ],
        invocations: [
          {
            id: INV_MISSING,
            roomId: ROOM_MISSING_BASE,
            triggerMessageId: TRIGGER_MISSING,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "alpha",
            status: "completed",
            replyMessageId: REPLY_MISSING,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:01:00.000Z",
          },
          {
            id: INV_HEALTHY,
            roomId: ROOM_HEALTHY,
            triggerMessageId: TRIGGER_HEALTHY,
            targetKind: "worker",
            workerId: WORKER_B,
            workerName: "beta",
            status: "completed",
            replyMessageId: REPLY_HEALTHY,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:02:00.000Z",
          },
        ],
        pendingAckRoomDeliveries: [ackMissing, ackHealthy],
      });

      // Remove `<ROOM_MISSING_BASE>.json` while keeping `<ROOM_MISSING_BASE>.workers.json` +
      // `index.json` + pending ack!
      await NodeFSP.rm(NodePath.join(store.roomsDir, `${ROOM_MISSING_BASE}.json`));

      const verified = await store.repairPendingAckRoomSummaries(HOST_ID, [ackMissing, ackHealthy]);
      expect(verified.has(pendingRecoveryEntryKey(ackMissing))).toBe(false);
      expect(verified.has(pendingRecoveryEntryKey(ackHealthy))).toBe(true);
    });
  });

  it("repairs unmerged sidecar sequences before mutating rooms and enforces strict pending-ack visibility rules (P2-1, P2-2)", async () => {
    await withTempDir(async (dir) => {
      const store = familyChatStore(dir);
      const ROOM_MUT = "aaaaaaaa-0000-4000-8000-000000000001";
      const ROOM_OWNER_LEFT = "aaaaaaaa-0000-4000-8000-000000000002";
      const ROOM_PRUNED = "aaaaaaaa-0000-4000-8000-000000000003";
      const MEMBER_ID = "bbbbbbbb-0000-4000-8000-000000000001";
      const WORKER_A = "a".repeat(64);
      const WORKER_B = "b".repeat(64);
      const TRIGGER_MUT = "cccccccc-0000-4000-8000-000000000001";
      const REPLY_MUT = "cccccccc-0000-4000-8000-000000000002";
      const HUMAN_MUT = "cccccccc-0000-4000-8000-000000000003";
      const INV_MUT = "dddddddd-0000-4000-8000-000000000001";
      const INV_LEFT = "dddddddd-0000-4000-8000-000000000002";
      const REPLY_LEFT = "cccccccc-0000-4000-8000-000000000010";
      const INV_PRUNED_MISSING_RECENT = "dddddddd-0000-4000-8000-000000000003";
      const REPLY_PRUNED_MISSING_RECENT = "cccccccc-0000-4000-8000-000000000011";
      const INV_PRUNED_AGED_OUT = "dddddddd-0000-4000-8000-000000000004";
      const REPLY_PRUNED_AGED_OUT = "cccccccc-0000-4000-8000-000000000012";
      const INV_LEGACY_UNKNOWN = "dddddddd-0000-4000-8000-000000000005";

      // 1. [P2-1] Worker reply at seq 2 exists in `<ROOM_MUT>.workers.json`, while
      //    `<ROOM_MUT>.json` still has `nextSeq: 2` (base write failed).
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_MUT,
        nextSeq: 3,
        messages: [
          {
            id: TRIGGER_MUT,
            roomId: ROOM_MUT,
            seq: 1,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@alpha check",
            mentions: [],
            replyToMessageId: null,
            invocationId: INV_MUT,
            createdAt: "2026-12-17T12:00:00.000Z",
          },
          {
            id: REPLY_MUT,
            roomId: ROOM_MUT,
            seq: 2,
            clientMessageId: null,
            author: { kind: "worker", id: WORKER_A, name: "alpha", avatar: null },
            text: "Recoverable worker reply at seq 2",
            mentions: [],
            replyToMessageId: TRIGGER_MUT,
            invocationId: INV_MUT,
            createdAt: "2026-12-17T12:01:00.000Z",
          },
        ],
        idempotencyIndex: [],
      });
      // Rewind ONLY `<ROOM_MUT>.json` `nextSeq` back to 2 (simulating base write failure):
      const mutBasePath = NodePath.join(store.roomsDir, `${ROOM_MUT}.json`);
      const mutBaseRaw = JSON.parse(await NodeFSP.readFile(mutBasePath, "utf8")) as Record<
        string,
        unknown
      >;
      await NodeFSP.writeFile(mutBasePath, JSON.stringify({ ...mutBaseRaw, nextSeq: 2 }), {
        mode: 0o600,
      });

      // Plain readRoomData does not write; writeRoomData directly without merging MUST refuse
      // to overwrite the unmerged sidecar reply!
      const staleRead = await store.readRoomData(HOST_ID, ROOM_MUT);
      expect(staleRead.nextSeq).toBe(2);
      await expect(
        store.writeRoomData(HOST_ID, {
          ...staleRead,
          nextSeq: 3,
          messages: [
            ...staleRead.messages,
            {
              id: HUMAN_MUT,
              roomId: ROOM_MUT,
              seq: 2,
              clientMessageId: null,
              author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
              text: "Clobber attempt at seq 2",
              mentions: [],
              replyToMessageId: null,
              invocationId: null,
              createdAt: "2026-12-17T12:02:00.000Z",
            },
          ],
        }),
      ).rejects.toThrow();

      // While `roomsDir` is read-only, `readRoomDataForMutation` MUST defer (fail) instead of
      // allowing a colliding allocation!
      await NodeFSP.chmod(store.roomsDir, 0o500);
      try {
        await expect(store.readRoomDataForMutation(HOST_ID, ROOM_MUT)).rejects.toThrow();
      } finally {
        await NodeFSP.chmod(store.roomsDir, 0o700);
      }

      // Once storage is writable, `readRoomDataForMutation` durably repairs `nextSeq = 3` and
      // exposes worker reply seq 2 so the subsequent human message takes seq 3 cleanly!
      const repairedForMut = await store.readRoomDataForMutation(HOST_ID, ROOM_MUT);
      expect(repairedForMut.nextSeq).toBe(3);
      expect(repairedForMut.messages.map((m) => m.seq)).toEqual([1, 2]);
      await store.writeRoomData(HOST_ID, {
        ...repairedForMut,
        nextSeq: 4,
        messages: [
          ...repairedForMut.messages,
          {
            id: HUMAN_MUT,
            roomId: ROOM_MUT,
            seq: 3,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "Human message safely at seq 3",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:02:00.000Z",
          },
        ],
      });
      const finalMut = await store.readRoomData(HOST_ID, ROOM_MUT);
      expect(finalMut.messages.map((m) => [m.seq, m.id])).toEqual([
        [1, TRIGGER_MUT],
        [2, REPLY_MUT],
        [3, HUMAN_MUT],
      ]);

      // 2. [P2-2] Strict pending-ack verification: owner-left missing-base, pruned missing-recent,
      //    and inconclusive legacy entries stay unverified; only genuinely aged-out seqs verify.
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_PRUNED,
        nextSeq: 7,
        messages: [
          {
            id: "cccccccc-0000-4000-8000-000000000020",
            roomId: ROOM_PRUNED,
            seq: 5,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "Retained seq 5",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:05:00.000Z",
          },
          {
            id: "cccccccc-0000-4000-8000-000000000021",
            roomId: ROOM_PRUNED,
            seq: 6,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "Retained seq 6",
            mentions: [],
            replyToMessageId: null,
            invocationId: null,
            createdAt: "2026-12-17T12:06:00.000Z",
          },
        ],
        idempotencyIndex: [],
      });

      const ackOwnerLeftMissingBase = {
        workerId: WORKER_A,
        requestId: `family-room-${INV_LEFT}`,
        roomId: ROOM_OWNER_LEFT,
        replyMessageId: REPLY_LEFT,
        replySeq: 2,
      };
      const ackMissingRecent = {
        workerId: WORKER_A,
        requestId: `family-room-${INV_PRUNED_MISSING_RECENT}`,
        roomId: ROOM_PRUNED,
        replyMessageId: REPLY_PRUNED_MISSING_RECENT,
        replySeq: 6,
      };
      const ackAgedOut = {
        workerId: WORKER_A,
        requestId: `family-room-${INV_PRUNED_AGED_OUT}`,
        roomId: ROOM_PRUNED,
        replyMessageId: REPLY_PRUNED_AGED_OUT,
        replySeq: 2,
      };
      const ackLegacyInconclusive = {
        workerId: WORKER_B,
        requestId: `family-room-${INV_LEGACY_UNKNOWN}`,
      };
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_OWNER_LEFT,
            kind: "group",
            title: "Owner Left Group",
            // Owner has left; group is still live with MEMBER_ID!
            participantIds: [MEMBER_ID],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:01:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Reply before owner left",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
          },
          {
            id: ROOM_PRUNED,
            kind: "group",
            title: "Pruned Room",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:00:00.000Z",
            lastActivityAt: "2026-12-17T12:06:00.000Z",
            lastSeq: 6,
            lastMessagePreview: "Retained seq 6",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
          },
        ],
        invocations: [
          {
            id: INV_PRUNED_MISSING_RECENT,
            roomId: ROOM_PRUNED,
            triggerMessageId: "cccccccc-0000-4000-8000-000000000020",
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "alpha",
            status: "completed",
            replyMessageId: REPLY_PRUNED_MISSING_RECENT,
            errorCode: null,
            createdAt: "2026-12-17T12:05:00.000Z",
            updatedAt: "2026-12-17T12:06:00.000Z",
          },
          {
            id: INV_PRUNED_AGED_OUT,
            roomId: ROOM_PRUNED,
            triggerMessageId: "cccccccc-0000-4000-8000-000000000020",
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "alpha",
            status: "completed",
            replyMessageId: REPLY_PRUNED_AGED_OUT,
            errorCode: null,
            createdAt: "2026-12-17T12:00:00.000Z",
            updatedAt: "2026-12-17T12:01:00.000Z",
          },
        ],
        pendingAckRoomDeliveries: [
          ackOwnerLeftMissingBase,
          ackMissingRecent,
          ackAgedOut,
          ackLegacyInconclusive,
        ],
      });

      const verified = await store.repairPendingAckRoomSummaries(HOST_ID, [
        ackOwnerLeftMissingBase,
        ackMissingRecent,
        ackAgedOut,
        ackLegacyInconclusive,
      ]);
      expect(verified.has(pendingRecoveryEntryKey(ackOwnerLeftMissingBase))).toBe(false);
      expect(verified.has(pendingRecoveryEntryKey(ackMissingRecent))).toBe(false);
      expect(verified.has(pendingRecoveryEntryKey(ackAgedOut))).toBe(true);
      expect(verified.has(pendingRecoveryEntryKey(ackLegacyInconclusive))).toBe(false);

      // 3. [P1] Missing `index.json` while recovery/worker files exist MUST fail closed without
      //    deleting `workers-index.json`, pruning `<roomId>.workers.json`, or verifying acks!
      const ROOM_INDEX_LOSS = "aaaaaaaa-0000-4000-8000-000000000004";
      const INV_INDEX_LOSS = "dddddddd-0000-4000-8000-000000000006";
      const TRIGGER_INDEX_LOSS = "cccccccc-0000-4000-8000-000000000030";
      const REPLY_INDEX_LOSS = "cccccccc-0000-4000-8000-000000000031";
      const ackIndexLoss = {
        workerId: WORKER_A,
        requestId: `family-room-${INV_INDEX_LOSS}`,
        roomId: ROOM_INDEX_LOSS,
        replyMessageId: REPLY_INDEX_LOSS,
        replySeq: 2,
      };
      await store.writeRoomData(HOST_ID, {
        version: 1,
        coordinatorId: HOST_ID,
        roomId: ROOM_INDEX_LOSS,
        nextSeq: 3,
        messages: [
          {
            id: TRIGGER_INDEX_LOSS,
            roomId: ROOM_INDEX_LOSS,
            seq: 1,
            clientMessageId: null,
            author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
            text: "@alpha check before index loss",
            mentions: [],
            replyToMessageId: null,
            invocationId: INV_INDEX_LOSS,
            createdAt: "2026-12-17T12:10:00.000Z",
          },
          {
            id: REPLY_INDEX_LOSS,
            roomId: ROOM_INDEX_LOSS,
            seq: 2,
            clientMessageId: null,
            author: { kind: "worker", id: WORKER_A, name: "alpha", avatar: null },
            text: "Worker reply intact across index loss",
            mentions: [],
            replyToMessageId: TRIGGER_INDEX_LOSS,
            invocationId: INV_INDEX_LOSS,
            createdAt: "2026-12-17T12:11:00.000Z",
          },
        ],
        idempotencyIndex: [],
      });
      await store.writeIndex(HOST_ID, {
        ...defaultStoredFamilyChatIndex(HOST_ID),
        rooms: [
          {
            id: ROOM_INDEX_LOSS,
            kind: "group",
            title: "Index Loss Room",
            participantIds: ["owner"],
            createdBy: "owner",
            createdAt: "2026-12-17T12:10:00.000Z",
            lastActivityAt: "2026-12-17T12:11:00.000Z",
            lastSeq: 2,
            lastMessagePreview: "Worker reply intact across index loss",
            assistantEnabled: false,
            readOnly: false,
            origin: null,
            workers: [
              {
                workerId: WORKER_A,
                workerName: "alpha",
                allowMemberMentions: false,
                joinedAfterSeq: 0,
                joinedAt: "2026-12-17T12:10:00.000Z",
              },
            ],
          },
        ],
        invocations: [
          {
            id: INV_INDEX_LOSS,
            roomId: ROOM_INDEX_LOSS,
            triggerMessageId: TRIGGER_INDEX_LOSS,
            targetKind: "worker",
            workerId: WORKER_A,
            workerName: "alpha",
            status: "completed",
            replyMessageId: REPLY_INDEX_LOSS,
            errorCode: null,
            createdAt: "2026-12-17T12:10:00.000Z",
            updatedAt: "2026-12-17T12:11:00.000Z",
          },
        ],
        pendingAckRoomDeliveries: [ackIndexLoss],
      });

      const indexBackup = await NodeFSP.readFile(store.indexPath, "utf8");
      await NodeFSP.rm(store.indexPath);
      await expect(store.readIndex(HOST_ID)).rejects.toThrow();
      await expect(
        store.reconcileOrphanedInvocationsWithDetails(HOST_ID, "2026-12-17T12:12:00.000Z"),
      ).rejects.toThrow();
      expect(await store.repairPendingAckRoomSummaries(HOST_ID, [ackIndexLoss])).toEqual(new Set());
      // Both `workers-index.json` and `<ROOM_INDEX_LOSS>.workers.json` MUST remain intact!
      await expect(NodeFSP.stat(store.workersIndexPath)).resolves.toBeDefined();
      await expect(NodeFSP.stat(store.roomWorkersFilePath(ROOM_INDEX_LOSS))).resolves.toBeDefined();
      const visibleAfterIndexLoss = await store.readRoomData(HOST_ID, ROOM_INDEX_LOSS);
      expect(visibleAfterIndexLoss.messages.some((m) => m.id === REPLY_INDEX_LOSS)).toBe(true);
      await NodeFSP.writeFile(store.indexPath, indexBackup, { mode: 0o600 });

      // 4. [P2 & P3] Startup enriches legacy pending ack provenance (`roomId`, `replyMessageId`,
      //    AND `replySeq` from a retained deleted-room sidecar) before pruning stale invocations
      //    and orphaned room sidecars for a genuinely deleted room.
      const ROOM_DELETED = "aaaaaaaa-0000-4000-8000-000000000005";
      const INV_DELETED_LEGACY = "dddddddd-0000-4000-8000-000000000007";
      const TRIGGER_DELETED = "cccccccc-0000-4000-8000-000000000032";
      const REPLY_DELETED = "cccccccc-0000-4000-8000-000000000033";
      const reqDeletedLegacy = `family-room-${INV_DELETED_LEGACY}`;
      await NodeFSP.writeFile(
        store.indexPath,
        JSON.stringify(defaultStoredFamilyChatIndex(HOST_ID)),
        { mode: 0o600 },
      );
      await NodeFSP.writeFile(
        store.roomWorkersFilePath(ROOM_DELETED),
        JSON.stringify({
          version: 1,
          coordinatorId: HOST_ID,
          roomId: ROOM_DELETED,
          workerMessages: [
            {
              id: REPLY_DELETED,
              roomId: ROOM_DELETED,
              seq: 4,
              clientMessageId: null,
              author: { kind: "worker", id: WORKER_A, name: "alpha", avatar: null },
              text: "Retained sidecar reply for deleted room",
              mentions: [],
              replyToMessageId: TRIGGER_DELETED,
              invocationId: INV_DELETED_LEGACY,
              createdAt: "2026-12-17T12:11:00.000Z",
            },
          ],
          workerMentionsByMessageId: {},
          workerMessageMetaById: {
            [REPLY_DELETED]: {
              invocationId: INV_DELETED_LEGACY,
              requestId: reqDeletedLegacy,
              sendKey: taskKey("direct-send", WORKER_A, reqDeletedLegacy),
            },
          },
        }),
        { mode: 0o600 },
      );
      await NodeFSP.writeFile(
        store.workersIndexPath,
        JSON.stringify({
          version: 1,
          coordinatorId: HOST_ID,
          roomWorkers: {},
          workerInvocations: [
            {
              id: INV_DELETED_LEGACY,
              roomId: ROOM_DELETED,
              triggerMessageId: TRIGGER_DELETED,
              targetKind: "worker",
              workerId: WORKER_A,
              workerName: "alpha",
              status: "completed",
              replyMessageId: REPLY_DELETED,
              errorCode: null,
              createdAt: "2026-12-17T12:10:00.000Z",
              updatedAt: "2026-12-17T12:11:00.000Z",
            },
          ],
          pendingAckRoomDeliveries: [{ workerId: WORKER_A, requestId: reqDeletedLegacy }],
        }),
        { mode: 0o600 },
      );

      const reconciledDeleted = await store.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:15:00.000Z",
      );
      expect(reconciledDeleted.pendingAckRoomDeliveries).toEqual([
        {
          workerId: WORKER_A,
          requestId: reqDeletedLegacy,
          roomId: ROOM_DELETED,
          replyMessageId: REPLY_DELETED,
          replySeq: 4,
        },
      ]);
      // Verify enriched provenance (`roomId`, `replyMessageId`, `replySeq`) survives in
      // `workers-index.json` even after stale invocation & orphan sidecar were pruned!
      const rawWorkersAfterReconcile = JSON.parse(
        await NodeFSP.readFile(store.workersIndexPath, "utf8"),
      ) as {
        workerInvocations: unknown[];
        pendingAckRoomDeliveries?: Array<Record<string, unknown>>;
      };
      expect(rawWorkersAfterReconcile.workerInvocations).toEqual([]);
      expect(rawWorkersAfterReconcile.pendingAckRoomDeliveries).toEqual([
        {
          workerId: WORKER_A,
          requestId: reqDeletedLegacy,
          roomId: ROOM_DELETED,
          replyMessageId: REPLY_DELETED,
          replySeq: 4,
        },
      ]);
      const verifiedAfterReconcile = await store.repairPendingAckRoomSummaries(
        HOST_ID,
        reconciledDeleted.pendingAckRoomDeliveries,
      );
      expect(
        verifiedAfterReconcile.has(
          pendingRecoveryEntryKey({ workerId: WORKER_A, requestId: reqDeletedLegacy }),
        ),
      ).toBe(true);
    });

    // 5. [P2 Fresh-store crash boundary] Writing the first room file on a brand-new store persists
    //    an empty base `index.json` first, so crashing before `writeIndex` never locks the store!
    await withTempDir(async (freshDir) => {
      const freshStore = familyChatStore(freshDir);
      const FIRST_ROOM = "aaaaaaaa-0000-4000-8000-000000000099";
      await freshStore.writeRoomData(HOST_ID, defaultStoredFamilyChatRoomData(HOST_ID, FIRST_ROOM));
      // Simulate crash BEFORE the caller runs `writeIndex` for `FIRST_ROOM`:
      await expect(NodeFSP.stat(freshStore.indexPath)).resolves.toBeDefined();
      const readAfterCrash = await freshStore.readIndex(HOST_ID);
      expect(readAfterCrash.rooms).toEqual([]);
      const reconcileAfterCrash = await freshStore.reconcileOrphanedInvocationsWithDetails(
        HOST_ID,
        "2026-12-17T12:20:00.000Z",
      );
      expect(reconcileAfterCrash.count).toBe(0);
    });
  });
});
