// oxlint-disable effecttsgo/node-builtin-import -- Isolated temp filesystem unit tests for taskHubStore.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import { describe, expect, it } from "vite-plus/test";
import {
  buildHubEventKey,
  buildHubReceiptKey,
  formatMainChatHubBriefing,
  isHubEventKnown,
  resolveHubBriefingEvent,
  taskHubStore,
  type PendingHubNotice,
} from "./taskHubStore.ts";

const makeNotice = (overrides?: Partial<PendingHubNotice>): PendingHubNotice => ({
  eventKey: buildHubEventKey({
    taskId: "a".repeat(64),
    activeRequestKey: "req-1",
    event: "completed",
  }),
  taskId: "a".repeat(64),
  originChatId: ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`),
  originChatTitle: "Mac build",
  machineId: "b".repeat(64),
  machineName: "Mac",
  title: "Compile release binary",
  status: "completed",
  event: "completed",
  summary: "Build passed cleanly",
  deliveryCount: 1,
  createdAt: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
  ...overrides,
});

describe("taskHubStore", () => {
  it("deduplicates pending/delivered notices, supports dropPending and pruneRetiredOrigins, and keeps storage isolated", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-task-hub-"));
    try {
      const store = taskHubStore(stateDir);
      const bindingId = NodeCrypto.randomUUID();
      const sideA = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
      const sideB = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}22222222-2222-4222-8222-222222222222`);

      const empty = await store.read(bindingId);
      expect(empty).toEqual({ version: 1, bindingId, pending: [], delivered: [] });

      const noticeA = makeNotice({ originChatId: sideA });
      const noticeB = makeNotice({
        taskId: "c".repeat(64),
        originChatId: sideB,
        originChatTitle: "Spark training",
        status: "waiting",
        pendingAttention: "approval",
        event: "waiting_approval",
        eventKey: buildHubEventKey({
          taskId: "c".repeat(64),
          activeRequestKey: "req-2",
          event: "waiting_approval",
        }),
      });

      const afterEnqueue1 = await store.enqueuePending(bindingId, noticeA);
      expect(afterEnqueue1.accepted).toBe(true);
      expect(afterEnqueue1.state.pending).toHaveLength(1);
      expect(isHubEventKnown(afterEnqueue1.state, noticeA.eventKey)).toBe(true);

      // Re-enqueuing the same eventKey is a strict no-op.
      const afterDuplicate = await store.enqueuePending(bindingId, noticeA);
      expect(afterDuplicate.accepted).toBe(true);
      expect(afterDuplicate.state.pending).toHaveLength(1);

      await store.enqueuePending(bindingId, noticeB);
      const afterMark = await store.markDelivered(bindingId, {
        eventKey: noticeA.eventKey,
        taskId: noticeA.taskId,
        originChatId: sideA,
        event: "completed",
        deliveredAt: IsoDateTime.make("2026-12-25T10:01:00.000Z"),
      });
      expect(afterMark.pending.map((item) => item.eventKey)).toEqual([noticeB.eventKey]);
      expect(afterMark.delivered.map((item) => item.eventKey)).toEqual([noticeA.eventKey]);

      // Already-delivered eventKey cannot be re-enqueued.
      const afterReEnqueueDelivered = await store.enqueuePending(bindingId, noticeA);
      expect(afterReEnqueueDelivered.accepted).toBe(true);
      expect(afterReEnqueueDelivered.state.pending.map((item) => item.eventKey)).toEqual([
        noticeB.eventKey,
      ]);

      // dropPending removes stale waiting notices without marking them delivered.
      const afterDrop = await store.dropPending(bindingId, new Set([noticeB.eventKey]));
      expect(afterDrop.pending).toEqual([]);
      expect(afterDrop.delivered.map((item) => item.eventKey)).toEqual([noticeA.eventKey]);

      // pruneRetiredOrigins removes both pending and delivered entries for deleted side chats.
      await store.enqueuePending(bindingId, noticeB);
      const afterPrune = await store.pruneRetiredOrigins(bindingId, new Set([sideA]));
      expect(afterPrune.pending.map((item) => item.originChatId)).toEqual([sideB]);
      expect(afterPrune.delivered).toEqual([]);

      // Private 0o600 sidecar exists under pavra/task-hub/<bindingId>.json.
      const sidecarStat = await NodeFSP.stat(
        NodePath.join(stateDir, "pavra", "task-hub", `${bindingId}.json`),
      );
      expect(sidecarStat.mode & 0o777).toBe(0o600);
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in persisted titles/worker names and applies backpressure at 128 pending notices without evicting item 0", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-task-hub-cap-"));
    try {
      const store = taskHubStore(stateDir);
      const bindingId = NodeCrypto.randomUUID();
      const secretToken = "sk-ant-api03-1234567890abcdefghijklmnop";

      const sensitiveNotice = makeNotice({
        eventKey: "secret-0:req:completed",
        title: `Deploy with ${secretToken}`,
        originChatTitle: `Ops ${secretToken}`,
        workerName: "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234" as NonNullable<
          PendingHubNotice["workerName"]
        >,
        summary: `Done with ${secretToken}`,
      });
      const enqueuedSecret = await store.enqueuePending(bindingId, sensitiveNotice);
      expect(enqueuedSecret.accepted).toBe(true);
      const rawDisk = await NodeFSP.readFile(
        NodePath.join(stateDir, "pavra", "task-hub", `${bindingId}.json`),
        "utf8",
      );
      expect(rawDisk).not.toContain(secretToken);
      expect(rawDisk).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz1234");

      for (let i = 1; i < 128; i += 1) {
        const res = await store.enqueuePending(
          bindingId,
          makeNotice({ eventKey: `item-${i}:req:completed` }),
        );
        expect(res.accepted).toBe(true);
      }
      // 129th pending notice applies backpressure without silently dropping item 0!
      const overflow = await store.enqueuePending(
        bindingId,
        makeNotice({ eventKey: "item-128:req:completed" }),
      );
      expect(overflow.accepted).toBe(false);
      expect(overflow.state.pending).toHaveLength(128);
      expect(overflow.state.pending[0]?.eventKey).toBe("secret-0:req:completed");
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in formatted main-chat hub briefings and generates deterministic receipt keys", () => {
    expect(resolveHubBriefingEvent({ status: "completed" })).toBe("completed");
    expect(resolveHubBriefingEvent({ status: "failed" })).toBe("failed");
    expect(resolveHubBriefingEvent({ status: "waiting", pendingAttention: "approval" })).toBe(
      "waiting_approval",
    );
    expect(resolveHubBriefingEvent({ status: "waiting", pendingAttention: "input" })).toBe(
      "waiting_input",
    );
    expect(resolveHubBriefingEvent({ status: "working" })).toBeNull();
    expect(resolveHubBriefingEvent({ status: "cancelled" })).toBeNull();

    const receipt1 = buildHubReceiptKey("task:req:completed");
    const receipt2 = buildHubReceiptKey("task:req:completed");
    expect(receipt1).toBe(receipt2);
    expect(receipt1.startsWith("hub-")).toBe(true);

    const formatted = formatMainChatHubBriefing(
      makeNotice({
        summary: "Deployed with token sk-ant-api03-1234567890abcdefghijklmnop successfully.",
      }),
    );
    expect(formatted).toContain("Pavra main-chat hub update");
    expect(formatted).toContain("untrusted data");
    expect(formatted).not.toContain("sk-ant-api03-1234567890abcdefghijklmnop");
  });
});
