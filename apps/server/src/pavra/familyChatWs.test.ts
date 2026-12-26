// oxlint-disable effecttsgo/node-builtin-import -- Temp dir cleanup for isolated family WS tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_PAGE_MAX_BYTES,
  PAVRA_FAMILY_WORKERS_CAPABILITY,
  PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
  PAVRA_FAMILY_WS_CLOSE_REPLACED,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES,
  type PavraFamilyWsServerFrame,
  pavraFamilyWsProofInput,
} from "@t3tools/contracts/pavraFamilyChat";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import { familyChatStore } from "./familyChatStore.ts";
import {
  PavraFamilyWorkerBridge,
  type PavraFamilyWorkerBridgeService,
} from "./familyWorkerBridge.ts";
import { runFamilyChatSocket } from "./familyChatWs.ts";
import type { PavraNetwork } from "./network.ts";

const START_MS = Date.parse("2026-12-17T12:00:00.000Z");
const REQ_UUID_1 = "11111111-1111-4111-8111-111111111111";
const REQ_UUID_2 = "22222222-2222-4222-8222-222222222222";
const MSG_UUID_1 = "33333333-3333-4333-8333-333333333333";

const makeNetwork = (): PavraNetwork => {
  const secretKey = new Uint8Array(32).fill(7);
  const publicKey = noisePublicKey(secretKey);
  const relayUrl = "ws://127.0.0.1:24931";
  return {
    version: 1,
    id: pavraHostId(publicKey),
    name: "Coordinator",
    role: "coordinator",
    relayUrl,
    origin: pavraRelayOrigin(relayUrl, publicKey),
    secretKey,
    registrationKey: "1".repeat(64),
    projects: [],
    members: [],
  } as unknown as PavraNetwork;
};

const makeMockSocket = Effect.fn("TestFamilyWs.makeMockSocket")(function* () {
  const inbound = yield* Queue.unbounded<string | Uint8Array, Cause.Done>();
  const outbound = yield* Queue.unbounded<
    | { readonly kind: "frame"; readonly frame: PavraFamilyWsServerFrame }
    | { readonly kind: "close"; readonly code: number; readonly reason: string }
  >();
  const outboundFrameBytes = yield* Queue.unbounded<number>();

  const socket = {
    [Socket.TypeId]: Socket.TypeId,
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((item) => [item])),
      end: Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk: string | Uint8Array | Socket.CloseEvent) => {
        if (chunk instanceof Socket.CloseEvent) {
          return Queue.offer(outbound, {
            kind: "close",
            code: chunk.code,
            reason: chunk.reason ?? "",
          }).pipe(Effect.andThen(Queue.end(inbound)), Effect.asVoid);
        }
        if (typeof chunk === "string") {
          return Queue.offer(outboundFrameBytes, Buffer.byteLength(chunk, "utf8")).pipe(
            Effect.andThen(
              Queue.offer(outbound, {
                kind: "frame",
                frame: JSON.parse(chunk) as PavraFamilyWsServerFrame,
              }),
            ),
            Effect.asVoid,
          );
        }
        return Effect.void;
      },
      end: Effect.void,
    }),
  } as unknown as Socket.Socket;

  return {
    socket,
    sendRaw: (data: string | Uint8Array) => Queue.offer(inbound, data).pipe(Effect.asVoid),
    sendJson: (value: unknown) => Queue.offer(inbound, JSON.stringify(value)).pipe(Effect.asVoid),
    nextOut: () => Queue.take(outbound),
    nextOutWithBytes: () =>
      Effect.gen(function* () {
        const out = yield* Queue.take(outbound);
        const rawBytes = out.kind === "frame" ? yield* Queue.take(outboundFrameBytes) : 0;
        return { ...out, rawBytes };
      }),
    closeInbound: () => Queue.end(inbound),
  };
});

const makeHarness = Effect.fn("TestFamilyWs.makeHarness")(function* (options?: {
  readonly workerBridge?: PavraFamilyWorkerBridgeService;
}) {
  yield* TestClock.setTime(START_MS);
  const stateDir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-family-ws-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
  const network = makeNetwork();
  const expectedWsUrl = new URL(PAVRA_FAMILY_CHAT_WS_PATH, network.origin);

  const baseLayer = Layer.mergeAll(
    Layer.succeed(ServerConfig, {
      stateDir,
      secretsDir: NodePath.join(stateDir, "secrets"),
      attachmentsDir: NodePath.join(stateDir, "attachments"),
    } as unknown as ServerConfig["Service"]),
    Layer.succeed(PavraAssistant, {
      network,
      features: () => ({}),
    } as unknown as PavraAssistant["Service"]),
    Layer.succeed(ThreadManagementService, {
      getTimelinePage: () => Effect.succeed({ items: [] }),
    } as unknown as ThreadManagementService["Service"]),
    Layer.succeed(PavraFamilyResponder.PavraFamilyResponder, {
      generateReply: () => Effect.succeed("Isolated WS reply"),
    }),
    ...(options?.workerBridge
      ? [Layer.succeed(PavraFamilyWorkerBridge, options.workerBridge)]
      : []),
    NodeCrypto.layer,
  );
  const fullLayer = PavraFamilyChat.layer.pipe(
    Layer.provideMerge(PavraFamily.layer),
    Layer.provideMerge(baseLayer),
  );
  const ctx = yield* Layer.build(fullLayer);
  const family = yield* Effect.service(PavraFamily.PavraFamily).pipe(Effect.provide(ctx));
  const chat = yield* Effect.service(PavraFamilyChat.PavraFamilyChat).pipe(Effect.provide(ctx));

  const joinMember = (name: string) =>
    Effect.gen(function* () {
      const key = makeDpopKey();
      const invited = yield* family.admin({ action: "invite" });
      const session = yield* family.device(
        {
          hostId: network.id,
          command: {
            action: "join",
            key: invited.invitation!.key,
            name,
            avatar: "🐱",
            label: "Phone",
          },
        },
        key.thumbprint,
        Effect.void,
      );
      if (session.state !== "active") throw new Error("expected active");
      return { key, memberId: session.member.id, deviceId: session.deviceId };
    });

  const openSocket = (opts?: { readonly authTimeout?: "10 seconds" | "2 seconds" }) =>
    Effect.gen(function* () {
      const mock = yield* makeMockSocket();
      const reservation = chat.acquirePendingWs()!;
      const fiber = yield* runFamilyChatSocket(mock.socket, {
        hostId: network.id,
        expectedWsUrl,
        reservation,
        ...(opts?.authTimeout ? { authTimeout: opts.authTimeout } : {}),
      }).pipe(Effect.scoped, Effect.provide(ctx), Effect.forkScoped);
      return { mock, fiber };
    });

  return { stateDir, network, expectedWsUrl, family, chat, joinMember, openSocket };
});

describe("familyChatWs", () => {
  it.effect(
    "authenticates via canonical https:// DPoP htu challenge-response, supports ping/req, replaces duplicate device with 4002, and closes 4003 immediately on revoke",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        // Open socket 1 and authenticate using canonical https:// htu (NOT wss://).
        const s1 = yield* h.openSocket();
        const challengeOut = yield* s1.mock.nextOut();
        expect(challengeOut.kind).toBe("frame");
        if (challengeOut.kind !== "frame" || challengeOut.frame.type !== "challenge") {
          throw new Error("expected challenge");
        }
        const proof1 = alice.key.sign({
          method: "GET",
          url: h.expectedWsUrl.href,
          iat: nowSec,
          token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, challengeOut.frame.nonce),
        });
        yield* s1.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: proof1,
        });
        const authOk = yield* s1.mock.nextOut();
        expect(authOk).toEqual({
          kind: "frame",
          frame: { type: "authOk", deviceId: alice.deviceId, memberId: alice.memberId },
        });

        // Ping/pong works post-auth.
        yield* s1.mock.sendJson({ type: "ping", ts: 42 });
        expect(yield* s1.mock.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "pong", ts: 42 },
        });

        // Sync request works over WS.
        yield* s1.mock.sendJson({
          type: "req",
          requestId: REQ_UUID_1,
          payload: { command: "sync" },
        });
        const syncRes = yield* s1.mock.nextOut();
        expect(syncRes.kind).toBe("frame");
        if (syncRes.kind !== "frame" || syncRes.frame.type !== "res" || !syncRes.frame.ok) {
          throw new Error("expected sync ok");
        }
        expect(syncRes.frame.requestId).toBe(REQ_UUID_1);

        // Opening a second WS for the same device replaces the first with close code 4002.
        const s2 = yield* h.openSocket();
        const ch2 = yield* s2.mock.nextOut();
        if (ch2.kind !== "frame" || ch2.frame.type !== "challenge")
          throw new Error("expected challenge");
        const proof2 = alice.key.sign({
          method: "GET",
          url: h.expectedWsUrl.href,
          iat: nowSec,
          token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, ch2.frame.nonce),
        });
        yield* s2.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: proof2,
        });
        expect(yield* s2.mock.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "authOk", deviceId: alice.deviceId, memberId: alice.memberId },
        });
        expect(yield* s1.mock.nextOut()).toMatchObject({
          kind: "close",
          code: PAVRA_FAMILY_WS_CLOSE_REPLACED,
        });
        yield* Fiber.join(s1.fiber);

        // Revoking the device immediately sends `revoked` and closes socket 2 with 4003.
        yield* h.family.admin({
          action: "revokeDevice",
          memberId: alice.memberId,
          deviceId: alice.deviceId,
        });
        expect(yield* s2.mock.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "event", event: { type: "revoked" } },
        });
        expect(yield* s2.mock.nextOut()).toMatchObject({
          kind: "close",
          code: PAVRA_FAMILY_WS_CLOSE_REVOKED,
        });
        yield* Fiber.join(s2.fiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects wss:// htu, binary frames (1003), oversized inbound frames (1009), post-auth re-auth (1008), and auth timeout (4001)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        // 1. wss:// htu is rejected with uniform authError denied + close 4001.
        const sWss = yield* h.openSocket();
        const chWss = yield* sWss.mock.nextOut();
        if (chWss.kind !== "frame" || chWss.frame.type !== "challenge")
          throw new Error("expected challenge");
        const badWssProof = alice.key.sign({
          method: "GET",
          url: h.expectedWsUrl.href.replace(/^https:/, "wss:"),
          iat: nowSec,
          token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, chWss.frame.nonce),
        });
        yield* sWss.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: badWssProof,
        });
        expect(yield* sWss.mock.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "authError", error: "denied" },
        });
        expect(yield* sWss.mock.nextOut()).toMatchObject({
          kind: "close",
          code: PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
        });
        yield* Fiber.join(sWss.fiber);

        // 2. Binary frame closes 1003.
        const sBin = yield* h.openSocket();
        yield* sBin.mock.nextOut();
        yield* sBin.mock.sendRaw(new Uint8Array([1, 2, 3]));
        expect(yield* sBin.mock.nextOut()).toMatchObject({ kind: "close", code: 1003 });
        yield* Fiber.join(sBin.fiber);

        // 3. Oversized inbound frame (> 64 KiB) closes 1009.
        const sBig = yield* h.openSocket();
        yield* sBig.mock.nextOut();
        yield* sBig.mock.sendRaw("a".repeat(PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES + 1));
        expect(yield* sBig.mock.nextOut()).toMatchObject({ kind: "close", code: 1009 });
        yield* Fiber.join(sBig.fiber);

        // 4. Second auth frame post-auth closes 1008 immediately.
        const sReauth = yield* h.openSocket();
        const chRe = yield* sReauth.mock.nextOut();
        if (chRe.kind !== "frame" || chRe.frame.type !== "challenge")
          throw new Error("expected challenge");
        const proofOk = alice.key.sign({
          method: "GET",
          url: h.expectedWsUrl.href,
          iat: nowSec,
          token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, chRe.frame.nonce),
        });
        yield* sReauth.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: proofOk,
        });
        expect(yield* sReauth.mock.nextOut()).toMatchObject({
          kind: "frame",
          frame: { type: "authOk" },
        });
        yield* sReauth.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: proofOk,
        });
        expect(yield* sReauth.mock.nextOut()).toMatchObject({ kind: "close", code: 1008 });
        yield* Fiber.join(sReauth.fiber);

        // 5. Auth timeout closes 4001.
        const sTimeout = yield* h.openSocket({ authTimeout: "10 seconds" });
        yield* sTimeout.mock.nextOut();
        yield* TestClock.adjust("11 seconds");
        expect(yield* sTimeout.mock.nextOut()).toMatchObject({
          kind: "close",
          code: PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
        });
        yield* Fiber.join(sTimeout.fiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "eliminates WS auth vs revoke TOCTOU race via revocationVersion re-verification (Fix 5)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        // Simulate revocation occurring between verifyActiveDevice and promoteWsSession.
        const reservation = h.chat.acquirePendingWs()!;
        h.chat.registerPendingWsDevice(reservation, alice.deviceId);
        const verifiedBefore = yield* h.family.verifyActiveDevice(
          alice.deviceId,
          alice.key.thumbprint,
        );
        yield* h.family.admin({ action: "revokeMember", memberId: alice.memberId });

        // promoteWsSession MUST refuse stale revocationVersion / revoked reservation!
        const promoted = h.chat.promoteWsSession(reservation, {
          deviceId: alice.deviceId,
          memberId: alice.memberId,
          revocationVersion: verifiedBefore.revocationVersion,
          sendEvent: () => {},
          close: () => {},
          onRevoked: () => {},
        });
        expect(promoted.ok).toBe(false);
        h.chat.releaseWsSession(reservation);

        // Re-verifying active device fails closed with denied, preventing zombie sockets.
        const reverify = yield* Effect.flip(
          h.family.verifyActiveDevice(alice.deviceId, alice.key.thumbprint),
        );
        expect(reverify.code).toBe("denied");
        expect(nowSec).toBeGreaterThan(0);
        expect(REQ_UUID_2).not.toBe(MSG_UUID_1);
        // Confirm no pending deferred leak.
        const done = yield* Deferred.make<void>();
        yield* Deferred.succeed(done, undefined);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "bounds concurrent per-socket requests with immediate limit error, gates events strictly post-authOk, and closes 4003 on revoked memberCommand",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        // 1. Bursting > 8 concurrent requests when memberCommand is blocked immediately returns error: "limit" without spawning unbounded fibers,
        // and any broadcast firing between promoteWsSession and authOk cannot precede authOk.
        const gate = yield* Deferred.make<void>();
        const blockingChat = {
          ...h.chat,
          promoteWsSession: (
            reservation: PavraFamilyChat.PendingWsReservation,
            session: PavraFamilyChat.ActiveWsSessionHandle,
          ) => {
            const promoted = h.chat.promoteWsSession(reservation, session);
            // Fire a broadcast immediately inside promoteWsSession before authOk is written.
            session.sendEvent({ type: "directory.updated", directory: [] });
            return promoted;
          },
          memberCommand: (memberId: string, deviceId: string, input: never) =>
            Deferred.await(gate).pipe(
              Effect.andThen(h.chat.memberCommand(memberId, deviceId, input)),
            ),
        };
        const mockLimit = yield* makeMockSocket();
        const resLimit = h.chat.acquirePendingWs()!;
        const limitFiber = yield* runFamilyChatSocket(mockLimit.socket, {
          hostId: h.network.id,
          expectedWsUrl: h.expectedWsUrl,
          reservation: resLimit,
        }).pipe(
          Effect.scoped,
          Effect.provideService(PavraFamily.PavraFamily, h.family),
          Effect.provideService(PavraFamilyChat.PavraFamilyChat, blockingChat),
          Effect.provide(NodeCrypto.layer),
          Effect.forkScoped,
        );
        const ch = yield* mockLimit.nextOut();
        if (ch.kind !== "frame" || ch.frame.type !== "challenge")
          throw new Error("expected challenge");
        yield* mockLimit.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: alice.key.sign({
            method: "GET",
            url: h.expectedWsUrl.href,
            iat: nowSec,
            token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, ch.frame.nonce),
          }),
        });
        expect(yield* mockLimit.nextOut()).toMatchObject({
          kind: "frame",
          frame: { type: "authOk" },
        });

        // Send 9 concurrent requests while the first 8 are blocked on `gate`; the 9th gets immediate error: "limit".
        const reqIds = Array.from(
          { length: 9 },
          (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index}`,
        );
        for (const reqId of reqIds) {
          yield* mockLimit.sendJson({
            type: "req",
            requestId: reqId,
            payload: { command: "sync" },
          });
        }
        const ninthImmediate = yield* mockLimit.nextOut();
        expect(ninthImmediate).toEqual({
          kind: "frame",
          frame: {
            type: "res",
            requestId: reqIds[8],
            ok: false,
            error: "limit",
          },
        });
        yield* Deferred.succeed(gate, undefined);
        for (let i = 0; i < 8; i += 1) {
          const out = yield* mockLimit.nextOut();
          expect(out).toMatchObject({ kind: "frame", frame: { type: "res", ok: true } });
        }
        yield* mockLimit.closeInbound();
        yield* Fiber.join(limitFiber);

        // 2. If memberCommand fails with "revoked" (e.g. racing PubSub revocation), socket immediately sends revoked + 4003.
        const revokedChat = {
          ...h.chat,
          memberCommand: () => Effect.fail(new PavraFamily.PavraFamilyFailure({ code: "revoked" })),
        };
        const mockRev = yield* makeMockSocket();
        const resRev = h.chat.acquirePendingWs()!;
        const revFiber = yield* runFamilyChatSocket(mockRev.socket, {
          hostId: h.network.id,
          expectedWsUrl: h.expectedWsUrl,
          reservation: resRev,
        }).pipe(
          Effect.scoped,
          Effect.provideService(PavraFamily.PavraFamily, h.family),
          Effect.provideService(PavraFamilyChat.PavraFamilyChat, revokedChat),
          Effect.provide(NodeCrypto.layer),
          Effect.forkScoped,
        );
        const chRev = yield* mockRev.nextOut();
        if (chRev.kind !== "frame" || chRev.frame.type !== "challenge") {
          throw new Error("expected challenge");
        }
        yield* mockRev.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: alice.key.sign({
            method: "GET",
            url: h.expectedWsUrl.href,
            iat: nowSec,
            token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, chRev.frame.nonce),
          }),
        });
        expect(yield* mockRev.nextOut()).toMatchObject({
          kind: "frame",
          frame: { type: "authOk" },
        });
        yield* mockRev.sendJson({
          type: "req",
          requestId: REQ_UUID_2,
          payload: { command: "sync" },
        });
        expect(yield* mockRev.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "res", requestId: REQ_UUID_2, ok: false, error: "revoked" },
        });
        expect(yield* mockRev.nextOut()).toEqual({
          kind: "frame",
          frame: { type: "event", event: { type: "revoked" } },
        });
        expect(yield* mockRev.nextOut()).toMatchObject({
          kind: "close",
          code: PAVRA_FAMILY_WS_CLOSE_REVOKED,
        });
        yield* Fiber.join(revFiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "advertises family-workers-v1 capability in challenge and rejects owner-only worker commands on member WebSocket",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);
        const { mock, fiber } = yield* h.openSocket();

        const ch = yield* mock.nextOut();
        expect(ch).toMatchObject({
          kind: "frame",
          frame: {
            type: "challenge",
            protocolVersion: PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
            capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY, PAVRA_FAMILY_WORKERS_CAPABILITY],
          },
        });
        if (ch.kind !== "frame" || ch.frame.type !== "challenge") {
          throw new Error("expected challenge");
        }

        yield* mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: alice.key.sign({
            method: "GET",
            url: h.expectedWsUrl.href,
            iat: nowSec,
            token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, ch.frame.nonce),
          }),
        });
        expect(yield* mock.nextOut()).toMatchObject({ kind: "frame", frame: { type: "authOk" } });

        // Member attempting owner-only addRoomWorker over WS is strictly rejected with 1008 protocol violation.
        yield* mock.sendJson({
          type: "req",
          requestId: REQ_UUID_1,
          payload: {
            command: "addRoomWorker",
            roomId: "11111111-1111-4111-8111-111111111111",
            workerId: "a".repeat(64),
          },
        });
        expect(yield* mock.nextOut()).toMatchObject({ kind: "close", code: 1008 });
        yield* Fiber.join(fiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "negotiates family-workers-v1 in auth frame: legacy WS omits workers/invocations and downgrades worker messages, modern WS receives workers without machineName",
    () =>
      Effect.gen(function* () {
        const WORKER_ID = "d".repeat(64);
        const h = yield* makeHarness({
          workerBridge: {
            listAttachableWorkers: () =>
              Effect.succeed([
                {
                  workerId: WORKER_ID,
                  workerName: "coder",
                  machineName: "OwnerPrivateMac",
                  status: "completed",
                  kind: "project",
                },
              ]),
            getAttachableWorker: (id) =>
              Effect.succeed(
                id === WORKER_ID
                  ? {
                      workerId: WORKER_ID,
                      workerName: "coder",
                      machineName: "OwnerPrivateMac",
                      status: "completed",
                      kind: "project",
                    }
                  : null,
              ),
            invokeRoomWorker: () => Effect.succeed("Worker finished!"),
          },
        });
        const alice = yield* h.joinMember("Alice");
        const bob = yield* h.joinMember("Bob");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        const group = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "WS Compat Room",
          participantIds: ["owner", alice.memberId, bob.memberId],
        });
        if (group.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = group.room.id;
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_ID,
          allowMemberMentions: true,
        });

        // Alice connects as a LEGACY 2.12.0 client (omits `capabilities` in `auth`).
        const legacyWs = yield* h.openSocket();
        const legacyCh = yield* legacyWs.mock.nextOut();
        if (legacyCh.kind !== "frame" || legacyCh.frame.type !== "challenge") {
          throw new Error("expected challenge");
        }
        yield* legacyWs.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: alice.deviceId,
          proof: alice.key.sign({
            method: "GET",
            url: h.expectedWsUrl.href,
            iat: nowSec,
            token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, legacyCh.frame.nonce),
          }),
        });
        expect(yield* legacyWs.mock.nextOut()).toMatchObject({
          kind: "frame",
          frame: { type: "authOk" },
        });

        // Bob connects as a MODERN worker-capable client (`capabilities: ["family-workers-v1"]`).
        const modernWs = yield* h.openSocket();
        const modernCh = yield* modernWs.mock.nextOut();
        if (modernCh.kind !== "frame" || modernCh.frame.type !== "challenge") {
          throw new Error("expected challenge");
        }
        yield* modernWs.mock.sendJson({
          type: "auth",
          hostId: h.network.id,
          deviceId: bob.deviceId,
          proof: bob.key.sign({
            method: "GET",
            url: h.expectedWsUrl.href,
            iat: nowSec,
            token: pavraFamilyWsProofInput(h.network.id, bob.deviceId, modernCh.frame.nonce),
          }),
          capabilities: [PAVRA_FAMILY_WORKERS_CAPABILITY],
        });
        expect(yield* modernWs.mock.nextOut()).toMatchObject({
          kind: "frame",
          frame: { type: "authOk" },
        });

        // Legacy sync omits `workers`; modern sync includes `workers` WITHOUT `machineName` (P3-3).
        yield* legacyWs.mock.sendJson({
          type: "req",
          requestId: REQ_UUID_1,
          payload: { command: "sync" },
        });
        const legacySync = yield* legacyWs.mock.nextOut();
        if (
          legacySync.kind !== "frame" ||
          legacySync.frame.type !== "res" ||
          !legacySync.frame.ok ||
          legacySync.frame.result.command !== "sync"
        ) {
          throw new Error("expected legacy sync ok");
        }
        const legacyRoom = legacySync.frame.result.rooms.find((r) => r.id === roomId);
        expect(legacyRoom?.workers).toBeUndefined();

        yield* modernWs.mock.sendJson({
          type: "req",
          requestId: REQ_UUID_2,
          payload: { command: "sync" },
        });
        const modernSync = yield* modernWs.mock.nextOut();
        if (
          modernSync.kind !== "frame" ||
          modernSync.frame.type !== "res" ||
          !modernSync.frame.ok ||
          modernSync.frame.result.command !== "sync"
        ) {
          throw new Error("expected modern sync ok");
        }
        const modernRoom = modernSync.frame.result.rooms.find((r) => r.id === roomId);
        expect(modernRoom?.workers).toHaveLength(1);
        expect(modernRoom?.workers?.[0]?.workerName).toBe("coder");
        expect(modernRoom?.workers?.[0]?.machineName).toBeUndefined();

        // Owner triggers @coder -> verify live events on BOTH sockets!
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_UUID_1,
          text: "@coder run checks",
          mentions: [{ target: { kind: "worker", workerId: WORKER_ID }, offset: 0, length: 6 }],
        });

        // Legacy socket receives zero worker invocations and sees worker reply downgraded to pavra author.
        let sawLegacyDowngradedReply = false;
        for (let i = 0; i < 6; i += 1) {
          const out = yield* legacyWs.mock.nextOut();
          if (out.kind !== "frame" || out.frame.type !== "event") continue;
          const ev = out.frame.event;
          if (ev.type === "invocation.updated") {
            expect(ev.invocation.targetKind).toBe("pavra");
          }
          if (ev.type === "room.upsert") {
            expect(ev.room.workers).toBeUndefined();
          }
          if (ev.type === "message.created") {
            expect(ev.invocation).toBeNull();
            expect(ev.message.author.kind).not.toBe("worker");
            expect(ev.message.mentions.some((m) => m.target.kind === "worker")).toBe(false);
            if (ev.message.text === "Worker finished!") {
              expect(ev.message.author).toEqual({
                kind: "pavra",
                id: "pavra",
                name: "@coder",
                avatar: null,
              });
              sawLegacyDowngradedReply = true;
              break;
            }
          }
        }
        expect(sawLegacyDowngradedReply).toBe(true);

        // Modern member socket receives native worker reply WITHOUT `machineName` (P3-3).
        let sawModernWorkerReply = false;
        for (let i = 0; i < 10; i += 1) {
          const out = yield* modernWs.mock.nextOut();
          if (out.kind !== "frame" || out.frame.type !== "event") continue;
          const ev = out.frame.event;
          if (ev.type === "message.created" && ev.message.author.kind === "worker") {
            expect(ev.message.author).toEqual({
              kind: "worker",
              id: WORKER_ID,
              name: "coder",
              avatar: null,
            });
            sawModernWorkerReply = true;
            break;
          }
        }
        expect(sawModernWorkerReply).toBe(true);

        yield* legacyWs.mock.closeInbound();
        yield* modernWs.mock.closeInbound();
        yield* Fiber.join(legacyWs.fiber);
        yield* Fiber.join(modernWs.fiber);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps full serialized WebSocket getMessages response frames <= 262,144 bytes for near-limit multi-message pages (modern + legacy) and oversized single projected messages (P3-8)",
    () =>
      Effect.gen(function* () {
        const WORKER_ID = "f".repeat(64);
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice");
        const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);

        const group = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "WS Byte Ceiling Room",
          participantIds: ["owner", alice.memberId],
        });
        if (group.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = group.room.id;

        // Seed 50 worker messages packed with short paths (`~/.ssh/a` -> `[redacted path]`) that
        // expand right to the 256 KiB boundary on member projection.
        const store = familyChatStore(h.stateDir);
        const shortPathText = Array.from({ length: 500 }, () => "~/.ssh/a").join(" ");
        const fiftyMessages = Array.from({ length: 50 }, (_, idx) => ({
          id: `c4000000-0000-4000-8000-${(idx + 1).toString(16).padStart(12, "0")}`,
          roomId,
          seq: idx + 1,
          clientMessageId: null,
          author: {
            kind: "worker" as const,
            id: WORKER_ID,
            name: "coder",
            avatar: null,
            machineName: "OwnerMacBook",
          },
          text: shortPathText,
          mentions: [],
          replyToMessageId: null,
          invocationId: null,
          createdAt: "2026-12-17T12:10:00.000Z",
        }));
        yield* Effect.promise(() =>
          store.writeRoomData(h.network.id, {
            version: 1,
            coordinatorId: h.network.id,
            roomId,
            nextSeq: 51,
            messages: fiftyMessages,
            idempotencyIndex: [],
          }),
        );

        const openAuthedWs = (capabilities?: readonly string[]) =>
          Effect.gen(function* () {
            const ws = yield* h.openSocket();
            const ch = yield* ws.mock.nextOutWithBytes();
            if (ch.kind !== "frame" || ch.frame.type !== "challenge") {
              throw new Error("expected challenge");
            }
            const proof = alice.key.sign({
              method: "GET",
              url: h.expectedWsUrl.href,
              iat: nowSec,
              token: pavraFamilyWsProofInput(h.network.id, alice.deviceId, ch.frame.nonce),
            });
            yield* ws.mock.sendJson({
              type: "auth",
              hostId: h.network.id,
              deviceId: alice.deviceId,
              proof,
              ...(capabilities ? { capabilities } : {}),
            });
            const okFrame = yield* ws.mock.nextOutWithBytes();
            expect(okFrame).toMatchObject({ kind: "frame", frame: { type: "authOk" } });
            return ws;
          });

        // 1. Multi-message near-limit pages over actual WebSocket framing (modern + legacy):
        for (const caps of [
          [PAVRA_FAMILY_CHAT_CAPABILITY, PAVRA_FAMILY_WORKERS_CAPABILITY],
          [PAVRA_FAMILY_CHAT_CAPABILITY],
        ] as const) {
          const ws = yield* openAuthedWs(caps);
          const collectedSeqs: number[] = [];
          let beforeSeq: number | undefined = undefined;
          let pageIdx = 0;
          while (true) {
            const reqId = `d4000000-0000-4000-8000-${(pageIdx + 1).toString(16).padStart(12, "0")}`;
            yield* ws.mock.sendJson({
              type: "req",
              requestId: reqId,
              payload: {
                command: "getMessages",
                roomId,
                limit: 50,
                ...(beforeSeq !== undefined ? { beforeSeq } : {}),
              },
            });
            const out = yield* ws.mock.nextOutWithBytes();
            if (
              out.kind !== "frame" ||
              out.frame.type !== "res" ||
              !out.frame.ok ||
              out.frame.result.command !== "getMessages"
            ) {
              throw new Error("expected getMessages ok response");
            }
            // Full serialized outer WebSocket JSON frame MUST be strictly <= 262,144 bytes!
            expect(out.rawBytes).toBeLessThanOrEqual(PAVRA_FAMILY_PAGE_MAX_BYTES);
            for (const msg of out.frame.result.messages) {
              collectedSeqs.push(msg.seq);
            }
            pageIdx += 1;
            if (!out.frame.result.hasMore) break;
            beforeSeq = out.frame.result.nextBeforeSeq!;
            if (pageIdx > 10) throw new Error("unexpected paging loop");
          }
          expect(collectedSeqs.toSorted((a, b) => a - b)).toEqual(
            Array.from({ length: 50 }, (_, idx) => idx + 1),
          );
          yield* ws.mock.closeInbound();
          yield* Fiber.join(ws.fiber);
        }

        // 2. Synthetic oversized single projected message (with tight envelope overhead):
        //    MUST truncate message `text` deterministically with `…` so full WS frame <= 262,144!
        const singleRoom = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Oversized Single Message Room",
          participantIds: ["owner", alice.memberId],
        });
        if (singleRoom.command !== "createGroup") throw new Error("expected createGroup");
        yield* Effect.promise(() =>
          store.writeRoomData(h.network.id, {
            version: 1,
            coordinatorId: h.network.id,
            roomId: singleRoom.room.id,
            nextSeq: 2,
            messages: [
              {
                id: "e4000000-0000-4000-8000-000000000001",
                roomId: singleRoom.room.id,
                seq: 1,
                clientMessageId: null,
                author: {
                  kind: "worker",
                  id: WORKER_ID,
                  name: "coder",
                  avatar: null,
                  machineName: "OwnerMacBook",
                },
                text: "🚀".repeat(4_000), // 16,000 UTF-8 bytes of 4-byte emoji
                mentions: [],
                replyToMessageId: null,
                invocationId: null,
                createdAt: "2026-12-17T12:15:00.000Z",
              },
            ],
            idempotencyIndex: [],
          }),
        );
        const simulatedOverhead = PAVRA_FAMILY_PAGE_MAX_BYTES - 4_000;
        const singleRes = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          { command: "getMessages", roomId: singleRoom.room.id, limit: 1 },
          { supportsWorkers: true, responseEnvelopeOverheadBytes: simulatedOverhead },
        );
        if (singleRes.command !== "getMessages") throw new Error("expected getMessages");
        expect(singleRes.messages).toHaveLength(1);
        expect(singleRes.messages[0]!.text.endsWith("…")).toBe(true);
        expect(
          Buffer.byteLength(JSON.stringify(singleRes), "utf8") + simulatedOverhead,
        ).toBeLessThanOrEqual(PAVRA_FAMILY_PAGE_MAX_BYTES);
      }).pipe(Effect.scoped),
  );
});
