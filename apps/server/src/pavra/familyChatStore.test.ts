// oxlint-disable effecttsgo/node-builtin-import -- Verify private 0700/0600 permissions, symlink refusal, atomic file budgets, and orphan reconciliation on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_FILES_TOTAL_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
} from "@t3tools/contracts";

import {
  defaultStoredFamilyChatIndex,
  defaultStoredFamilyChatRoomData,
  familyChatStore,
  isFamilyChatStoreError,
} from "./familyChatStore.ts";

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
});
