// oxlint-disable effecttsgo/node-builtin-import -- Test attachment snapshotting and temp directory cleanup on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  OrchestrationDispatchCommandError,
  type PavraFamilyAttachableWorker,
  type PavraFamilyChatEvent,
  type PavraFamilyChatOwnerEvent,
  type PavraFamilyErrorCode,
  PavraFamilyFailure,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import {
  PavraFamilyWorkerBridge,
  type PavraFamilyWorkerBridgeService,
} from "./familyWorkerBridge.ts";
import type { PavraNetwork } from "./network.ts";

const START_MS = Date.parse("2026-12-17T12:00:00.000Z");
const SIDE_THREAD_ID = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
const SIDE_ITEM_ID = TurnItemId.make("item-1");
const SIDE_MSG_ID = MessageId.make("msg-1");
const MSG_UUID_1 = "11111111-1111-4111-8111-111111111111";
const MSG_UUID_2 = "22222222-2222-4222-8222-222222222222";
const MSG_UUID_3 = "33333333-3333-4333-8333-333333333333";
const MSG_UUID_4 = "44444444-4444-4444-8444-444444444444";
const UNKNOWN_ROOM_ID = "99999999-9999-4999-8999-999999999999";

const makeNetwork = (
  role: "coordinator" | "member" | null = "coordinator",
): PavraNetwork | null => {
  if (role === null) return null;
  const secretKey = new Uint8Array(32).fill(role === "coordinator" ? 7 : 9);
  const publicKey = noisePublicKey(secretKey);
  const relayUrl = "ws://127.0.0.1:24931";
  return {
    version: 1,
    id: pavraHostId(publicKey),
    name: role === "coordinator" ? "Coordinator" : "Member",
    role,
    relayUrl,
    origin: pavraRelayOrigin(relayUrl, publicKey),
    secretKey,
    registrationKey: "1".repeat(64),
    projects: [],
    members: [],
  } as unknown as PavraNetwork;
};

const makeHarness = Effect.fn("TestFamilyChat.makeHarness")(function* (options?: {
  readonly role?: "coordinator" | "member" | null;
  readonly responder?: (
    context: PavraFamilyResponder.PavraFamilyReplyContext,
  ) => Effect.Effect<string, PavraFamilyFailure>;
  readonly workerBridge?: PavraFamilyWorkerBridgeService;
  readonly attachments?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
    readonly type: "image" | "file";
  }>;
}) {
  yield* TestClock.setTime(START_MS);
  const stateDir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-family-chat-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  yield* Effect.promise(() => NodeFSP.mkdir(attachmentsDir, { recursive: true, mode: 0o700 }));

  const seededAttachments = options?.attachments ?? [];
  for (const att of seededAttachments) {
    const ext =
      att.type === "image"
        ? att.mimeType === "image/png"
          ? ".png"
          : ".jpg"
        : NodePath.extname(att.name) || ".bin";
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(attachmentsDir, `${att.id}${ext}`), att.bytes, {
        mode: 0o600,
      }),
    );
  }

  const network = makeNetwork(options?.role === undefined ? "coordinator" : options.role);
  const responderCalls: PavraFamilyResponder.PavraFamilyReplyContext[] = [];
  const baseLayer = Layer.mergeAll(
    Layer.succeed(ServerConfig, {
      stateDir,
      secretsDir: NodePath.join(stateDir, "secrets"),
      attachmentsDir,
    } as unknown as ServerConfig["Service"]),
    Layer.succeed(PavraAssistant, {
      network,
      features: () => ({}),
      resolvePersonalConversation: (threadId: ThreadId) =>
        threadId === SIDE_THREAD_ID
          ? Effect.succeed({
              binding: {
                version: 1,
                launched: true,
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                projectId: ProjectId.make("pavra-assistant-proj"),
                threadId: ThreadId.make("pavra-assistant-main"),
              },
              projectId: ProjectId.make("pavra-assistant-side"),
              archived: false,
            })
          : Effect.fail(new OrchestrationDispatchCommandError({ message: "not personal" })),
    } as unknown as PavraAssistant["Service"]),
    Layer.succeed(ThreadManagementService, {
      getTimelinePage: (threadId: ThreadId, opts: { itemId?: TurnItemId }) =>
        Effect.succeed({
          items:
            threadId === SIDE_THREAD_ID && opts.itemId === SIDE_ITEM_ID
              ? [
                  {
                    visibility: "local",
                    sourceThreadId: SIDE_THREAD_ID,
                    sourceItemId: SIDE_ITEM_ID,
                    item: {
                      type: "assistant_message",
                      threadId: SIDE_THREAD_ID,
                      messageId: SIDE_MSG_ID,
                      text: "Side chat answer",
                      status: "completed",
                      streaming: false,
                      updatedAt: DateTime.makeUnsafe(START_MS),
                      attachments: seededAttachments.map((att) =>
                        att.type === "image"
                          ? {
                              type: "image" as const,
                              id: att.id,
                              name: att.name,
                              mimeType: att.mimeType,
                              sizeBytes: att.bytes.byteLength,
                            }
                          : {
                              type: "file" as const,
                              id: att.id,
                              name: att.name,
                              mimeType: att.mimeType,
                              sizeBytes: att.bytes.byteLength,
                            },
                      ),
                    },
                  },
                ]
              : [],
        }),
    } as unknown as ThreadManagementService["Service"]),
    Layer.succeed(PavraFamilyResponder.PavraFamilyResponder, {
      generateReply: (context) => {
        responderCalls.push(context);
        return options?.responder
          ? options.responder(context)
          : Effect.succeed(`Reply to ${context.triggerMessage.authorName}`);
      },
    }),
    ...(options?.workerBridge
      ? [Layer.succeed(PavraFamilyWorkerBridge, options.workerBridge)]
      : []),
    NodeCrypto.layer,
  );

  const layer = PavraFamilyChat.layer.pipe(
    Layer.provideMerge(PavraFamily.layer),
    Layer.provideMerge(baseLayer),
  );
  const ctx = yield* Layer.build(layer);
  const family = yield* Effect.service(PavraFamily.PavraFamily).pipe(Effect.provide(ctx));
  const chat = yield* Effect.service(PavraFamilyChat.PavraFamilyChat).pipe(Effect.provide(ctx));

  const joinMember = (name: string, thumbprint: string) =>
    Effect.gen(function* () {
      const invited = yield* family.admin({ action: "invite" });
      const session = yield* family.device(
        {
          hostId: network!.id,
          command: {
            action: "join",
            key: invited.invitation!.key,
            name,
            avatar: "🐱",
            label: "Phone",
          },
        },
        thumbprint,
        Effect.void,
      );
      if (session.state !== "active") throw new Error("expected active member");
      return { memberId: session.member.id, deviceId: session.deviceId };
    });

  return { stateDir, network, family, chat, responderCalls, joinMember };
});

const expectFailCode = <A>(
  effect: Effect.Effect<A, PavraFamilyFailure>,
  code: PavraFamilyErrorCode,
) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    expect(error.code).toBe(code);
  });

describe("PavraFamilyChat", () => {
  it.effect(
    "enforces room isolation, excludes owner from non-owner human 1:1 DMs, and returns uniform 403 denied against IDOR",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const alice = yield* h.joinMember("Alice", "thumb-alice");
        const bob = yield* h.joinMember("Bob", "thumb-bob");

        // Owner subscribes to live events; must NEVER receive non-owner DM or member direct-pavra events.
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents().pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // Member sync auto-provisions private direct-pavra room; owner does NOT get direct-pavra.
        const aliceSync = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sync",
        });
        expect(aliceSync.command).toBe("sync");
        if (aliceSync.command !== "sync") throw new Error("expected sync");
        expect(aliceSync.rooms).toHaveLength(1);
        expect(aliceSync.rooms[0]?.kind).toBe("direct-pavra");
        const aliceDirectRoomId = aliceSync.rooms[0]!.id;

        const ownerSync = yield* h.chat.ownerCommand({ command: "sync" });
        expect(ownerSync.command).toBe("sync");
        if (ownerSync.command !== "sync") throw new Error("expected sync");
        expect(ownerSync.rooms).toEqual([]);

        // Alice and Bob create a private 1:1 human DM (owner is NOT auto-added).
        const dmResult = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "createDm",
          peerActorId: bob.memberId,
        });
        if (dmResult.command !== "createDm") throw new Error("expected createDm");
        expect(dmResult.room.participantIds.toSorted()).toEqual(
          [alice.memberId, bob.memberId].toSorted(),
        );
        expect(dmResult.room.participantIds).not.toContain("owner");
        expect(dmResult.room.assistantEnabled).toBe(false);

        // Alice sends a message in the private DM; Bob reads it; owner gets uniform 403 denied on room & unknown room.
        yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId: dmResult.room.id,
          clientMessageId: MSG_UUID_1,
          text: "Private between Alice and Bob",
          mentions: [],
        });

        // Uniform 403 denied on non-owner DM, Alice's direct-pavra, and nonexistent room.
        for (const roomId of [dmResult.room.id, aliceDirectRoomId, UNKNOWN_ROOM_ID]) {
          yield* expectFailCode(h.chat.ownerCommand({ command: "getMessages", roomId }), "denied");
          yield* expectFailCode(
            h.chat.ownerCommand({ command: "setAssistantEnabled", roomId, enabled: true }),
            "denied",
          );
          yield* expectFailCode(
            h.chat.ownerCommand({
              command: "updateGroupParticipants",
              roomId,
              participantIds: ["owner", alice.memberId],
            }),
            "denied",
          );
          yield* expectFailCode(
            h.chat.ownerCommand({ command: "readFile", roomId, fileId: MSG_UUID_1 }),
            "denied",
          );
        }

        // Owner stream received zero room/message/invocation/read events from non-owner DM or direct-pavra.
        const drainedOwnerEvents = yield* Queue.clear(ownerEvents);
        expect(drainedOwnerEvents.filter((event) => event.type !== "directory.updated")).toEqual(
          [],
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "deduplicates idempotent sends, rejects conflicting clientMessageId with 409 conflict, and discards in-flight AI reply on opt-out (Fix 5)",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<string>();
        const h = yield* makeHarness({
          responder: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice");

        const groupRes = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Dinner",
          participantIds: ["owner", alice.memberId],
        });
        if (groupRes.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = groupRes.room.id;
        expect(groupRes.room.assistantEnabled).toBe(false);

        // Plain text @Pavra never triggers AI; structured @Pavra when disabled returns 403 denied.
        const plainRes = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_UUID_1,
          text: "@Pavra just plain text",
          mentions: [],
        });
        if (plainRes.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(plainRes.invocation).toBeNull();
        expect(h.responderCalls).toHaveLength(0);

        yield* expectFailCode(
          h.chat.memberCommand(alice.memberId, alice.deviceId, {
            command: "sendMessage",
            roomId,
            clientMessageId: MSG_UUID_2,
            text: "@Pavra help",
            mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
          }),
          "denied",
        );

        // Enable assistant, send structured @Pavra mention, verify idempotent retry & 409 conflict.
        yield* h.chat.ownerCommand({ command: "setAssistantEnabled", roomId, enabled: true });
        const first = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_UUID_2,
          text: "@Pavra what's for dinner?",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        if (first.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(first.deduplicated).toBe(false);
        expect(first.invocation?.status).toBe("queued");
        expect(first.message.mentions[0]?.displayLabel).toBe("Pavra");

        const retry = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_UUID_2,
          text: "@Pavra what's for dinner?",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        if (retry.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(retry.deduplicated).toBe(true);
        expect(retry.message.id).toBe(first.message.id);

        yield* expectFailCode(
          h.chat.memberCommand(alice.memberId, alice.deviceId, {
            command: "sendMessage",
            roomId,
            clientMessageId: MSG_UUID_2,
            text: "@Pavra different text",
            mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
          }),
          "conflict",
        );

        // Wait until responder is mid-flight, then owner disables assistant (Fix 5 opt-out race).
        yield* Deferred.await(started);
        expect(h.responderCalls).toHaveLength(1);
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents().pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        yield* h.chat.ownerCommand({ command: "setAssistantEnabled", roomId, enabled: false });
        yield* Deferred.succeed(release, "Discarded late answer");

        // Wait for invocation.updated failed event deterministically.
        let settledFailed = false;
        for (let i = 0; i < 4; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "invocation.updated" && ev.invocation.status === "failed") {
            expect(ev.invocation.errorCode).toBe("denied");
            settledFailed = true;
            break;
          }
          expect(ev.type).not.toBe("message.created");
        }
        expect(settledFailed).toBe(true);

        const msgs = yield* h.chat.ownerCommand({ command: "getMessages", roomId });
        if (msgs.command !== "getMessages") throw new Error("expected getMessages");
        expect(msgs.messages.some((m) => m.author.kind === "pavra")).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resets assistantEnabled=false when owner leaves group or topic, handles memberRemoved cleanup, and keeps shareSideChat clean",
    () =>
      Effect.gen(function* () {
        const pngBytes = Uint8Array.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        ]);
        const svgBytes = new TextEncoder().encode("<svg><script>alert(1)</script></svg>");
        const h = yield* makeHarness({
          attachments: [
            {
              id: "att-png",
              name: "diagram.png",
              mimeType: "image/png",
              bytes: pngBytes,
              type: "image",
            },
            {
              id: "att-svg",
              name: "evil.svg",
              mimeType: "image/svg+xml",
              bytes: svgBytes,
              type: "file",
            },
          ],
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice");
        const bob = yield* h.joinMember("Bob", "thumb-bob");

        // shareSideChat rejects SVG and creates a clean topic with PNG snapshot & zero private refs.
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "shareSideChat",
            sourceThreadId: SIDE_THREAD_ID,
            title: "Bad SVG",
            participantIds: ["owner", alice.memberId],
            excerpts: [],
            files: [{ itemId: SIDE_ITEM_ID, attachmentId: "att-svg" }],
            assistantEnabled: false,
            confirmed: true,
          }),
          "invalid",
        );

        const shared = yield* h.chat.ownerCommand({
          command: "shareSideChat",
          sourceThreadId: SIDE_THREAD_ID,
          title: "Shared Plan",
          participantIds: ["owner", alice.memberId, bob.memberId],
          excerpts: [{ label: "Summary", text: "Pick up groceries" }],
          files: [{ itemId: SIDE_ITEM_ID, attachmentId: "att-png" }],
          assistantEnabled: true,
          confirmed: true,
        });
        if (shared.command !== "shareSideChat") throw new Error("expected shareSideChat");
        expect(shared.room.kind).toBe("topic");
        expect(shared.room.assistantEnabled).toBe(true);
        const serializedRoom = JSON.stringify(shared.room);
        expect(serializedRoom).not.toContain(SIDE_THREAD_ID);
        expect(serializedRoom).not.toContain("pavra-assistant");
        if (shared.room.origin?.kind !== "owner-excerpt") throw new Error("expected owner-excerpt");
        const fileId = shared.room.origin.files[0]!.id;

        // Owner reads shared file cleanly; after owner leaves topic, assistantEnabled resets to false and readFile is 403 denied!
        const ownerFile = yield* h.chat.ownerCommand({
          command: "readFile",
          roomId: shared.room.id,
          fileId,
        });
        if (ownerFile.command !== "readFile") throw new Error("expected readFile");
        expect(Buffer.from(ownerFile.dataBase64, "base64")).toEqual(Buffer.from(pngBytes));

        yield* h.chat.ownerCommand({ command: "leaveRoom", roomId: shared.room.id });
        yield* expectFailCode(
          h.chat.ownerCommand({ command: "readFile", roomId: shared.room.id, fileId }),
          "denied",
        );
        const aliceView = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "getMessages",
          roomId: shared.room.id,
        });
        if (aliceView.command !== "getMessages") throw new Error("expected getMessages");
        expect(aliceView.room.assistantEnabled).toBe(false);

        // Alice syncs (provisions direct-pavra) and creates DM with Bob; then owner revokes Alice.
        const aliceEvents: PavraFamilyChatEvent[] = [];
        let revokedCount = 0;
        const reservation = h.chat.acquirePendingWs()!;
        h.chat.registerPendingWsDevice(reservation, alice.deviceId);
        const promoted = h.chat.promoteWsSession(reservation, {
          deviceId: alice.deviceId,
          memberId: alice.memberId,
          revocationVersion: h.family.currentRevocationVersion(),
          sendEvent: (ev) => aliceEvents.push(ev),
          close: () => {},
          onRevoked: () => {
            revokedCount += 1;
          },
        });
        expect(promoted).toEqual({ ok: true });

        yield* h.chat.memberCommand(alice.memberId, alice.deviceId, { command: "sync" });
        const dm = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "createDm",
          peerActorId: bob.memberId,
        });
        if (dm.command !== "createDm") throw new Error("expected createDm");

        const bobEvents = yield* Queue.unbounded<PavraFamilyChatEvent>();
        const bobRes = h.chat.acquirePendingWs()!;
        h.chat.registerPendingWsDevice(bobRes, bob.deviceId);
        h.chat.promoteWsSession(bobRes, {
          deviceId: bob.deviceId,
          memberId: bob.memberId,
          revocationVersion: h.family.currentRevocationVersion(),
          sendEvent: (ev) => {
            Queue.offerUnsafe(bobEvents, ev);
          },
          close: () => {},
          onRevoked: () => {},
        });

        yield* h.family.admin({ action: "revokeMember", memberId: alice.memberId });

        // Wait for directory.updated to arrive on Bob's socket confirming memberRemoved cleanup ran.
        let sawDirectoryUpdate = false;
        for (let i = 0; i < 6; i += 1) {
          const ev = yield* Queue.take(bobEvents);
          if (ev.type === "directory.updated") {
            expect(ev.directory.some((d) => d.id === alice.memberId)).toBe(false);
            sawDirectoryUpdate = true;
            break;
          }
        }
        expect(sawDirectoryUpdate).toBe(true);
        expect(revokedCount).toBe(1);

        // Bob's DM with revoked Alice is now readOnly (rejects sendMessage with 403 denied),
        // and Alice was removed from Shared Plan.
        yield* expectFailCode(
          h.chat.memberCommand(bob.memberId, bob.deviceId, {
            command: "sendMessage",
            roomId: dm.room.id,
            clientMessageId: MSG_UUID_3,
            text: "Are you still there?",
            mentions: [],
          }),
          "denied",
        );
        yield* expectFailCode(
          h.chat.memberCommand(bob.memberId, bob.deviceId, {
            command: "createDm",
            peerActorId: alice.memberId,
          }),
          "denied",
        );
        const bobTopic = yield* h.chat.memberCommand(bob.memberId, bob.deviceId, {
          command: "getMessages",
          roomId: shared.room.id,
        });
        if (bobTopic.command !== "getMessages") throw new Error("expected getMessages");
        expect(bobTopic.room.participantIds).toEqual([bob.memberId]);

        // Bob leaving the last participant slot prunes the topic room and deletes its files/.
        yield* h.chat.memberCommand(bob.memberId, bob.deviceId, {
          command: "leaveRoom",
          roomId: shared.room.id,
        });
        yield* expectFailCode(h.chat.readRoomFile(bob.memberId, shared.room.id, fileId), "denied");
        const topicFilesDir = NodePath.join(h.stateDir, "pavra", "family", "files", shared.room.id);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.stat(topicFilesDir).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("completes isolated Pavra reply end-to-end with author: pavra and mentions: []", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        responder: () => Effect.succeed("Here is your isolated reply!"),
      });
      const alice = yield* h.joinMember("Alice", "thumb-alice");
      const aliceEvents = yield* Queue.unbounded<PavraFamilyChatEvent>();
      const res = h.chat.acquirePendingWs()!;
      h.chat.registerPendingWsDevice(res, alice.deviceId);
      h.chat.promoteWsSession(res, {
        deviceId: alice.deviceId,
        memberId: alice.memberId,
        revocationVersion: h.family.currentRevocationVersion(),
        sendEvent: (ev) => {
          Queue.offerUnsafe(aliceEvents, ev);
        },
        close: () => {},
        onRevoked: () => {},
      });

      const sync = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, { command: "sync" });
      if (sync.command !== "sync") throw new Error("expected sync");
      const directRoomId = sync.rooms[0]!.id;

      const sent = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
        command: "sendMessage",
        roomId: directRoomId,
        clientMessageId: MSG_UUID_4,
        text: "Hello Pavra!",
        mentions: [],
      });
      if (sent.command !== "sendMessage") throw new Error("expected sendMessage");
      expect(sent.invocation).not.toBeNull();

      let replyMsg:
        | {
            readonly author: { readonly kind: string };
            readonly mentions: readonly unknown[];
            readonly text: string;
          }
        | undefined;
      for (let i = 0; i < 8; i += 1) {
        const ev = yield* Queue.take(aliceEvents);
        if (ev.type === "message.created" && ev.message.author.kind === "pavra") {
          replyMsg = ev.message;
          break;
        }
      }
      expect(replyMsg).toBeDefined();
      expect(replyMsg?.author.kind).toBe("pavra");
      expect(replyMsg?.mentions).toEqual([]);
      expect(replyMsg?.text).toBe("Here is your isolated reply!");
      expect(h.responderCalls).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces device-level revocation, safe surrogate/whitespace DM title truncation, readOnly empty mentions, and orphan DM pruning",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        // Indices 78..80 of `${a} · ${b}` are `" "` + high/low surrogate of U+1F680 (exact 80-code-unit boundary).
        const longNameA = "A".repeat(39);
        const longNameB = `${"B".repeat(36)} \u{1F680}`;
        const alice = yield* h.joinMember(longNameA, "thumb-alice-1");
        const bob = yield* h.joinMember(longNameB, "thumb-bob-1");

        const hostId = h.network!.id;
        // Add a second confirmed device (D2) for Alice, then revoke ONLY D1 (member stays active).
        const devInvite = yield* h.family.device(
          {
            hostId,
            command: { action: "inviteDevice", deviceId: alice.deviceId },
          },
          "thumb-alice-1",
          Effect.void,
        );
        if (devInvite.state !== "active" || !devInvite.invitation) {
          throw new Error("expected device invite");
        }
        const pendingD2 = yield* h.family.device(
          {
            hostId,
            command: {
              action: "claim",
              key: devInvite.invitation.key,
              label: "Tablet",
            },
          },
          "thumb-alice-2",
          Effect.void,
        );
        if (pendingD2.state !== "pending") throw new Error("expected pending D2");
        const confirmed = yield* h.family.device(
          {
            hostId,
            command: { action: "confirm", deviceId: alice.deviceId, code: pendingD2.code },
          },
          "thumb-alice-1",
          Effect.void,
        );
        if (confirmed.state !== "active") throw new Error("expected confirmed D2");

        yield* h.family.admin({
          action: "revokeDevice",
          memberId: alice.memberId,
          deviceId: alice.deviceId,
        });

        // Revoked device D1 fails with `revoked` even while Alice remains active via D2.
        yield* expectFailCode(
          h.chat.memberCommand(alice.memberId, alice.deviceId, { command: "sync" }),
          "revoked",
        );

        // Active device D2 creates a DM with Bob whose combined name crosses 80 code units near whitespace/surrogate.
        const dmRes = yield* h.chat.memberCommand(alice.memberId, pendingD2.deviceId, {
          command: "createDm",
          peerActorId: bob.memberId,
        });
        if (dmRes.command !== "createDm") throw new Error("expected createDm");
        expect(dmRes.room.title.length).toBeLessThanOrEqual(80);
        expect(dmRes.room.title).toBe(dmRes.room.title.trim());
        const lastUnit = dmRes.room.title.charCodeAt(dmRes.room.title.length - 1);
        expect(lastUnit < 0xd800 || lastUnit > 0xdbff).toBe(true);

        // Subscribe to owner events so we can deterministically observe cleanupRemovedMember completion.
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents().pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // Revoke Bob -> Alice sees DM as readOnly with empty mentionCandidates.
        yield* h.family.admin({ action: "revokeMember", memberId: bob.memberId });
        // Drain both directoryChanges and post-cleanup broadcastDirectory events.
        yield* Queue.take(ownerEvents);
        yield* Queue.take(ownerEvents);
        const dmAfterBob = yield* h.chat.memberCommand(alice.memberId, pendingD2.deviceId, {
          command: "getMessages",
          roomId: dmRes.room.id,
        });
        if (dmAfterBob.command !== "getMessages") throw new Error("expected getMessages");
        expect(dmAfterBob.room.readOnly).toBe(true);
        expect(dmAfterBob.room.mentionCandidates).toEqual([]);

        // Revoke Alice too -> orphaned read-only DM is pruned from index.json and its room file deleted.
        yield* h.family.admin({ action: "revokeMember", memberId: alice.memberId });
        yield* Queue.take(ownerEvents);
        yield* Queue.take(ownerEvents);
        const indexRaw = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(h.stateDir, "pavra", "family", "index.json"), "utf8"),
        );
        const parsedIndex = JSON.parse(indexRaw) as {
          readonly rooms: ReadonlyArray<{ readonly id: string }>;
          readonly dmRoomByPair: Readonly<Record<string, string>>;
        };
        expect(parsedIndex.rooms.some((room) => room.id === dmRes.room.id)).toBe(false);
        expect(Object.values(parsedIndex.dmRoomByPair)).not.toContain(dmRes.room.id);
        const dmFileExists = yield* Effect.promise(() =>
          NodeFSP.stat(
            NodePath.join(h.stateDir, "pavra", "family", "rooms", `${dmRes.room.id}.json`),
          ).then(
            () => true,
            () => false,
          ),
        );
        expect(dmFileExists).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "supports 0-member multi-agent collaboration rooms, strict post-join history boundaries, owner-only controls, member mention permissions, name collisions, waiting-worker guards, and zero recursive loops",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "1".repeat(64);
        const WORKER_2 = "2".repeat(64);
        const WORKER_WAIT = "3".repeat(64);
        const WORKER_COLLIDE_PAVRA = "4".repeat(64);
        const WORKER_COLLIDE_ALICE = "5".repeat(64);
        const WORKER_COLLIDE_CASE = "6".repeat(64);

        const workers = new Map<string, PavraFamilyAttachableWorker>([
          [
            WORKER_1,
            {
              workerId: WORKER_1,
              workerName: "前端",
              machineName: "Mac",
              status: "completed",
              kind: "project",
            },
          ],
          [
            WORKER_2,
            {
              workerId: WORKER_2,
              workerName: "测试",
              machineName: "Spark",
              status: "completed",
              kind: "sandbox",
            },
          ],
          [
            WORKER_WAIT,
            {
              workerId: WORKER_WAIT,
              workerName: "部署",
              machineName: "Spark",
              status: "waiting",
              kind: "project",
            },
          ],
          [
            WORKER_COLLIDE_PAVRA,
            {
              workerId: WORKER_COLLIDE_PAVRA,
              workerName: "pAvRa",
              machineName: "Mac",
              status: "completed",
              kind: "sandbox",
            },
          ],
          [
            WORKER_COLLIDE_ALICE,
            {
              workerId: WORKER_COLLIDE_ALICE,
              workerName: "alice",
              machineName: "Mac",
              status: "completed",
              kind: "sandbox",
            },
          ],
          [
            WORKER_COLLIDE_CASE,
            {
              workerId: WORKER_COLLIDE_CASE,
              workerName: "前端",
              machineName: "Spark",
              status: "completed",
              kind: "sandbox",
            },
          ],
        ]);
        const invokedPrompts: Array<{
          readonly workerId: string;
          readonly requestId: string;
          readonly prompt: string;
        }> = [];

        const workerBridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () => Effect.succeed([...workers.values()]),
          getAttachableWorker: (id) => Effect.succeed(workers.get(id) ?? null),
          invokeRoomWorker: (input) => {
            invokedPrompts.push(input);
            // Worker 1 deliberately outputs "@测试" to verify zero recursive AI-to-AI triggering!
            if (input.workerId === WORKER_1) {
              return Effect.succeed("前端已完成构建，请 @测试 复查。");
            }
            return Effect.succeed(`Worker ${input.workerId.slice(0, 4)} done.`);
          },
        };

        const h = yield* makeHarness({ workerBridge });
        const alice = yield* h.joinMember("Alice", "thumb-alice");

        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents().pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. Owner creates a 0-member multi-agent collaboration room (`participantIds: ["owner"]`).
        const collabRes = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "多 Agent 协作室",
          participantIds: ["owner"],
        });
        if (collabRes.command !== "createGroup") throw new Error("expected createGroup");
        const collabRoomId = collabRes.room.id;
        // Rooms without attached workers omit `workers` for 2.11.0 compatibility.
        expect(collabRes.room.workers).toBeUndefined();

        // Owner posts a PRE-JOIN message (seq 1) before pulling workers in.
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: collabRoomId,
          clientMessageId: MSG_UUID_1,
          text: "PRE_JOIN_SECRET_DO_NOT_LEAK",
          mentions: [],
        });

        // Owner lists attachable workers and pulls 2 named workers into the collaboration room.
        const listed = yield* h.chat.ownerCommand({ command: "listAttachableWorkers" });
        if (listed.command !== "listAttachableWorkers") {
          throw new Error("expected listAttachableWorkers");
        }
        expect(listed.workers.length).toBe(6);

        const added1 = yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: collabRoomId,
          workerId: WORKER_1,
        });
        if (added1.command !== "addRoomWorker") throw new Error("expected addRoomWorker");
        expect(added1.room.workers).toHaveLength(1);
        expect(added1.room.workers?.[0]).toMatchObject({
          workerId: WORKER_1,
          workerName: "前端",
          machineName: "Mac",
          allowMemberMentions: false,
          joinedAfterSeq: 1,
        });

        const added2 = yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: collabRoomId,
          workerId: WORKER_2,
        });
        if (added2.command !== "addRoomWorker") throw new Error("expected addRoomWorker");
        expect(added2.room.workers).toHaveLength(2);

        // Collision checks: cannot attach duplicate workerId, colliding Pavra name, or colliding workerName.
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: collabRoomId,
            workerId: WORKER_1,
          }),
          "conflict",
        );
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: collabRoomId,
            workerId: WORKER_COLLIDE_PAVRA,
          }),
          "conflict",
        );
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: collabRoomId,
            workerId: WORKER_COLLIDE_CASE,
          }),
          "conflict",
        );

        // Post-join message (seq 2) BEFORE triggering @前端 (seq 3).
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: collabRoomId,
          clientMessageId: MSG_UUID_2,
          text: "POST_JOIN_CONTEXT_VISIBLE",
          mentions: [],
        });

        // Trigger @前端 (seq 3) -> replies with text containing "@测试" but mentions: [] -> ZERO recursive trigger of @测试!
        const trigger1 = yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: collabRoomId,
          clientMessageId: MSG_UUID_3,
          text: "@前端 请汇报进度",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
        });
        if (trigger1.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(trigger1.invocation).toMatchObject({
          targetKind: "worker",
          workerId: WORKER_1,
          workerName: "前端",
        });

        // Wait until worker reply message is broadcast.
        let workerReply: PavraFamilyChatOwnerEvent | null = null;
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "worker") {
            workerReply = ev;
            break;
          }
        }
        expect(workerReply?.type).toBe("message.created");
        if (workerReply?.type !== "message.created") throw new Error("expected worker message");
        expect(workerReply.message.author).toEqual({
          kind: "worker",
          id: WORKER_1,
          name: "前端",
          avatar: null,
          machineName: "Mac",
        });
        expect(workerReply.message.mentions).toEqual([]);
        expect(workerReply.message.text).toBe("前端已完成构建，请 @测试 复查。");

        // Verify strict post-join boundary and zero recursion (only WORKER_1 was invoked, never WORKER_2!).
        yield* Effect.yieldNow;
        expect(invokedPrompts).toHaveLength(1);
        expect(invokedPrompts[0]?.workerId).toBe(WORKER_1);
        expect(invokedPrompts[0]?.prompt).not.toContain("PRE_JOIN_SECRET_DO_NOT_LEAK");
        expect(invokedPrompts[0]?.prompt).toContain("POST_JOIN_CONTEXT_VISIBLE");
        expect(invokedPrompts[0]?.prompt).toContain('"triggerAuthorKind":"owner"');

        // 2. Waiting worker guard: attaching a worker in `waiting` status is allowed, but @mentioning it rejects with conflict without calling invokeRoomWorker.
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: collabRoomId,
          workerId: WORKER_WAIT,
        });
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "sendMessage",
            roomId: collabRoomId,
            clientMessageId: MSG_UUID_4,
            text: "@部署 开始发布",
            mentions: [{ target: { kind: "worker", workerId: WORKER_WAIT }, offset: 0, length: 3 }],
          }),
          "conflict",
        );
        expect(invokedPrompts).toHaveLength(1);

        // 3. Family group room: member permission boundaries & collision with participant name.
        const familyGroup = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "家庭协作群",
          participantIds: ["owner", alice.memberId],
        });
        if (familyGroup.command !== "createGroup") throw new Error("expected createGroup");
        const familyRoomId = familyGroup.room.id;

        // Cannot attach a worker whose name collides case-insensitively with participant "Alice".
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: familyRoomId,
            workerId: WORKER_COLLIDE_ALICE,
          }),
          "conflict",
        );

        // Cannot attach workers to DM or direct-pavra.
        const dm = yield* h.chat.ownerCommand({
          command: "createDm",
          peerActorId: alice.memberId,
        });
        if (dm.command !== "createDm") throw new Error("expected createDm");
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: dm.room.id,
            workerId: WORKER_1,
          }),
          "denied",
        );

        // Family member attempting ANY worker admin command is strictly rejected with 403 denied.
        for (const forbidden of [
          { command: "listAttachableWorkers" },
          { command: "addRoomWorker", roomId: familyRoomId, workerId: WORKER_1 },
          { command: "removeRoomWorker", roomId: familyRoomId, workerId: WORKER_1 },
          {
            command: "setRoomWorkerPermissions",
            roomId: familyRoomId,
            workerId: WORKER_1,
            allowMemberMentions: true,
          },
        ]) {
          yield* expectFailCode(
            h.chat.memberCommand(alice.memberId, alice.deviceId, forbidden as never),
            "denied",
          );
        }

        // Owner attaches WORKER_1 with default allowMemberMentions: false.
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: familyRoomId,
          workerId: WORKER_1,
        });

        // Member does NOT see disabled worker in mentionCandidates and gets 403 denied if attempting @workerName.
        const aliceRoomBefore = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "getMessages",
          roomId: familyRoomId,
        });
        if (aliceRoomBefore.command !== "getMessages") throw new Error("expected getMessages");
        expect(aliceRoomBefore.room.mentionCandidates.some((c) => c.target.kind === "worker")).toBe(
          false,
        );

        const MEMBER_MSG_1 = "55555555-5555-4555-8555-555555555551";
        yield* expectFailCode(
          h.chat.memberCommand(alice.memberId, alice.deviceId, {
            command: "sendMessage",
            roomId: familyRoomId,
            clientMessageId: MEMBER_MSG_1,
            text: "@前端 帮忙查一下",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
          }),
          "denied",
        );

        // Owner enables allowMemberMentions: true -> Alice now sees @前端 and succeeds!
        yield* h.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: familyRoomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });
        const aliceRoomAfter = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "getMessages",
          roomId: familyRoomId,
        });
        if (aliceRoomAfter.command !== "getMessages") throw new Error("expected getMessages");
        expect(
          aliceRoomAfter.room.mentionCandidates.filter((c) => c.target.kind === "worker"),
        ).toHaveLength(1);

        const MEMBER_MSG_2 = "55555555-5555-4555-8555-555555555552";
        const memberSent = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId: familyRoomId,
          clientMessageId: MEMBER_MSG_2,
          text: "@前端 帮忙查一下",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
        });
        if (memberSent.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(memberSent.invocation?.targetKind).toBe("worker");

        let memberWorkerReply: PavraFamilyChatOwnerEvent | null = null;
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === familyRoomId &&
            ev.message.author.kind === "worker"
          ) {
            memberWorkerReply = ev;
            break;
          }
        }
        expect(memberWorkerReply?.type).toBe("message.created");
        expect(invokedPrompts[1]?.prompt).toContain('"triggerAuthorKind":"member"');

        // Removing worker stops future triggers while keeping historical worker messages intact.
        const removed = yield* h.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: familyRoomId,
          workerId: WORKER_1,
        });
        if (removed.command !== "removeRoomWorker") throw new Error("expected removeRoomWorker");
        expect(removed.room.workers).toBeUndefined();

        const MEMBER_MSG_3 = "55555555-5555-4555-8555-555555555553";
        yield* expectFailCode(
          h.chat.memberCommand(alice.memberId, alice.deviceId, {
            command: "sendMessage",
            roomId: familyRoomId,
            clientMessageId: MEMBER_MSG_3,
            text: "@前端 还在吗",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
          }),
          "denied",
        );

        const history = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId: familyRoomId,
        });
        if (history.command !== "getMessages") throw new Error("expected getMessages");
        expect(history.messages.some((msg) => msg.author.kind === "worker")).toBe(true);
      }).pipe(Effect.scoped),
  );
});
