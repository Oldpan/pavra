// oxlint-disable effecttsgo/node-builtin-import -- Test attachment snapshotting and temp directory cleanup on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  PavraFamilyAvatar,
  PavraFamilyErrorCode,
  PavraFamilyFailure,
} from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_MENTIONS_MAX,
  PAVRA_FAMILY_PAGE_MAX,
  PAVRA_FAMILY_PAGE_MAX_BYTES,
  PAVRA_FAMILY_ROOMS_MAX,
  PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX,
  PavraFamilyClientMessageId,
  PavraFamilyDirectoryEntry,
  PavraFamilyDisplayName,
  PavraFamilyHumanActorId,
  PavraFamilyInvocationId,
  PavraFamilyInvocationStatus,
  PavraFamilyMessageId,
  PavraFamilyMessagePreview,
  PavraFamilyMessageText,
  PavraFamilyReadCursor,
  PavraFamilyRoomId,
  PavraFamilyRoomKind,
  PavraFamilyRoomOrigin,
  PavraFamilyRoomOriginSummary,
  PavraFamilyRoomTitle,
  PavraFamilySelfReadCursor,
  type PavraFamilyAttachableWorker,
  type PavraFamilyChatEvent,
  type PavraFamilyChatMemberResult,
  type PavraFamilyChatOwnerEvent,
} from "@t3tools/contracts/pavraFamilyChat";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Schema from "effect/Schema";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import {
  PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT,
  canonicalContentDigest,
  familyChatStore,
} from "./familyChatStore.ts";
import {
  PavraFamilyWorkerBridge,
  type PavraFamilyWorkerBridgeService,
} from "./familyWorkerBridge.ts";
import type { PavraNetwork } from "./network.ts";
import {
  roomWorkerDeliveriesStore,
  withRoomWorkerDeliveryReceipt,
  withoutRoomWorkerDeliveryReceipt,
} from "./taskFencingStore.ts";
import { taskKey } from "./taskLedger.ts";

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
  readonly stateDir?: string;
  readonly assistantDisplayName?: string;
  readonly responder?: (
    context: PavraFamilyResponder.PavraFamilyReplyContext,
  ) => Effect.Effect<string, PavraFamilyFailure>;
  readonly responderLayer?: Layer.Layer<PavraFamilyResponder.PavraFamilyResponder>;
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
  const stateDir =
    options?.stateDir ??
    (yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-family-chat-"))),
      (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
    ));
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
      ...(options?.assistantDisplayName !== undefined
        ? { displayName: () => Effect.succeed(options.assistantDisplayName!) }
        : {}),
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
    options?.responderLayer ??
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
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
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
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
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
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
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
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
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
        const aliceRoomBefore = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "getMessages",
            roomId: familyRoomId,
          },
          { supportsWorkers: true },
        );
        if (aliceRoomBefore.command !== "getMessages") throw new Error("expected getMessages");
        expect(aliceRoomBefore.room.mentionCandidates.some((c) => c.target.kind === "worker")).toBe(
          false,
        );
        // Non-owner members NEVER receive raw machineName on attached room workers (P3-3).
        expect(aliceRoomBefore.room.workers?.[0]?.machineName).toBeUndefined();

        const MEMBER_MSG_1 = "55555555-5555-4555-8555-555555555551";
        yield* expectFailCode(
          h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            {
              command: "sendMessage",
              roomId: familyRoomId,
              clientMessageId: MEMBER_MSG_1,
              text: "@前端 帮忙查一下",
              mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
            },
            { supportsWorkers: true },
          ),
          "denied",
        );

        // Single-room guard (P1-3): WORKER_1 is still attached to collabRoomId + familyRoomId,
        // so enabling allowMemberMentions rejects with conflict until removed from the other room.
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "setRoomWorkerPermissions",
            roomId: familyRoomId,
            workerId: WORKER_1,
            allowMemberMentions: true,
          }),
          "conflict",
        );
        yield* h.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: collabRoomId,
          workerId: WORKER_1,
        });

        // Now WORKER_1 is attached only to familyRoomId -> enabling allowMemberMentions succeeds!
        yield* h.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: familyRoomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });
        // And attempting to attach WORKER_1 back to collabRoomId while allowMemberMentions is ON rejects!
        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: collabRoomId,
            workerId: WORKER_1,
          }),
          "conflict",
        );

        const aliceRoomAfter = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "getMessages",
            roomId: familyRoomId,
          },
          { supportsWorkers: true },
        );
        if (aliceRoomAfter.command !== "getMessages") throw new Error("expected getMessages");
        const aliceWorkerCandidates = aliceRoomAfter.room.mentionCandidates.filter(
          (c) => c.target.kind === "worker",
        );
        expect(aliceWorkerCandidates).toHaveLength(1);
        expect(aliceWorkerCandidates[0]?.machineName).toBeUndefined();

        const MEMBER_MSG_2 = "55555555-5555-4555-8555-555555555552";
        const memberSent = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: familyRoomId,
            clientMessageId: MEMBER_MSG_2,
            text: "@前端 帮忙查一下",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
          },
          { supportsWorkers: true },
        );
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
        expect(invokedPrompts[1]?.prompt).toContain('[Family member request in "家庭协作群"]');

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
          h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            {
              command: "sendMessage",
              roomId: familyRoomId,
              clientMessageId: MEMBER_MSG_3,
              text: "@前端 还在吗",
              mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 3 }],
            },
            { supportsWorkers: true },
          ),
          "denied",
        );

        const history = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId: familyRoomId,
          supportsWorkers: true,
        });
        if (history.command !== "getMessages") throw new Error("expected getMessages");
        expect(history.messages.some((msg) => msg.author.kind === "worker")).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces strict 2.12.0 wire compatibility for legacy clients, redacts family worker replies, cancels revoked turns, isolates worker semaphore from @Pavra, and respects dynamic assistant name",
    () =>
      Effect.gen(function* () {
        const WORKER_A = "a1".repeat(32);
        const WORKER_B = "b2".repeat(32);
        const WORKER_NOVA = "c3".repeat(32);
        const attachables: readonly PavraFamilyAttachableWorker[] = [
          {
            workerId: WORKER_A,
            workerName: "coder",
            machineName: "SecretMacHostname",
            status: "completed",
            kind: "project",
          },
          {
            workerId: WORKER_B,
            workerName: "reviewer",
            machineName: "SecretLinuxHost",
            status: "completed",
            kind: "sandbox",
          },
          {
            workerId: WORKER_NOVA,
            workerName: "nova",
            machineName: "SecretMacHostname",
            status: "completed",
            kind: "sandbox",
          },
        ];

        // Exact strict 2.12.0 wire schemas (`onExcessProperty: "error"`).
        const uuid = Schema.String.check(Schema.isUUID());
        const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
        const LegacyActorId = Schema.Union([
          Schema.Literal("owner"),
          Schema.Literal("pavra"),
          uuid,
        ]);
        const LegacyActorRef = Schema.Union([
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
        const LegacyMentionTarget = Schema.Union([
          Schema.Struct({ kind: Schema.Literal("human"), actorId: PavraFamilyHumanActorId }),
          Schema.Struct({ kind: Schema.Literal("pavra"), targetId: Schema.Literal("pavra") }),
          Schema.Struct({ kind: Schema.Literal("machine"), machineId: hex64 }),
        ]);
        const LegacyMention = Schema.Struct({
          target: LegacyMentionTarget,
          displayLabel: PavraFamilyDisplayName,
          offset: Schema.optionalKey(Schema.Int),
          length: Schema.optionalKey(Schema.Int),
        });
        const LegacyMentionCandidate = Schema.Struct({
          target: LegacyMentionTarget,
          label: PavraFamilyDisplayName,
          avatar: PavraFamilyAvatar,
          invocable: Schema.Boolean,
        });
        const LegacyRoomSummary = Schema.Struct({
          id: PavraFamilyRoomId,
          kind: PavraFamilyRoomKind,
          title: PavraFamilyRoomTitle,
          participantIds: Schema.Array(PavraFamilyHumanActorId).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(PAVRA_FAMILY_ROOM_PARTICIPANTS_MAX),
          ),
          createdBy: LegacyActorId,
          createdAt: IsoDateTime,
          lastActivityAt: IsoDateTime,
          lastSeq: NonNegativeInt,
          lastMessagePreview: Schema.NullOr(PavraFamilyMessagePreview),
          assistantEnabled: Schema.Boolean,
          readOnly: Schema.Boolean,
          originSummary: PavraFamilyRoomOriginSummary,
        });
        const LegacyRoomDetail = Schema.Struct({
          ...LegacyRoomSummary.fields,
          origin: PavraFamilyRoomOrigin,
          readCursors: Schema.Array(PavraFamilyReadCursor),
          mentionCandidates: Schema.Array(LegacyMentionCandidate),
        });
        const LegacyInvocation = Schema.Struct({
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
        const LegacyMessage = Schema.Struct({
          id: PavraFamilyMessageId,
          roomId: PavraFamilyRoomId,
          seq: PositiveInt,
          clientMessageId: Schema.NullOr(PavraFamilyClientMessageId),
          author: LegacyActorRef,
          text: PavraFamilyMessageText,
          mentions: Schema.Array(LegacyMention).check(
            Schema.isMaxLength(PAVRA_FAMILY_MENTIONS_MAX),
          ),
          replyToMessageId: Schema.NullOr(PavraFamilyMessageId),
          invocationId: Schema.NullOr(PavraFamilyInvocationId),
          createdAt: IsoDateTime,
        });
        const LegacySyncResult = Schema.Struct({
          command: Schema.Literal("sync"),
          selfActorId: PavraFamilyHumanActorId,
          directory: Schema.Array(PavraFamilyDirectoryEntry),
          rooms: Schema.Array(LegacyRoomSummary).check(Schema.isMaxLength(PAVRA_FAMILY_ROOMS_MAX)),
          readCursors: Schema.Array(PavraFamilySelfReadCursor),
          activeInvocations: Schema.Array(LegacyInvocation),
        });
        const LegacyMessagesResult = Schema.Struct({
          command: Schema.Literal("getMessages"),
          room: LegacyRoomDetail,
          messages: Schema.Array(LegacyMessage).check(Schema.isMaxLength(PAVRA_FAMILY_PAGE_MAX)),
          invocations: Schema.Array(LegacyInvocation).check(
            Schema.isMaxLength(PAVRA_FAMILY_PAGE_MAX),
          ),
          hasMore: Schema.Boolean,
          nextBeforeSeq: Schema.NullOr(PositiveInt),
        });
        const LegacyEvent = Schema.Union([
          Schema.Struct({ type: Schema.Literal("room.upsert"), room: LegacyRoomSummary }),
          Schema.Struct({ type: Schema.Literal("room.removed"), roomId: PavraFamilyRoomId }),
          Schema.Struct({
            type: Schema.Literal("message.created"),
            message: LegacyMessage,
            invocation: Schema.NullOr(LegacyInvocation),
          }),
          Schema.Struct({
            type: Schema.Literal("invocation.updated"),
            invocation: LegacyInvocation,
          }),
          Schema.Struct({
            type: Schema.Literal("read.updated"),
            roomId: PavraFamilyRoomId,
            actorId: PavraFamilyHumanActorId,
            lastReadSeq: NonNegativeInt,
            readAt: IsoDateTime,
          }),
          Schema.Struct({
            type: Schema.Literal("directory.updated"),
            directory: Schema.Array(PavraFamilyDirectoryEntry),
          }),
        ]);
        const strict212Sync = Schema.decodeUnknownEffect(LegacySyncResult, {
          errors: "first",
          onExcessProperty: "error",
        });
        const strict212Messages = Schema.decodeUnknownEffect(LegacyMessagesResult, {
          errors: "first",
          onExcessProperty: "error",
        });
        const strict212Event = Schema.decodeUnknownEffect(LegacyEvent, {
          errors: "first",
          onExcessProperty: "error",
        });

        let blockWorkerADeferred: Deferred.Deferred<string, PavraFamilyFailure> | null = null;
        let blockWorkerBDeferred: Deferred.Deferred<string, PavraFamilyFailure> | null = null;
        const workerAStarted = yield* Deferred.make<void>();
        const workerBStarted = yield* Deferred.make<void>();
        const cancelledCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];

        const workerBridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () => Effect.succeed(attachables),
          getAttachableWorker: (id) =>
            Effect.succeed(attachables.find((entry) => entry.workerId === id) ?? null),
          invokeRoomWorker: (input) =>
            Effect.gen(function* () {
              if (input.workerId === WORKER_A && blockWorkerADeferred !== null) {
                yield* Deferred.succeed(workerAStarted, undefined).pipe(Effect.ignore);
                return yield* Deferred.await(blockWorkerADeferred);
              }
              if (input.workerId === WORKER_B && blockWorkerBDeferred !== null) {
                yield* Deferred.succeed(workerBStarted, undefined).pipe(Effect.ignore);
                return yield* Deferred.await(blockWorkerBDeferred);
              }
              return "Token sk-proj-supersecretkey1234567890abcdef and path /Users/oldpan/.pavra-next/secrets/key.json done.";
            }),
          cancelRoomWorker: (input) =>
            Effect.sync(() => {
              cancelledCalls.push(input);
              return { confirmedTerminal: true };
            }),
        };

        const h = yield* makeHarness({
          assistantDisplayName: "Nova",
          workerBridge,
          responder: () => Effect.succeed("Fast Nova reply!"),
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice-2");

        // Legacy owner event stream (supportsWorkers omitted -> false) + legacy member WS session.
        const legacyOwnerEvents: PavraFamilyChatOwnerEvent[] = [];
        yield* h.chat.subscribeOwnerEvents().pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              legacyOwnerEvents.push(event);
            }),
          ),
          Effect.forkScoped,
        );
        const legacyMemberEvents: PavraFamilyChatEvent[] = [];
        const legacyWsRes = h.chat.acquirePendingWs()!;
        h.chat.promoteWsSession(legacyWsRes, {
          deviceId: alice.deviceId,
          memberId: alice.memberId,
          revocationVersion: h.family.currentRevocationVersion(),
          supportsWorkers: false,
          sendEvent: (ev) => legacyMemberEvents.push(ev),
          close: () => {},
          onRevoked: () => {},
        });

        const modernOwnerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((event) => Queue.offer(modernOwnerEvents, event)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. Dynamic assistant name (P3-4): "Nova" collides with worker named "nova".
        const familyGroup = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Family Ops",
          participantIds: ["owner", alice.memberId],
        });
        if (familyGroup.command !== "createGroup") throw new Error("expected createGroup");
        const familyRoomId = familyGroup.room.id;

        yield* expectFailCode(
          h.chat.ownerCommand({
            command: "addRoomWorker",
            roomId: familyRoomId,
            workerId: WORKER_NOVA,
          }),
          "conflict",
        );

        // Owner attaches WORKER_A with allowMemberMentions: true and enables @Nova.
        yield* h.chat.ownerCommand({
          command: "setAssistantEnabled",
          roomId: familyRoomId,
          enabled: true,
          supportsWorkers: true,
        });
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: familyRoomId,
          workerId: WORKER_A,
          allowMemberMentions: true,
        });

        // 2. Server-side redaction (P1-3): family room reply redacts secrets and absolute paths.
        const REDACT_MSG_ID = "66666666-6666-4666-8666-666666666601";
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: familyRoomId,
          clientMessageId: REDACT_MSG_ID,
          text: "@coder summarize status",
          mentions: [{ target: { kind: "worker", workerId: WORKER_A }, offset: 0, length: 6 }],
        });
        let redactedReplyText = "";
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(modernOwnerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === familyRoomId &&
            ev.message.author.kind === "worker"
          ) {
            redactedReplyText = ev.message.text;
            break;
          }
        }
        expect(redactedReplyText).not.toContain("sk-proj-supersecretkey1234567890abcdef");
        expect(redactedReplyText).not.toContain("/Users/oldpan/");
        expect(redactedReplyText).toContain("[redacted secret]");
        expect(redactedReplyText).toContain("[redacted path]");

        // Owner-only collaboration room keeps local file paths intact for the owner.
        const ownerCollab = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Private Coding",
          participantIds: ["owner"],
        });
        if (ownerCollab.command !== "createGroup") throw new Error("expected createGroup");
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: ownerCollab.room.id,
          workerId: WORKER_B,
        });
        const PRIVATE_MSG_ID = "66666666-6666-4666-8666-666666666602";
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: ownerCollab.room.id,
          clientMessageId: PRIVATE_MSG_ID,
          text: "@reviewer report path",
          mentions: [{ target: { kind: "worker", workerId: WORKER_B }, offset: 0, length: 9 }],
        });
        let privateReplyText = "";
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(modernOwnerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === ownerCollab.room.id &&
            ev.message.author.kind === "worker"
          ) {
            privateReplyText = ev.message.text;
            break;
          }
        }
        expect(privateReplyText).toContain("/Users/oldpan/.pavra-next/secrets/key.json");

        // 3. Strict 2.12.0 wire decode (P1-1): legacy owner AND legacy member decode sync,
        // getMessages, AND every live event without excess properties or worker variants!
        const legacyOwnerSync = yield* h.chat.ownerCommand({ command: "sync" });
        const decodedLegacyOwnerSync = yield* strict212Sync(legacyOwnerSync);
        expect(decodedLegacyOwnerSync.rooms.some((r) => r.id === familyRoomId)).toBe(true);

        const legacyOwnerMsgs = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId: familyRoomId,
        });
        const decodedLegacyOwnerMsgs = yield* strict212Messages(legacyOwnerMsgs);
        expect(decodedLegacyOwnerMsgs.messages).toHaveLength(2);
        expect(decodedLegacyOwnerMsgs.messages[0]?.mentions).toEqual([]);
        expect(decodedLegacyOwnerMsgs.messages[1]?.author).toEqual({
          kind: "pavra",
          id: "pavra",
          name: "@coder",
          avatar: null,
        });
        expect(decodedLegacyOwnerMsgs.room.mentionCandidates.some((c) => c.label === "Nova")).toBe(
          true,
        );

        const legacyMemberSync = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sync",
        });
        yield* strict212Sync(legacyMemberSync);

        const legacyMemberMsgs = yield* h.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "getMessages",
          roomId: familyRoomId,
        });
        yield* strict212Messages(legacyMemberMsgs);

        expect(legacyOwnerEvents.length).toBeGreaterThan(0);
        for (const ev of legacyOwnerEvents) {
          yield* strict212Event(ev);
        }
        expect(legacyMemberEvents.length).toBeGreaterThan(0);
        for (const ev of legacyMemberEvents) {
          if (ev.type !== "revoked") yield* strict212Event(ev);
        }

        // 4. Separate semaphore (P2-1) + revocation cancel (P1-4):
        // Saturate both worker semaphore permits (WORKER_A + WORKER_B), verify @Nova STILL
        // replies immediately, then revoke allowMemberMentions on WORKER_A -> cancels WORKER_A!
        blockWorkerADeferred = yield* Deferred.make<string, PavraFamilyFailure>();
        blockWorkerBDeferred = yield* Deferred.make<string, PavraFamilyFailure>();

        const SAT_A_ID = "66666666-6666-4666-8666-666666666603";
        const SAT_B_ID = "66666666-6666-4666-8666-666666666604";
        const PAVRA_MSG_ID = "66666666-6666-4666-8666-666666666605";

        const memberTriggerA = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: familyRoomId,
            clientMessageId: SAT_A_ID,
            text: "@coder long task",
            mentions: [{ target: { kind: "worker", workerId: WORKER_A }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (memberTriggerA.command !== "sendMessage" || !memberTriggerA.invocation) {
          throw new Error("expected member worker invocation");
        }
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: ownerCollab.room.id,
          clientMessageId: SAT_B_ID,
          text: "@reviewer long task",
          mentions: [{ target: { kind: "worker", workerId: WORKER_B }, offset: 0, length: 9 }],
        });
        yield* Deferred.await(workerAStarted);
        yield* Deferred.await(workerBStarted);

        // Both worker semaphore slots are occupied, yet @Nova answers immediately!
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId: familyRoomId,
          clientMessageId: PAVRA_MSG_ID,
          text: "@Nova quick question",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 5 }],
        });
        let novaReply: PavraFamilyChatOwnerEvent | null = null;
        for (let i = 0; i < 40; i += 1) {
          const ev = yield* Queue.take(modernOwnerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "pavra") {
            novaReply = ev;
            break;
          }
        }
        expect(novaReply?.type).toBe("message.created");
        if (novaReply?.type === "message.created") {
          expect(novaReply.message.author.name).toBe("Nova");
          expect(novaReply.message.text).toBe("Fast Nova reply!");
        }

        // Revoking allowMemberMentions cancels WORKER_A's running member-triggered turn!
        yield* h.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: familyRoomId,
          workerId: WORKER_A,
          allowMemberMentions: false,
        });
        expect(cancelledCalls).toContainEqual({
          workerId: WORKER_A,
          requestId: `family-room-${memberTriggerA.invocation.id}`,
        });

        // Removing WORKER_B cancels WORKER_B's running owner-triggered turn too!
        yield* h.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: ownerCollab.room.id,
          workerId: WORKER_B,
        });
        expect(cancelledCalls.some((call) => call.workerId === WORKER_B)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "redacts earlier 0-member worker replies & previews at projection time when a member is added later, catches invisible-char obfuscated secrets/paths, retries timed-out member cancels, and notifies clearSilentReturnKeys on reconcileOrphans (P1, P2-a, P2-b, P2-c)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "e1".repeat(32);
        const WORKER_2 = "e2".repeat(32);
        const attachables: readonly PavraFamilyAttachableWorker[] = [
          {
            workerId: WORKER_1,
            workerName: "coder",
            machineName: "OwnerMacBook",
            status: "completed",
            kind: "project",
          },
          {
            workerId: WORKER_2,
            workerName: "helper",
            machineName: "OwnerMacBook",
            status: "completed",
            kind: "sandbox",
          },
        ];

        let workerReplyMode: "plain_secret" | "invisible_obfuscated" | "timeout_unconfirmed" =
          "plain_secret";
        let cancelShouldConfirm = false;
        let capturedOnSettled: (() => void) | undefined;
        const cancelCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        const clearedSilentKeys: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];

        const workerBridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () => Effect.succeed(attachables),
          getAttachableWorker: (id) =>
            Effect.succeed(attachables.find((entry) => entry.workerId === id) ?? null),
          invokeRoomWorker: (input) => {
            if (workerReplyMode === "plain_secret") {
              return Effect.succeed(
                "Loaded /Users/oldpan/.ssh/id_ed25519 with token ghp_1234567890abcdefghijklmnop ready.",
              );
            }
            if (workerReplyMode === "invisible_obfuscated") {
              return Effect.succeed(
                "Obfuscated token ghp_\u200b1234567890abcdefghijklmnop and path /Us\u00ADers/oldpan/.ssh/id_ed25519 ok.",
              );
            }
            capturedOnSettled = input.onSettled;
            input.onTimedOut?.({ confirmedTerminal: false });
            return Effect.fail(new PavraFamilyFailure({ code: "unavailable" }));
          },
          cancelRoomWorker: (input) =>
            Effect.sync(() => {
              cancelCalls.push(input);
              return { confirmedTerminal: cancelShouldConfirm };
            }),
          clearSilentReturnKeys: (entries) =>
            Effect.sync(() => {
              clearedSilentKeys.push(entries);
            }),
        };

        const h = yield* makeHarness({ workerBridge });
        const alice = yield* h.joinMember("Alice", "thumb-alice-p1");

        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        const aliceModernEvents: PavraFamilyChatEvent[] = [];
        const aliceWsRes = h.chat.acquirePendingWs()!;
        h.chat.promoteWsSession(aliceWsRes, {
          deviceId: alice.deviceId,
          memberId: alice.memberId,
          revocationVersion: h.family.currentRevocationVersion(),
          supportsWorkers: true,
          sendEvent: (ev) => aliceModernEvents.push(ev),
          close: () => {},
          onRevoked: () => {},
        });
        yield* Effect.yieldNow;

        // 1. [P1] Owner creates 0-member room -> worker replies with private path + GitHub token.
        const privateGroup = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Private Dev",
          participantIds: ["owner"],
        });
        if (privateGroup.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = privateGroup.room.id;

        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });

        const MSG_OWNER_1 = "77777777-7777-4777-8777-777777777701";
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_OWNER_1,
          text: "@coder check key",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });

        // Wait for worker reply to post.
        let ownerWorkerReplyText = "";
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === roomId &&
            ev.message.author.kind === "worker"
          ) {
            ownerWorkerReplyText = ev.message.text;
            break;
          }
        }
        // Owner sees full unredacted text while room is owner-only.
        expect(ownerWorkerReplyText).toContain("/Users/oldpan/.ssh/id_ed25519");
        expect(ownerWorkerReplyText).toContain("ghp_1234567890abcdefghijklmnop");

        // Owner later adds Alice to the previously 0-member room!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });

        // Alice's live `room.upsert` MUST NOT leak unredacted path or token in `lastMessagePreview`.
        const aliceUpsert = aliceModernEvents.find(
          (ev): ev is Extract<PavraFamilyChatEvent, { readonly type: "room.upsert" }> =>
            ev.type === "room.upsert" && ev.room.id === roomId,
        );
        expect(aliceUpsert).toBeDefined();
        expect(aliceUpsert?.room.lastMessagePreview).not.toContain("/Users/oldpan");
        expect(aliceUpsert?.room.lastMessagePreview).not.toContain("ghp_");
        expect(aliceUpsert?.room.lastMessagePreview).toContain("[redacted path]");
        expect(aliceUpsert?.room.lastMessagePreview).toContain("[redacted secret]");

        // Alice's `sync` (both modern and legacy 2.12.0) MUST have redacted `lastMessagePreview`.
        for (const supportsWorkers of [true, false]) {
          const synced = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (synced.command !== "sync") throw new Error("expected sync");
          const roomSummary = synced.rooms.find((r) => r.id === roomId);
          expect(roomSummary?.lastMessagePreview).not.toContain("/Users/oldpan");
          expect(roomSummary?.lastMessagePreview).not.toContain("ghp_");
          expect(roomSummary?.lastMessagePreview).toContain("[redacted path]");
          expect(roomSummary?.lastMessagePreview).toContain("[redacted secret]");
        }

        // Alice's `getMessages` (both modern `supportsWorkers: true` AND legacy 2.12.0 `false`)
        // MUST receive redacted text for the earlier worker reply!
        for (const supportsWorkers of [true, false]) {
          const msgs = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId },
            { supportsWorkers },
          );
          if (msgs.command !== "getMessages") throw new Error("expected getMessages");
          const workerMsg = msgs.messages.find((m) => m.seq === 2);
          expect(workerMsg).toBeDefined();
          expect(workerMsg?.text).not.toContain("/Users/oldpan");
          expect(workerMsg?.text).not.toContain("ghp_");
          expect(workerMsg?.text).toContain("[redacted path]");
          expect(workerMsg?.text).toContain("[redacted secret]");
          if (supportsWorkers) {
            expect(workerMsg?.author.kind).toBe("worker");
            if (workerMsg?.author.kind === "worker") {
              expect(workerMsg.author.machineName).toBeUndefined();
            }
          } else {
            expect(workerMsg?.author.kind).toBe("pavra");
            expect(workerMsg?.author.name).toBe("@coder");
          }
        }

        // Owner still sees the full unredacted text of the original message in `getMessages`!
        const ownerMsgs = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (ownerMsgs.command !== "getMessages") throw new Error("expected getMessages");
        expect(ownerMsgs.messages.find((m) => m.seq === 2)?.text).toContain(
          "/Users/oldpan/.ssh/id_ed25519",
        );

        // 2. [P2-a] Write-time redaction in a family room strips invisible chars BEFORE regexes.
        workerReplyMode = "invisible_obfuscated";
        const MSG_OBFUSCATED = "77777777-7777-4777-8777-777777777702";
        yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: MSG_OBFUSCATED,
            text: "@coder report obfuscated",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        let obfuscatedPostedText = "";
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === roomId &&
            ev.message.author.kind === "worker" &&
            ev.message.seq === 4
          ) {
            obfuscatedPostedText = ev.message.text;
            break;
          }
        }
        expect(obfuscatedPostedText).not.toContain("ghp_");
        expect(obfuscatedPostedText).not.toContain("/Users/oldpan");
        expect(obfuscatedPostedText).toContain("[redacted secret]");
        expect(obfuscatedPostedText).toContain("[redacted path]");

        // 3. [P2-b] Timed-out member-triggered turn with unconfirmed cancel remains tracked in
        //    `timedOutMemberWorkerTurns` and retries `cancelRoomWorker` on subsequent revocations
        //    until confirmed terminal (or settled).
        workerReplyMode = "timeout_unconfirmed";
        cancelShouldConfirm = false;
        const MSG_TIMEOUT_1 = "77777777-7777-4777-8777-777777777703";
        const sentTimeout = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: MSG_TIMEOUT_1,
            text: "@coder run slow member task",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (sentTimeout.command !== "sendMessage" || !sentTimeout.invocation) {
          throw new Error("expected sendMessage invocation");
        }
        const timedOutReqId = `family-room-${sentTimeout.invocation.id}`;
        // Wait for the invocation to fail after timeout (room fiber exits!).
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === sentTimeout.invocation.id &&
            ev.invocation.status === "failed"
          ) {
            break;
          }
        }
        // First revocation (disable allowMemberMentions): retries cancel (still unconfirmed).
        yield* h.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: false,
        });
        expect(cancelCalls).toEqual([{ workerId: WORKER_1, requestId: timedOutReqId }]);

        // Second revocation (removeRoomWorker): retries cancel again, now confirmed terminal!
        cancelShouldConfirm = true;
        yield* h.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId,
          workerId: WORKER_1,
        });
        expect(cancelCalls).toHaveLength(2);
        expect(cancelCalls[1]).toEqual({ workerId: WORKER_1, requestId: timedOutReqId });

        // Once confirmed terminal, removing Alice does NOT retry again!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner"],
          supportsWorkers: true,
        });
        expect(cancelCalls).toHaveLength(2);

        // Also verify `onSettled()` cleans up timed-out tracking so later revocation does not retry.
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });
        capturedOnSettled = undefined;
        const MSG_TIMEOUT_2 = "77777777-7777-4777-8777-777777777704";
        const sentTimeout2 = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: MSG_TIMEOUT_2,
            text: "@helper slow task that settles",
            mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 7 }],
          },
          { supportsWorkers: true },
        );
        if (sentTimeout2.command !== "sendMessage" || !sentTimeout2.invocation) {
          throw new Error("expected sendMessage invocation 2");
        }
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === sentTimeout2.invocation.id &&
            ev.invocation.status === "failed"
          ) {
            break;
          }
        }
        expect(capturedOnSettled).toBeDefined();
        capturedOnSettled!();
        const cancelCountBeforeRevoke = cancelCalls.length;
        yield* h.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId,
          workerId: WORKER_2,
        });
        expect(cancelCalls.length).toBe(cancelCountBeforeRevoke);

        // 4. [P2-c] Startup `reconcileOrphans` notifies `workerBridge.clearSilentReturnKeys` for
        //    failed in-flight worker invocations so restarts never swallow late worker results!
        const store = familyChatStore(h.stateDir);
        const currentIndex = yield* Effect.promise(() => store.readIndex(h.network!.id));
        const ORPHAN_INV_ID = "88888888-8888-4888-8888-888888888899";
        yield* Effect.promise(() =>
          store.writeIndex(h.network!.id, {
            ...currentIndex,
            invocations: [
              ...currentIndex.invocations,
              {
                id: ORPHAN_INV_ID,
                roomId,
                triggerMessageId: MSG_OWNER_1,
                targetKind: "worker",
                workerId: WORKER_1,
                workerName: "coder",
                status: "running",
                replyMessageId: null,
                errorCode: null,
                createdAt: "2026-12-17T12:01:00.000Z",
                updatedAt: "2026-12-17T12:01:01.000Z",
              },
            ],
          }),
        );

        const clearedBeforeReconcile = clearedSilentKeys.length;
        const reconciled = yield* h.chat.reconcileOrphans;
        expect(reconciled).toBe(1);
        expect(clearedSilentKeys.slice(clearedBeforeReconcile)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${ORPHAN_INV_ID}` }],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "protects @Pavra derived output & prompts against owner-only worker secrets (P1-1), preserves owner preview while redacting member preview across add/remove (P3-1), enforces acknowledgeRoomWorkerDelivery lifecycle (P2-4), retries startup recovery despite unsafe orphan files & bridge failures (P2-5), and enforces 256 KiB getMessages cap after member redaction expansion (P3-2)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "f1".repeat(32);
        const attachables: readonly PavraFamilyAttachableWorker[] = [
          {
            workerId: WORKER_1,
            workerName: "coder",
            machineName: "OwnerMacBook",
            status: "completed",
            kind: "project",
          },
        ];

        const capturedPavraContexts: PavraFamilyResponder.PavraFamilyReplyContext[] = [];
        const capturedWorkerPrompts: string[] = [];
        const acknowledgedDeliveries: Array<{
          readonly workerId: string;
          readonly requestId: string;
        }> = [];
        const clearedSilentCalls: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];
        let failClearSilentKeys = false;
        let pavraBlockDeferred: Deferred.Deferred<string, PavraFamilyFailure> | null = null;
        let pavraStartedDeferred: Deferred.Deferred<void> | null = null;
        let workerBlockDeferred: Deferred.Deferred<string, PavraFamilyFailure> | null = null;
        let workerStartedDeferred: Deferred.Deferred<void> | null = null;
        let nextWorkerReply = `${"a".repeat(108)} ghp_1234567890abcdefghijklmnop /Users/oldpan/.ssh/id_ed25519`;
        let nextPavraReply =
          "Echoed secret ghp_1234567890abcdefghijklmnop and /Users/oldpan/.ssh/id_ed25519";

        const workerBridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () => Effect.succeed(attachables),
          getAttachableWorker: (id) =>
            Effect.succeed(attachables.find((entry) => entry.workerId === id) ?? null),
          invokeRoomWorker: (input) =>
            Effect.gen(function* () {
              capturedWorkerPrompts.push(input.prompt);
              if (workerBlockDeferred !== null) {
                if (workerStartedDeferred !== null) {
                  yield* Deferred.succeed(workerStartedDeferred, undefined).pipe(Effect.ignore);
                }
                return yield* Deferred.await(workerBlockDeferred);
              }
              return nextWorkerReply;
            }),
          cancelRoomWorker: () => Effect.succeed({ confirmedTerminal: true }),
          acknowledgeRoomWorkerDelivery: (input) =>
            Effect.sync(() => {
              acknowledgedDeliveries.push(input);
            }),
          clearSilentReturnKeys: (entries) =>
            Effect.suspend(() => {
              clearedSilentCalls.push(entries);
              if (failClearSilentKeys) {
                return Effect.fail(new PavraFamilyFailure({ code: "unavailable" }));
              }
              return Effect.void;
            }),
        };

        const h = yield* makeHarness({
          workerBridge,
          responder: (context) =>
            Effect.gen(function* () {
              capturedPavraContexts.push(context);
              if (pavraBlockDeferred !== null) {
                if (pavraStartedDeferred !== null) {
                  yield* Deferred.succeed(pavraStartedDeferred, undefined).pipe(Effect.ignore);
                }
                return yield* Deferred.await(pavraBlockDeferred);
              }
              return nextPavraReply;
            }),
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice-signoff");

        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((event) => Queue.offer(ownerEvents, event)),
          Effect.forkScoped,
        );
        const aliceEvents: PavraFamilyChatEvent[] = [];
        const aliceWsRes = h.chat.acquirePendingWs()!;
        h.chat.promoteWsSession(aliceWsRes, {
          deviceId: alice.deviceId,
          memberId: alice.memberId,
          revocationVersion: h.family.currentRevocationVersion(),
          supportsWorkers: true,
          sendEvent: (ev) => aliceEvents.push(ev),
          close: () => {},
          onRevoked: () => {},
        });
        yield* Effect.yieldNow;

        // 1. [P3-1 + P2-4] Owner-only worker secret spanning preview boundary preserves owner
        //    preview across add/remove while member sees redacted preview; ack fires post-commit.
        const group = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Secret Collab",
          participantIds: ["owner"],
        });
        if (group.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = group.room.id;
        yield* h.chat.ownerCommand({
          command: "setAssistantEnabled",
          roomId,
          enabled: true,
          supportsWorkers: true,
        });
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });

        const MSG_1 = "91000000-0000-4000-8000-000000000001";
        const sentWorker1 = yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_1,
          text: "@coder show token",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        if (sentWorker1.command !== "sendMessage" || !sentWorker1.invocation) {
          throw new Error("expected worker invocation");
        }
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === roomId &&
            ev.message.author.kind === "worker"
          ) {
            break;
          }
        }
        expect(acknowledgedDeliveries).toContainEqual({
          workerId: WORKER_1,
          requestId: `family-room-${sentWorker1.invocation.id}`,
        });

        const ownerSyncBeforeAdd = yield* h.chat.ownerCommand({
          command: "sync",
          supportsWorkers: true,
        });
        if (ownerSyncBeforeAdd.command !== "sync") throw new Error("expected sync");
        const ownerOriginalPreview = ownerSyncBeforeAdd.rooms.find(
          (r) => r.id === roomId,
        )?.lastMessagePreview;
        expect(ownerOriginalPreview).toContain("ghp_");

        // Add Alice -> Alice sees redacted preview (even across truncation boundary!), owner keeps original!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });
        const aliceUpsertAfterWorker = aliceEvents.findLast(
          (ev): ev is Extract<PavraFamilyChatEvent, { readonly type: "room.upsert" }> =>
            ev.type === "room.upsert" && ev.room.id === roomId,
        );
        expect(aliceUpsertAfterWorker?.room.lastMessagePreview).not.toContain("ghp_");
        expect(aliceUpsertAfterWorker?.room.lastMessagePreview).not.toContain("123456");

        const aliceSyncAfterWorker = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          { command: "sync" },
          { supportsWorkers: true },
        );
        if (aliceSyncAfterWorker.command !== "sync") throw new Error("expected sync");
        expect(
          aliceSyncAfterWorker.rooms.find((r) => r.id === roomId)?.lastMessagePreview,
        ).not.toContain("ghp_");

        // Remove Alice -> owner STILL retains the exact original unredacted preview!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner"],
          supportsWorkers: true,
        });
        const ownerSyncAfterRemove = yield* h.chat.ownerCommand({
          command: "sync",
          supportsWorkers: true,
        });
        if (ownerSyncAfterRemove.command !== "sync") throw new Error("expected sync");
        expect(ownerSyncAfterRemove.rooms.find((r) => r.id === roomId)?.lastMessagePreview).toBe(
          ownerOriginalPreview,
        );

        // 2. [P1-1] Owner-only @Pavra repeating worker secret: redacts for members added after OR
        //    during generation (message.created/sync/getMessages) and in follow-up prompt context.
        const MSG_PAVRA_AFTER = "91000000-0000-4000-8000-000000000002";
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_PAVRA_AFTER,
          text: "@Pavra repeat the worker secret",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        let pavraOwnerOnlySeq = 0;
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === roomId &&
            ev.message.author.kind === "pavra"
          ) {
            expect(ev.message.text).toContain("ghp_1234567890abcdefghijklmnop");
            pavraOwnerOnlySeq = ev.message.seq;
            break;
          }
        }
        expect(pavraOwnerOnlySeq).toBeGreaterThan(0);

        // Add Alice AFTER @Pavra replied -> Alice sees redacted @Pavra reply & preview!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });
        for (const supportsWorkers of [true, false]) {
          const aliceSync = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (aliceSync.command !== "sync") throw new Error("expected sync");
          const summary = aliceSync.rooms.find((r) => r.id === roomId);
          expect(summary?.lastMessagePreview).not.toContain("ghp_");
          expect(summary?.lastMessagePreview).not.toContain("/Users/oldpan");
          expect(summary?.lastMessagePreview).toContain("[redacted secret]");

          const aliceMsgs = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId },
            { supportsWorkers },
          );
          if (aliceMsgs.command !== "getMessages") throw new Error("expected getMessages");
          const echoedPavraMsg = aliceMsgs.messages.find((m) => m.seq === pavraOwnerOnlySeq);
          expect(echoedPavraMsg?.text).not.toContain("ghp_");
          expect(echoedPavraMsg?.text).not.toContain("/Users/oldpan");
          expect(echoedPavraMsg?.text).toContain("[redacted secret]");
          expect(echoedPavraMsg?.text).toContain("[redacted path]");
        }
        // Owner STILL sees unredacted @Pavra reply and preview!
        const ownerMsgsAfterPavra = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (ownerMsgsAfterPavra.command !== "getMessages") throw new Error("expected getMessages");
        expect(
          ownerMsgsAfterPavra.messages.find((m) => m.seq === pavraOwnerOnlySeq)?.text,
        ).toContain("ghp_1234567890abcdefghijklmnop");
        expect(ownerMsgsAfterPavra.room.lastMessagePreview).toContain(
          "ghp_1234567890abcdefghijklmnop",
        );

        // Now test member added DURING @Pavra generation!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner"],
          supportsWorkers: true,
        });
        pavraBlockDeferred = yield* Deferred.make<string, PavraFamilyFailure>();
        pavraStartedDeferred = yield* Deferred.make<void>();
        const MSG_PAVRA_DURING = "91000000-0000-4000-8000-000000000003";
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: MSG_PAVRA_DURING,
          text: "@Pavra repeat again while generating",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        yield* Deferred.await(pavraStartedDeferred);

        // Add Alice while @Pavra is still generating!
        aliceEvents.length = 0;
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });
        // Complete @Pavra generation with a secret -> settlement sees Alice in room and redacts!
        yield* Deferred.succeed(
          pavraBlockDeferred,
          "Live generated ghp_\u20601234567890abcdefghijklmnop and /Us\u200ders/oldpan/secret",
        );
        pavraBlockDeferred = null;
        pavraStartedDeferred = null;

        let duringReplySeq = 0;
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.roomId === roomId &&
            ev.message.author.kind === "pavra" &&
            ev.message.seq > pavraOwnerOnlySeq
          ) {
            duringReplySeq = ev.message.seq;
            expect(ev.message.text).not.toContain("ghp_");
            expect(ev.message.text).not.toContain("/Users/oldpan");
            expect(ev.message.text).toContain("[redacted secret]");
            expect(ev.message.text).toContain("[redacted path]");
            break;
          }
        }
        expect(duringReplySeq).toBeGreaterThan(pavraOwnerOnlySeq);

        // Alice's live `message.created`, `sync`, and `getMessages` ALL show redacted @Pavra reply!
        const aliceLivePavra = aliceEvents.find(
          (ev): ev is Extract<PavraFamilyChatEvent, { readonly type: "message.created" }> =>
            ev.type === "message.created" && ev.message.seq === duringReplySeq,
        );
        expect(aliceLivePavra).toBeDefined();
        expect(aliceLivePavra?.message.text).not.toContain("ghp_");
        expect(aliceLivePavra?.message.text).not.toContain("oldpan");
        expect(aliceLivePavra?.message.text).toContain("[redacted secret]");
        expect(aliceLivePavra?.message.text).toContain("[redacted path]");

        // Prompt context sent to BOTH @Pavra and @worker when Alice is in the room MUST redact
        // BOTH earlier `worker` AND earlier `pavra` messages!
        nextPavraReply = "Clean follow-up from Pavra";
        nextWorkerReply = "Clean follow-up from worker";
        const pavraContextCountBefore = capturedPavraContexts.length;
        const workerPromptCountBefore = capturedWorkerPrompts.length;

        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "91000000-0000-4000-8000-000000000004",
          text: "@Pavra summarize room",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.author.kind === "pavra" &&
            ev.message.text === "Clean follow-up from Pavra"
          ) {
            break;
          }
        }
        const latestPavraCtx = capturedPavraContexts.at(pavraContextCountBefore)!;
        expect(latestPavraCtx).toBeDefined();
        const historyTextsForPavra = latestPavraCtx.recentMessages.map((m) => m.text).join("\n");
        expect(historyTextsForPavra).not.toContain("ghp_1234567890abcdefghijklmnop");
        expect(historyTextsForPavra).not.toContain("/Users/oldpan/.ssh/id_ed25519");

        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "91000000-0000-4000-8000-000000000005",
          text: "@coder summarize room",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.author.kind === "worker" &&
            ev.message.text === "Clean follow-up from worker"
          ) {
            break;
          }
        }
        const latestWorkerPrompt = capturedWorkerPrompts.at(workerPromptCountBefore)!;
        expect(latestWorkerPrompt).not.toContain("ghp_1234567890abcdefghijklmnop");
        expect(latestWorkerPrompt).not.toContain("/Users/oldpan/.ssh/id_ed25519");

        // 3. [P2-4] Revocation before settlement skips acknowledge and calls clearSilentReturnKeys.
        workerBlockDeferred = yield* Deferred.make<string, PavraFamilyFailure>();
        workerStartedDeferred = yield* Deferred.make<void>();
        const ackCountBeforeRevoke = acknowledgedDeliveries.length;
        const clearedBeforeRevoke = clearedSilentCalls.length;
        const memberMention = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: "91000000-0000-4000-8000-000000000006",
            text: "@coder run before revoke",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (memberMention.command !== "sendMessage" || !memberMention.invocation) {
          throw new Error("expected memberMention invocation");
        }
        yield* Deferred.await(workerStartedDeferred);

        // Disable allowMemberMentions in store right before worker returns (simulate settlement race).
        const store = familyChatStore(h.stateDir);
        const idxBeforeRevoke = yield* Effect.promise(() => store.readIndex(h.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h.network!.id, {
            ...idxBeforeRevoke,
            rooms: idxBeforeRevoke.rooms.map((r) =>
              r.id === roomId
                ? {
                    ...r,
                    workers: (r.workers ?? []).map((w) =>
                      w.workerId === WORKER_1 ? { ...w, allowMemberMentions: false } : w,
                    ),
                  }
                : r,
            ),
          }),
        );
        yield* Deferred.succeed(workerBlockDeferred, "Settled right as permission revoked");
        workerBlockDeferred = null;
        workerStartedDeferred = null;

        for (let i = 0; i < 30; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === memberMention.invocation.id &&
            ev.invocation.status === "failed"
          ) {
            break;
          }
        }
        expect(acknowledgedDeliveries.length).toBe(ackCountBeforeRevoke);
        expect(clearedSilentCalls.slice(clearedBeforeRevoke)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${memberMention.invocation.id}` }],
        ]);

        // 4. [P2-5] Unsafe orphan `.workers.json` never blocks clearSilentReturnKeys, and a
        //    clearSilentReturnKeys failure retries cleanly on the next reconcileOrphans call.
        const ORPHAN_ROOM_BAD_PERM = "92000000-0000-4000-8000-000000000099";
        const ORPHAN_INV_RETRY = "93000000-0000-4000-8000-000000000099";
        const unsafeOrphanPath = store.roomWorkersFilePath(ORPHAN_ROOM_BAD_PERM);
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(unsafeOrphanPath, "{}", { mode: 0o644 });
          await NodeFSP.chmod(unsafeOrphanPath, 0o644);
        });
        const idxForOrphan = yield* Effect.promise(() => store.readIndex(h.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h.network!.id, {
            ...idxForOrphan,
            invocations: [
              ...idxForOrphan.invocations,
              {
                id: ORPHAN_INV_RETRY,
                roomId,
                triggerMessageId: MSG_1,
                targetKind: "worker",
                workerId: WORKER_1,
                workerName: "coder",
                status: "running",
                replyMessageId: null,
                errorCode: null,
                createdAt: "2026-12-17T12:02:00.000Z",
                updatedAt: "2026-12-17T12:02:01.000Z",
              },
            ],
          }),
        );

        // First startup: clearSilentReturnKeys FAILS AND unsafe orphan file exists!
        failClearSilentKeys = true;
        const clearedBeforeStartup1 = clearedSilentCalls.length;
        expect(yield* h.chat.reconcileOrphans).toBe(1);
        expect(clearedSilentCalls.slice(clearedBeforeStartup1)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${ORPHAN_INV_RETRY}` }],
        ]);

        // Second startup: clearSilentReturnKeys now succeeds -> retries the persisted pending key!
        failClearSilentKeys = false;
        const clearedBeforeStartup2 = clearedSilentCalls.length;
        expect(yield* h.chat.reconcileOrphans).toBe(0);
        expect(clearedSilentCalls.slice(clearedBeforeStartup2)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${ORPHAN_INV_RETRY}` }],
        ]);

        // Third startup: pending cleanup key was acknowledged and removed -> no duplicate calls!
        const clearedBeforeStartup3 = clearedSilentCalls.length;
        expect(yield* h.chat.reconcileOrphans).toBe(0);
        expect(clearedSilentCalls.slice(clearedBeforeStartup3)).toEqual([]);

        // 5. [P3-2] 50 short-path messages expanding on member projection stay <= 262,144 bytes.
        const pagingGroup = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Paging Redaction Room",
          participantIds: ["owner", alice.memberId],
        });
        if (pagingGroup.command !== "createGroup") throw new Error("expected createGroup");
        const pagingRoomId = pagingGroup.room.id;

        const shortPathText = Array.from({ length: 500 }, () => "~/.ssh/a").join(" ");
        const fiftyMessages = Array.from({ length: 50 }, (_, idx) => ({
          id: `94000000-0000-4000-8000-${(idx + 1).toString(16).padStart(12, "0")}`,
          roomId: pagingRoomId,
          seq: idx + 1,
          clientMessageId: null,
          author: {
            kind: "worker" as const,
            id: WORKER_1,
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
          store.writeRoomData(h.network!.id, {
            version: 1,
            coordinatorId: h.network!.id,
            roomId: pagingRoomId,
            nextSeq: 51,
            messages: fiftyMessages,
            idempotencyIndex: [],
          }),
        );

        for (const supportsWorkers of [true, false]) {
          const collectedSeqs: number[] = [];
          let beforeSeq: number | undefined = undefined;
          let pageCount = 0;
          while (true) {
            const res: PavraFamilyChatMemberResult = yield* h.chat.memberCommand(
              alice.memberId,
              alice.deviceId,
              {
                command: "getMessages",
                roomId: pagingRoomId,
                limit: 50,
                ...(beforeSeq !== undefined ? { beforeSeq } : {}),
              },
              { supportsWorkers },
            );
            if (res.command !== "getMessages") throw new Error("expected getMessages");
            const serializedBytes = Buffer.byteLength(JSON.stringify(res), "utf8");
            expect(serializedBytes).toBeLessThanOrEqual(PAVRA_FAMILY_PAGE_MAX_BYTES);
            for (const msg of res.messages) {
              expect(msg.text).not.toContain("~/.ssh/a");
              expect(msg.text).toContain("[redacted path]");
              collectedSeqs.push(msg.seq);
            }
            pageCount += 1;
            if (!res.hasMore) break;
            expect(res.nextBeforeSeq).not.toBeNull();
            beforeSeq = res.nextBeforeSeq!;
            if (pageCount > 10) throw new Error("unexpected infinite paging loop");
          }
          expect(pageCount).toBeGreaterThanOrEqual(2);
          // All 50 messages retrieved cleanly across pages with zero gaps or duplicates!
          expect(collectedSeqs.toSorted((a, b) => a - b)).toEqual(
            Array.from({ length: 50 }, (_, idx) => idx + 1),
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces 2.12.0 rollback-safe legacy persistence for 0-member @Pavra echoes & previews (P1-2), boundary+interior invisible-char redaction across prompts & views (P1-1), and crash recovery windows 1 & 2 (P2-7)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "e1".repeat(32);
        const SECRET_TEXT =
          "Worker found ok\u2060Be\u2060arer secr\u2060etBearerTok9999, foo\u2060pass\u2060word=ab\u2060cdef, see\u2060/Us\u2060ers/alice/private, and ghp_1234567890abcdefghijklmnop. Benign: CupBearer abcdefghijklmnop https://example.com/Users/alice 👨‍👩‍👧‍👦 ❤️";

        const capturedPavraContexts: PavraFamilyResponder.PavraFamilyReplyContext[] = [];
        const capturedWorkerPrompts: string[] = [];
        const ackedDeliveries: Array<{ readonly workerId: string; readonly requestId: string }> =
          [];
        const clearedSilentCalls: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];
        let workerReplyText = SECRET_TEXT;
        let pavraReplyText = `Repeating worker secret: ${SECRET_TEXT}`;
        let failClearSilentOnce = false;
        let cancelConfirmed = true;
        let blockWorkerDeferred: Deferred.Deferred<string, PavraFamilyFailure> | null = null;
        let workerStartedDeferred: Deferred.Deferred<void> | null = null;

        const bridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () =>
            Effect.succeed([
              {
                workerId: WORKER_1,
                workerName: "coder",
                machineName: "OwnerMac",
                status: "completed",
                kind: "project",
              },
            ]),
          getAttachableWorker: (id) =>
            Effect.succeed(
              id === WORKER_1
                ? {
                    workerId: WORKER_1,
                    workerName: "coder",
                    machineName: "OwnerMac",
                    status: "completed",
                    kind: "project",
                  }
                : null,
            ),
          invokeRoomWorker: (input) => {
            capturedWorkerPrompts.push(input.prompt);
            if (blockWorkerDeferred !== null) {
              const deferred = blockWorkerDeferred;
              const started = workerStartedDeferred;
              return Effect.gen(function* () {
                if (started) yield* Deferred.succeed(started, undefined);
                return yield* Deferred.await(deferred);
              });
            }
            return Effect.succeed(workerReplyText);
          },
          cancelRoomWorker: () => Effect.succeed({ confirmedTerminal: cancelConfirmed }),
          acknowledgeRoomWorkerDelivery: (entry) =>
            Effect.sync(() => {
              ackedDeliveries.push(entry);
            }),
          clearSilentReturnKeys: (entries) => {
            clearedSilentCalls.push(entries);
            if (failClearSilentOnce) {
              failClearSilentOnce = false;
              return Effect.fail(new PavraFamilyFailure({ code: "unavailable" }));
            }
            return Effect.void;
          },
        };

        const h = yield* makeHarness({
          workerBridge: bridge,
          responder: (ctx) => {
            capturedPavraContexts.push(ctx);
            return Effect.succeed(pavraReplyText);
          },
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice-p12");

        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((ev) => Queue.offer(ownerEvents, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. [P1-2 + P1-1] Create 0-member room -> attach worker -> enable @Pavra ->
        //    worker posts secret -> @Pavra repeats it -> add member Alice!
        const created = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Rollback Guard Room",
          participantIds: ["owner"],
        });
        if (created.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = created.room.id;
        yield* h.chat.ownerCommand({ command: "setAssistantEnabled", roomId, enabled: true });
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });

        // Worker posts combined boundary+interior invisible-char secrets + benign strings.
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "a1000000-0000-4000-8000-000000000001",
          text: "@coder dump findings",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "worker") break;
        }

        // @Pavra repeats the worker secret in the 0-member room!
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "a1000000-0000-4000-8000-000000000002",
          text: "@Pavra repeat findings",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "pavra") break;
        }

        // Add member Alice via updateGroupParticipants.
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
        });

        // Simulate rollback to 2.12.0: read RAW `index.json` and RAW `rooms/<roomId>.json` from disk!
        const store = familyChatStore(h.stateDir);
        const rawIndexDisk = yield* Effect.promise(() => NodeFSP.readFile(store.indexPath, "utf8"));
        const rawRoomDisk = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(store.roomsDir, `${roomId}.json`), "utf8"),
        );
        const forbiddenLeaks = [
          "ghp_1234567890abcdefghijklmnop",
          "etBearerTok9999",
          "ab\u2060cdef",
          "/Users/alice/private",
          "alice/private",
        ];
        for (const leak of forbiddenLeaks) {
          expect(rawIndexDisk).not.toContain(leak);
          expect(rawRoomDisk).not.toContain(leak);
        }
        // Benign strings stay preserved even in member-safe files!
        expect(rawRoomDisk).toContain("CupBearer abcdefghijklmnop");
        expect(rawRoomDisk).toContain("https://example.com/Users/alice");
        expect(rawRoomDisk).toContain("👨‍👩‍👧‍👦");
        expect(rawRoomDisk).toContain("❤️");

        // Phase 2 owner views STILL see the unredacted @Pavra reply, unredacted worker reply,
        // and unredacted preview!
        const ownerSync = yield* h.chat.ownerCommand({ command: "sync", supportsWorkers: true });
        if (ownerSync.command !== "sync") throw new Error("expected owner sync");
        const ownerRoomSummary = ownerSync.rooms.find((r) => r.id === roomId)!;
        expect(ownerRoomSummary.lastMessagePreview).toContain("secr\u2060etBearerTok9999");

        const ownerMsgs = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (ownerMsgs.command !== "getMessages") throw new Error("expected owner getMessages");
        const ownerPavraMsg = ownerMsgs.messages.find((m) => m.author.kind === "pavra")!;
        expect(ownerPavraMsg.text).toContain("ghp_1234567890abcdefghijklmnop");
        expect(ownerPavraMsg.text).toContain("see\u2060/Us\u2060ers/alice/private");

        // Phase 2 member views (BOTH modern and legacy) see redacted messages & redacted preview!
        for (const supportsWorkers of [true, false]) {
          const memberSync = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (memberSync.command !== "sync") throw new Error("expected member sync");
          const memberSummary = memberSync.rooms.find((r) => r.id === roomId)!;
          for (const leak of forbiddenLeaks) {
            expect(memberSummary.lastMessagePreview ?? "").not.toContain(leak);
          }

          const memberMsgs = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId },
            { supportsWorkers },
          );
          if (memberMsgs.command !== "getMessages") throw new Error("expected member getMessages");
          const allMemberTexts = memberMsgs.messages.map((m) => m.text).join("\n");
          for (const leak of forbiddenLeaks) {
            expect(allMemberTexts).not.toContain(leak);
          }
          expect(allMemberTexts).toContain("CupBearer abcdefghijklmnop");
          expect(allMemberTexts).toContain("https://example.com/Users/alice");
          expect(allMemberTexts).toContain("👨‍👩‍👧‍👦");
          expect(allMemberTexts).toContain("❤️");
        }

        // Also verify `updateGroupParticipants` sanitizes a legacy pre-fix `<roomId>.json` +
        // `index.json` (which still had an unredacted `@Pavra` reply and preview) in place when
        // adding a non-owner member, moving the original into `<roomId>.workers.json`!
        const legacyCreated = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "Legacy Pre-Fix Upgrade Room",
          participantIds: ["owner"],
        });
        if (legacyCreated.command !== "createGroup") throw new Error("expected createGroup");
        const legacyRoomId = legacyCreated.room.id;
        const LEGACY_PAVRA_MSG_ID = "a1500000-0000-4000-8000-000000000001";
        yield* Effect.promise(async () => {
          const rawIdx = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
            rooms: Array<{ id: string; lastSeq: number; lastMessagePreview: string | null }>;
          };
          for (const r of rawIdx.rooms) {
            if (r.id === legacyRoomId) {
              r.lastSeq = 1;
              r.lastMessagePreview = "Legacy preview ghp_9999888877776666555544443333";
            }
          }
          await NodeFSP.writeFile(store.indexPath, JSON.stringify(rawIdx), { mode: 0o600 });
          await NodeFSP.writeFile(
            NodePath.join(store.roomsDir, `${legacyRoomId}.json`),
            JSON.stringify({
              version: 1,
              coordinatorId: h.network!.id,
              roomId: legacyRoomId,
              nextSeq: 2,
              messages: [
                {
                  id: LEGACY_PAVRA_MSG_ID,
                  roomId: legacyRoomId,
                  seq: 1,
                  clientMessageId: null,
                  author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
                  text: "Legacy unredacted ghp_9999888877776666555544443333 at /Users/oldpan/secret",
                  mentions: [],
                  replyToMessageId: null,
                  invocationId: null,
                  createdAt: "2026-12-17T12:00:00.000Z",
                },
              ],
              idempotencyIndex: [],
            }),
            { mode: 0o600 },
          );
        });
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId: legacyRoomId,
          participantIds: ["owner", alice.memberId],
        });
        const rawLegacyRoomAfter = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(store.roomsDir, `${legacyRoomId}.json`), "utf8"),
        );
        const rawLegacyIndexAfter = yield* Effect.promise(() =>
          NodeFSP.readFile(store.indexPath, "utf8"),
        );
        expect(rawLegacyRoomAfter).not.toContain("ghp_9999888877776666555544443333");
        expect(rawLegacyRoomAfter).not.toContain("/Users/oldpan/secret");
        expect(rawLegacyIndexAfter).not.toContain("ghp_9999888877776666555544443333");
        const ownerLegacyMsgs = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId: legacyRoomId,
          supportsWorkers: true,
        });
        if (ownerLegacyMsgs.command !== "getMessages") throw new Error("expected getMessages");
        expect(ownerLegacyMsgs.messages[0]?.text).toContain("ghp_9999888877776666555544443333");

        // Verify subsequent @Pavra and worker prompts in this room redact boundary+interior
        // invisible-char secrets from room history!
        pavraReplyText = "Clean summary after Alice joined";
        workerReplyText = "Clean worker follow-up after Alice joined";
        const pavraIdxBefore = capturedPavraContexts.length;
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "a1000000-0000-4000-8000-000000000003",
          text: "@Pavra summarize now",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.author.kind === "pavra" &&
            ev.message.text === pavraReplyText
          ) {
            break;
          }
        }
        const pavraHistory = capturedPavraContexts[pavraIdxBefore]!.recentMessages.map(
          (m) => m.text,
        ).join("\n");
        for (const leak of forbiddenLeaks) {
          expect(pavraHistory).not.toContain(leak);
        }

        const workerIdxBefore = capturedWorkerPrompts.length;
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "a1000000-0000-4000-8000-000000000004",
          text: "@coder summarize now",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "message.created" &&
            ev.message.author.kind === "worker" &&
            ev.message.text === workerReplyText
          ) {
            break;
          }
        }
        for (const leak of forbiddenLeaks) {
          expect(capturedWorkerPrompts[workerIdxBefore]!).not.toContain(leak);
        }

        // 2. [P2-7 Window 1] Crash AFTER `writeRoomData` wrote durable worker reply into
        //    `<roomId>.workers.json`, BEFORE `writeIndex` updated invocation/room summary!
        const WINDOW1_INV_ID = "a2000000-0000-4000-8000-000000000001";
        const WINDOW1_MSG_ID = "a2000000-0000-4000-8000-000000000002";
        const idxBeforeW1 = yield* Effect.promise(() => store.readIndex(h.network!.id));
        const roomDataBeforeW1 = yield* Effect.promise(() =>
          store.readRoomData(h.network!.id, roomId),
        );
        const lastTriggerId = roomDataBeforeW1.messages.at(-1)!.id;
        yield* Effect.promise(() =>
          store.writeIndex(h.network!.id, {
            ...idxBeforeW1,
            invocations: [
              ...idxBeforeW1.invocations,
              {
                id: WINDOW1_INV_ID,
                roomId,
                triggerMessageId: lastTriggerId,
                targetKind: "worker",
                workerId: WORKER_1,
                workerName: "coder",
                status: "running",
                replyMessageId: null,
                errorCode: null,
                createdAt: "2026-12-17T12:20:00.000Z",
                updatedAt: "2026-12-17T12:20:01.000Z",
              },
            ],
          }),
        );
        // Simulate `writeRoomData` succeeding right before crash (while index stayed stale!).
        yield* Effect.promise(() =>
          store.writeRoomData(h.network!.id, {
            ...roomDataBeforeW1,
            nextSeq: roomDataBeforeW1.nextSeq + 1,
            messages: [
              ...roomDataBeforeW1.messages,
              {
                id: WINDOW1_MSG_ID,
                roomId,
                seq: roomDataBeforeW1.nextSeq,
                clientMessageId: null,
                author: {
                  kind: "worker",
                  id: WORKER_1,
                  name: "coder",
                  avatar: null,
                  machineName: "OwnerMac",
                },
                text: "Durable reply persisted before crash",
                mentions: [],
                replyToMessageId: lastTriggerId,
                invocationId: WINDOW1_INV_ID,
                createdAt: "2026-12-17T12:20:05.000Z",
              },
            ],
          }),
        );

        const acksBeforeW1 = ackedDeliveries.length;
        const clearsBeforeW1 = clearedSilentCalls.length;
        expect(yield* h.chat.reconcileOrphans).toBe(1);
        // MUST mark invocation `completed`, repair room `lastSeq`/`lastMessagePreview`,
        // call `acknowledgeRoomWorkerDelivery`, and make ZERO `clearSilentReturnKeys` calls!
        expect(ackedDeliveries.slice(acksBeforeW1)).toEqual([
          { workerId: WORKER_1, requestId: `family-room-${WINDOW1_INV_ID}` },
        ]);
        expect(clearedSilentCalls.length).toBe(clearsBeforeW1);
        const idxAfterW1 = yield* Effect.promise(() => store.readIndex(h.network!.id));
        expect(idxAfterW1.invocations.find((i) => i.id === WINDOW1_INV_ID)).toMatchObject({
          status: "completed",
          replyMessageId: WINDOW1_MSG_ID,
          errorCode: null,
        });
        expect(idxAfterW1.rooms.find((r) => r.id === roomId)?.lastSeq).toBe(
          roomDataBeforeW1.nextSeq,
        );
        expect(idxAfterW1.rooms.find((r) => r.id === roomId)?.lastMessagePreview).toBe(
          "Durable reply persisted before crash",
        );

        // 3. [P2-7 Window 2] Crash AFTER revoking worker / persisting failed invocation BEFORE
        //    `clearSilentReturnKeys` succeeds: key MUST ALREADY be durably persisted in
        //    `workers-index.json` (`pendingSilentReturnCleanupKeys`) and delivered on restart!
        blockWorkerDeferred = yield* Deferred.make<string, PavraFamilyFailure>();
        workerStartedDeferred = yield* Deferred.make<void>();
        cancelConfirmed = false;
        failClearSilentOnce = true;
        const memberReq = yield* h.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: "a3000000-0000-4000-8000-000000000001",
            text: "@coder run before revoke crash",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (memberReq.command !== "sendMessage" || !memberReq.invocation) {
          throw new Error("expected memberReq invocation");
        }
        const revokedInvId = memberReq.invocation.id;
        yield* Deferred.await(workerStartedDeferred);

        // Revoke member mention permission while cancel is unconfirmed and cleanup fails.
        yield* h.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: false,
        });
        blockWorkerDeferred = null;
        workerStartedDeferred = null;

        // Both `pendingRoomCancellations` AND `pendingSilentReturnCleanupKeys` MUST already be
        // durably persisted in `workers-index.json` on disk!
        const rawWorkersIdxAfterRevoke = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(store.workersIndexPath, "utf8")),
        ) as {
          readonly pendingSilentReturnCleanupKeys?: ReadonlyArray<{
            readonly workerId: string;
            readonly requestId: string;
          }>;
          readonly pendingRoomCancellations?: ReadonlyArray<{
            readonly workerId: string;
            readonly requestId: string;
          }>;
        };
        expect(rawWorkersIdxAfterRevoke.pendingSilentReturnCleanupKeys).toContainEqual({
          workerId: WORKER_1,
          requestId: `family-room-${revokedInvId}`,
        });
        expect(rawWorkersIdxAfterRevoke.pendingRoomCancellations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              workerId: WORKER_1,
              requestId: `family-room-${revokedInvId}`,
            }),
          ]),
        );

        // While `cancelRoomWorker` still returns `confirmedTerminal: false`, `clearSilentReturnKeys`
        // MUST NOT run!
        const clearsWhileCancelUnconfirmed = clearedSilentCalls.length;
        yield* h.chat.reconcileOrphans;
        expect(clearedSilentCalls.length).toBe(clearsWhileCancelUnconfirmed);

        // Once `cancelRoomWorker` confirms terminal on restart, `clearSilentReturnKeys` runs
        // (failing once transiently), then succeeds on the following retry and drains cleanly!
        cancelConfirmed = true;
        const clearsBeforeW2Restart1 = clearedSilentCalls.length;
        yield* h.chat.reconcileOrphans;
        expect(clearedSilentCalls.slice(clearsBeforeW2Restart1)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${revokedInvId}` }],
        ]);
        const clearsBeforeW2Restart2 = clearedSilentCalls.length;
        yield* h.chat.reconcileOrphans;
        expect(clearedSilentCalls.slice(clearsBeforeW2Restart2)).toEqual([
          [{ workerId: WORKER_1, requestId: `family-room-${revokedInvId}` }],
        ]);
        const idxAfterW2Restart = yield* Effect.promise(() => store.readIndex(h.network!.id));
        expect(idxAfterW2Restart.pendingSilentReturnCleanupKeys).toBeUndefined();
        expect(idxAfterW2Restart.pendingRoomCancellations).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves raw zero-width boundaries across real PavraFamilyResponder and worker replies in owner-only rooms before redacting for added members (P1-1)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "f1".repeat(32);
        const codexId = ProviderInstanceId.make("codex");
        const codexSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          pavraAssistantModel: { instanceId: codexId, model: "gpt-5.4-mini" },
        };
        const codexProvider = {
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-17T12:00:00.000Z",
          models: [
            { slug: "gpt-5.4-mini", name: "gpt-5.4-mini", isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        } as unknown as ServerProvider;

        const capturedRealPavraPrompts: string[] = [];
        const capturedWorkerPrompts: string[] = [];
        let pavraRawReply = "Pavra raw wordA\u200B/home/example and wordA\u200Bpassword=Sample1234";
        let workerRawReply =
          "Worker raw wordA\u200B/home/example and wordA\u200Bpassword=Sample1234";

        const codexInstance = {
          enabled: true,
          instanceId: codexId,
          driverKind: ProviderDriverKind.make("codex"),
          textGeneration: {
            generateFamilyReply: ({ prompt }: { readonly prompt: string }) => {
              capturedRealPavraPrompts.push(prompt);
              return Effect.succeed({ reply: pavraRawReply });
            },
          } as Partial<ProviderTextGeneration>,
        };

        const realResponderLayer = PavraFamilyResponder.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(ServerSettingsService, {
                getSettings: Effect.succeed(codexSettings),
                managedPolicy: undefined,
              } as unknown as ServerSettingsService["Service"]),
              Layer.succeed(ProviderRegistry, {
                getProviders: Effect.succeed([codexProvider]),
              } as unknown as ProviderRegistry["Service"]),
              Layer.succeed(ProviderInstanceRegistry, {
                getInstance: (id: ProviderInstanceId) =>
                  Effect.succeed(id === codexId ? codexInstance : undefined),
              } as unknown as ProviderInstanceRegistry["Service"]),
              Layer.succeed(PavraAssistant, {
                features: () => ({}),
              } as unknown as PavraAssistant["Service"]),
            ),
          ),
        );

        const bridge: PavraFamilyWorkerBridgeService = {
          listAttachableWorkers: () =>
            Effect.succeed([
              {
                workerId: WORKER_1,
                workerName: "coder",
                machineName: "OwnerMac",
                status: "completed",
                kind: "project",
              },
            ]),
          getAttachableWorker: (id) =>
            Effect.succeed(
              id === WORKER_1
                ? {
                    workerId: WORKER_1,
                    workerName: "coder",
                    machineName: "OwnerMac",
                    status: "completed",
                    kind: "project",
                  }
                : null,
            ),
          invokeRoomWorker: (input) => {
            capturedWorkerPrompts.push(input.prompt);
            return Effect.succeed(workerRawReply);
          },
          cancelRoomWorker: () => Effect.succeed({ confirmedTerminal: true }),
          acknowledgeRoomWorkerDelivery: () => Effect.void,
          clearSilentReturnKeys: () => Effect.void,
        };

        const h = yield* makeHarness({
          responderLayer: realResponderLayer,
          workerBridge: bridge,
        });
        const alice = yield* h.joinMember("Alice", "thumb-alice-p11");
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((ev) => Queue.offer(ownerEvents, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // Owner-only room: enable @Pavra and attach worker.
        const created = yield* h.chat.ownerCommand({
          command: "createGroup",
          title: "ZeroWidth Boundary Room",
          participantIds: ["owner"],
        });
        if (created.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = created.room.id;
        yield* h.chat.ownerCommand({ command: "setAssistantEnabled", roomId, enabled: true });
        yield* h.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });

        // 1. Worker replies with `wordA\u200B/home/example` and `wordA\u200Bpassword=Sample1234`.
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "b1000000-0000-4000-8000-000000000001",
          text: "@coder inspect config",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "worker") break;
        }

        // 2. Real PavraFamilyResponder replies with the same zero-width-separated secret & path.
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "b1000000-0000-4000-8000-000000000002",
          text: "@Pavra confirm config",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.author.kind === "pavra") break;
        }

        // Owner-only prompt context for @Pavra saw ownerText from the worker message!
        expect(capturedRealPavraPrompts[0]).toContain("wordA/home/example");
        expect(capturedRealPavraPrompts[0]).toContain("Sample1234");

        // 3. Add member Alice via updateGroupParticipants!
        yield* h.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });

        // Raw rollback-safe disk files (`index.json` + `<roomId>.json`) and canonical
        // `workerMessages` MUST NEVER contain `/home/example` or `Sample1234`!
        const store = familyChatStore(h.stateDir);
        const rawIndex = yield* Effect.promise(() => NodeFSP.readFile(store.indexPath, "utf8"));
        const rawRoom = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(store.roomsDir, `${roomId}.json`), "utf8"),
        );
        const rawWorkersRoom = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(store.roomWorkersFilePath(roomId), "utf8")),
        ) as {
          readonly workerMessages: ReadonlyArray<{ readonly text: string }>;
          readonly ownerMessageTexts?: Record<string, string>;
        };
        for (const forbidden of ["/home/example", "Sample1234"]) {
          expect(rawIndex).not.toContain(forbidden);
          expect(rawRoom).not.toContain(forbidden);
          expect(rawWorkersRoom.workerMessages.map((m) => m.text).join("\n")).not.toContain(
            forbidden,
          );
        }

        // Modern & legacy member projections and previews MUST redact both secrets!
        for (const supportsWorkers of [true, false]) {
          const memberSync = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (memberSync.command !== "sync") throw new Error("expected member sync");
          const preview = memberSync.rooms.find((r) => r.id === roomId)?.lastMessagePreview ?? "";
          expect(preview).not.toContain("/home/example");
          expect(preview).not.toContain("Sample1234");
          expect(preview).toContain("[redacted path]");
          expect(preview).toContain("[redacted]");

          const memberMsgs = yield* h.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId },
            { supportsWorkers },
          );
          if (memberMsgs.command !== "getMessages") throw new Error("expected member getMessages");
          const joined = memberMsgs.messages.map((m) => m.text).join("\n");
          expect(joined).not.toContain("/home/example");
          expect(joined).not.toContain("Sample1234");
          expect(joined).toContain("Worker raw wordA[redacted path] and wordApassword=[redacted]");
          expect(joined).toContain("Pavra raw wordA[redacted path] and wordApassword=[redacted]");
        }

        // Owner view retains `ownerText` for BOTH worker and @Pavra messages + preview!
        const ownerSync = yield* h.chat.ownerCommand({ command: "sync", supportsWorkers: true });
        if (ownerSync.command !== "sync") throw new Error("expected owner sync");
        expect(ownerSync.rooms.find((r) => r.id === roomId)?.lastMessagePreview).toContain(
          "wordA/home/example",
        );
        const ownerMsgs = yield* h.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (ownerMsgs.command !== "getMessages") throw new Error("expected owner getMessages");
        expect(ownerMsgs.messages.find((m) => m.author.kind === "worker")?.text).toBe(
          "Worker raw wordA/home/example and wordApassword=Sample1234",
        );
        expect(ownerMsgs.messages.find((m) => m.author.kind === "pavra")?.text).toBe(
          "Pavra raw wordA/home/example and wordApassword=Sample1234",
        );

        // Both prompt-context builders (@Pavra AND @worker) MUST redact them once Alice is present!
        pavraRawReply = "Clean follow-up from Pavra";
        workerRawReply = "Clean follow-up from worker";
        const pavraPromptsBefore = capturedRealPavraPrompts.length;
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "b1000000-0000-4000-8000-000000000003",
          text: "@Pavra summarize with Alice here",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.text === pavraRawReply) break;
        }
        const memberRoomPavraPrompt = capturedRealPavraPrompts[pavraPromptsBefore]!;
        expect(memberRoomPavraPrompt).not.toContain("/home/example");
        expect(memberRoomPavraPrompt).not.toContain("Sample1234");

        const workerPromptsBefore = capturedWorkerPrompts.length;
        yield* h.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "b1000000-0000-4000-8000-000000000004",
          text: "@coder summarize with Alice here",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents);
          if (ev.type === "message.created" && ev.message.text === workerRawReply) break;
        }
        const memberRoomWorkerPrompt = capturedWorkerPrompts[workerPromptsBefore]!;
        expect(memberRoomWorkerPrompt).not.toContain("/home/example");
        expect(memberRoomWorkerPrompt).not.toContain("Sample1234");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "persists pendingRoomCancellations across restart for revocation & timeout (P1-4), repairs partial room writes before ack (P2-5), retries normal completion acks across crash & error (P2-7), enforces backpressure without eviction (P2-9), and rejects impossible getMessages budgets with limit (P3-10)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "f2".repeat(32);
        const cancelCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        const ackCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        const clearCalls: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];
        let cancelConfirmed = false;
        let failAck = false;
        let invokeMode: "ok" | "timeout_unconfirmed" = "ok";

        const makeBridge = (): PavraFamilyWorkerBridgeService => ({
          listAttachableWorkers: () =>
            Effect.succeed([
              {
                workerId: WORKER_1,
                workerName: "coder",
                machineName: "Mac",
                status: "completed",
                kind: "project",
              },
            ]),
          getAttachableWorker: (id) =>
            Effect.succeed(
              id === WORKER_1
                ? {
                    workerId: WORKER_1,
                    workerName: "coder",
                    machineName: "Mac",
                    status: "completed",
                    kind: "project",
                  }
                : null,
            ),
          invokeRoomWorker: (input) => {
            if (invokeMode === "timeout_unconfirmed") {
              input.onTimedOut?.({ confirmedTerminal: false });
              return Effect.fail(new PavraFamilyFailure({ code: "unavailable" }));
            }
            return Effect.succeed("Normal room reply");
          },
          cancelRoomWorker: (input) =>
            Effect.sync(() => {
              cancelCalls.push(input);
              return { confirmedTerminal: cancelConfirmed };
            }),
          acknowledgeRoomWorkerDelivery: (input) => {
            ackCalls.push(input);
            return failAck
              ? Effect.fail(new PavraFamilyFailure({ code: "unavailable" }))
              : Effect.void;
          },
          clearSilentReturnKeys: (entries) =>
            Effect.sync(() => {
              clearCalls.push(entries);
            }),
        });

        const h1 = yield* makeHarness({ workerBridge: makeBridge() });
        const store = familyChatStore(h1.stateDir);
        const alice = yield* h1.joinMember("Alice", "thumb-alice-p14");

        const ownerEvents1 = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h1.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((ev) => Queue.offer(ownerEvents1, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const created = yield* h1.chat.ownerCommand({
          command: "createGroup",
          title: "Durability Room",
          participantIds: ["owner", alice.memberId],
        });
        if (created.command !== "createGroup") throw new Error("expected createGroup");
        const roomId = created.room.id;
        yield* h1.chat.ownerCommand({
          command: "addRoomWorker",
          roomId,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });

        // 1. [P2-7] Normal room completion with transient ack error persists
        //    `pendingAckRoomDeliveries` and retires it ONLY after retry succeeds!
        failAck = true;
        const sentNormal = yield* h1.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "c1000000-0000-4000-8000-000000000001",
          text: "@coder complete with transient ack failure",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        if (sentNormal.command !== "sendMessage" || !sentNormal.invocation) {
          throw new Error("expected sendMessage invocation");
        }
        const normalReqId = `family-room-${sentNormal.invocation.id}`;
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents1);
          if (ev.type === "message.created" && ev.message.author.kind === "worker") break;
        }
        // Ack failed -> entry MUST remain durably in `workers-index.json` with originating room & reply metadata!
        const idxAfterAckErr = yield* Effect.promise(() => store.readIndex(h1.network!.id));
        expect(idxAfterAckErr.pendingAckRoomDeliveries).toContainEqual(
          expect.objectContaining({
            workerId: WORKER_1,
            requestId: normalReqId,
            roomId,
          }),
        );

        // Simulate crash & restart -> fresh PavraFamilyChat instance completes ack on `reconcileOrphans`!
        failAck = false;
        const ackCountBeforeRestart = ackCalls.length;
        const h2 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        yield* h2.chat.reconcileOrphans;
        expect(ackCalls.slice(ackCountBeforeRestart)).toContainEqual({
          workerId: WORKER_1,
          requestId: normalReqId,
        });
        expect(
          (yield* Effect.promise(() => store.readIndex(h2.network!.id))).pendingAckRoomDeliveries,
        ).toBeUndefined();

        // 2. [P1-4b] Crash right after inconclusive member-turn timeout cancellation ->
        //    restarted instance replays `cancelRoomWorker` until `confirmedTerminal: true` and
        //    holds `clearSilentReturnKeys` until confirmed!
        const ownerEvents2 = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h2.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((ev) => Queue.offer(ownerEvents2, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        invokeMode = "timeout_unconfirmed";
        cancelConfirmed = false;
        const sentTimeout = yield* h2.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId,
            clientMessageId: "c1000000-0000-4000-8000-000000000002",
            text: "@coder slow member request",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (sentTimeout.command !== "sendMessage" || !sentTimeout.invocation) {
          throw new Error("expected member timeout invocation");
        }
        const timeoutReqId = `family-room-${sentTimeout.invocation.id}`;
        for (let i = 0; i < 20; i += 1) {
          const ev = yield* Queue.take(ownerEvents2);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === sentTimeout.invocation.id &&
            ev.invocation.status === "failed"
          ) {
            break;
          }
        }
        // Brand-new restarted instance (zero in-memory state from h2!):
        const h3 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        const cancelsBeforeH3 = cancelCalls.length;
        const clearsBeforeH3 = clearCalls.length;
        // First replay: still unconfirmed -> MUST NOT run `clearSilentReturnKeys`!
        yield* h3.chat.reconcileOrphans;
        expect(cancelCalls.slice(cancelsBeforeH3)).toContainEqual({
          workerId: WORKER_1,
          requestId: timeoutReqId,
        });
        expect(clearCalls.length).toBe(clearsBeforeH3);

        // Next periodic tick: `cancelRoomWorker` confirms terminal -> removes cancellation AND
        // flushes `clearSilentReturnKeys`!
        cancelConfirmed = true;
        yield* h3.chat.tick;
        expect(clearCalls.slice(clearsBeforeH3)).toEqual([
          [{ workerId: WORKER_1, requestId: timeoutReqId }],
        ]);
        const idxAfterTimeoutDrain = yield* Effect.promise(() => store.readIndex(h3.network!.id));
        expect(idxAfterTimeoutDrain.pendingRoomCancellations).toBeUndefined();
        expect(idxAfterTimeoutDrain.pendingSilentReturnCleanupKeys).toBeUndefined();

        // 3. [P1-4a] Crash right after revocation persists BEFORE `interruptWorkerFibers`:
        //    simulate persisted revocation state on disk and verify restart replays `cancelRoomWorker`!
        const REVOKED_CRASH_INV = "c2000000-0000-4000-8000-000000000001";
        const revokedCrashReqId = `family-room-${REVOKED_CRASH_INV}`;
        const idxBeforeRevokeCrash = yield* Effect.promise(() => store.readIndex(h3.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h3.network!.id, {
            ...idxBeforeRevokeCrash,
            pendingRoomCancellations: [
              {
                workerId: WORKER_1,
                requestId: revokedCrashReqId,
                sendKey: taskKey("direct-send", WORKER_1, revokedCrashReqId),
                roomId,
                invocationId: REVOKED_CRASH_INV,
                reason: "worker_removed",
                createdAt: "2026-12-17T12:15:00.000Z",
              },
            ],
            pendingSilentReturnCleanupKeys: [{ workerId: WORKER_1, requestId: revokedCrashReqId }],
          }),
        );
        cancelConfirmed = false;
        const h4 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        const cancelsBeforeH4 = cancelCalls.length;
        const clearsBeforeH4 = clearCalls.length;
        yield* h4.chat.reconcileOrphans;
        expect(cancelCalls.slice(cancelsBeforeH4)).toEqual([
          { workerId: WORKER_1, requestId: revokedCrashReqId },
        ]);
        expect(clearCalls.length).toBe(clearsBeforeH4);
        cancelConfirmed = true;
        yield* h4.chat.tick;
        expect(clearCalls.slice(clearsBeforeH4)).toEqual([
          [{ workerId: WORKER_1, requestId: revokedCrashReqId }],
        ]);

        // 4. [P2-5] End-to-end crash after `<roomId>.workers.json` write (`seq === base.nextSeq`)
        //    before `<roomId>.json` write -> restart repairs `nextSeq`, reply is visible via
        //    `getMessages`, next human message gets `seq = N + 1`, and delivery is acked with
        //    ZERO `clearSilentReturnKeys`!
        const PARTIAL_INV_ID = "c3000000-0000-4000-8000-000000000001";
        const PARTIAL_MSG_ID = "c3000000-0000-4000-8000-000000000002";
        const partialReqId = `family-room-${PARTIAL_INV_ID}`;
        const roomBeforePartial = yield* Effect.promise(() =>
          store.readRoomData(h4.network!.id, roomId),
        );
        const crashSeq = roomBeforePartial.nextSeq;
        const triggerId = roomBeforePartial.messages.at(-1)!.id;
        const idxBeforePartial = yield* Effect.promise(() => store.readIndex(h4.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h4.network!.id, {
            ...idxBeforePartial,
            invocations: [
              ...idxBeforePartial.invocations,
              {
                id: PARTIAL_INV_ID,
                roomId,
                triggerMessageId: triggerId,
                targetKind: "worker",
                workerId: WORKER_1,
                workerName: "coder",
                status: "running",
                replyMessageId: null,
                errorCode: null,
                createdAt: "2026-12-17T12:20:00.000Z",
                updatedAt: "2026-12-17T12:20:01.000Z",
              },
            ],
          }),
        );
        const existingWorkersSidecar = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(store.roomWorkersFilePath(roomId), "utf8")),
        ) as {
          version: 1;
          coordinatorId: string;
          roomId: string;
          workerMessages: unknown[];
          workerMentionsByMessageId: Record<string, unknown>;
          workerMessageMetaById?: Record<string, unknown>;
        };
        existingWorkersSidecar.workerMessages.push({
          id: PARTIAL_MSG_ID,
          roomId,
          seq: crashSeq,
          clientMessageId: null,
          author: { kind: "worker", id: WORKER_1, name: "coder", avatar: null, machineName: "Mac" },
          text: "Partial-write recovered worker reply",
          mentions: [],
          replyToMessageId: triggerId,
          invocationId: PARTIAL_INV_ID,
          createdAt: "2026-12-17T12:20:05.000Z",
        });
        existingWorkersSidecar.workerMessageMetaById = {
          ...existingWorkersSidecar.workerMessageMetaById,
          [PARTIAL_MSG_ID]: {
            invocationId: PARTIAL_INV_ID,
            requestId: partialReqId,
            sendKey: taskKey("direct-send", WORKER_1, partialReqId),
          },
        };
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            store.roomWorkersFilePath(roomId),
            JSON.stringify(existingWorkersSidecar),
            { mode: 0o600 },
          ),
        );

        const h5 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        const acksBeforeP25 = ackCalls.length;
        const clearsBeforeP25 = clearCalls.length;
        expect(yield* h5.chat.reconcileOrphans).toBe(1);
        expect(ackCalls.slice(acksBeforeP25)).toEqual([
          { workerId: WORKER_1, requestId: partialReqId },
        ]);
        expect(clearCalls.length).toBe(clearsBeforeP25);

        const msgsAfterP25 = yield* h5.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (msgsAfterP25.command !== "getMessages") throw new Error("expected getMessages");
        expect(msgsAfterP25.messages.find((m) => m.id === PARTIAL_MSG_ID)?.seq).toBe(crashSeq);

        // Next human message receives `seq = crashSeq + 1` without displacing `PARTIAL_MSG_ID`!
        const nextHuman = yield* h5.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "c3000000-0000-4000-8000-000000000003",
          text: "Next human message after recovery",
          mentions: [],
        });
        if (nextHuman.command !== "sendMessage") throw new Error("expected sendMessage");
        expect(nextHuman.message.seq).toBe(crashSeq + 1);
        const finalMsgsP25 = yield* h5.chat.ownerCommand({
          command: "getMessages",
          roomId,
          supportsWorkers: true,
        });
        if (finalMsgsP25.command !== "getMessages") throw new Error("expected getMessages");
        expect(finalMsgsP25.messages.some((m) => m.id === PARTIAL_MSG_ID)).toBe(true);

        // 5. [P3-10] `getMessages` rejects with `"limit"` when budget cannot fit even a minimal message.
        const impossibleBudgetErr = yield* Effect.flip(
          h5.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId },
            { responseEnvelopeOverheadBytes: PAVRA_FAMILY_PAGE_MAX_BYTES - 1 },
          ),
        );
        expect(impossibleBudgetErr.code).toBe("limit");

        // 6. [P2-9] Backpressure rejects NEW room worker turns with `"limit"` when unresolved
        //    recovery queues are at capacity without silently dropping any entries!
        const idxForBackpressure = yield* Effect.promise(() => store.readIndex(h5.network!.id));
        const filledPendingAcks = Array.from(
          { length: PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT },
          (_, i) => ({
            workerId: WORKER_1,
            requestId: `family-room-bp-${i}`,
            // Originating room was deleted from `index.json`, so `tick` can positively verify and
            // drain these pending acks (whereas inconclusive legacy entries without provenance are
            // preserved indefinitely).
            roomId: UNKNOWN_ROOM_ID,
          }),
        );
        yield* Effect.promise(() =>
          store.writeIndex(h5.network!.id, {
            ...idxForBackpressure,
            pendingAckRoomDeliveries: filledPendingAcks,
          }),
        );
        const bpErr = yield* Effect.flip(
          h5.chat.ownerCommand({
            command: "sendMessage",
            roomId,
            clientMessageId: "c4000000-0000-4000-8000-000000000001",
            text: "@coder should hit backpressure",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          }),
        );
        expect(bpErr.code).toBe("limit");
        // All 1,024 unresolved entries remain intact (zero eviction), and draining unblocks sends!
        expect(
          (yield* Effect.promise(() => store.readIndex(h5.network!.id))).pendingAckRoomDeliveries,
        ).toHaveLength(PAVRA_FAMILY_PENDING_RECOVERY_BACKPRESSURE_LIMIT);
        yield* h5.chat.tick;
        expect(
          (yield* Effect.promise(() => store.readIndex(h5.network!.id))).pendingAckRoomDeliveries,
        ).toBeUndefined();
        invokeMode = "ok";
        const afterDrain = yield* h5.chat.ownerCommand({
          command: "sendMessage",
          roomId,
          clientMessageId: "c4000000-0000-4000-8000-000000000002",
          text: "@coder succeeds after drain",
          mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
        });
        expect(afterDrain.command).toBe("sendMessage");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "redacts already-stripped historical zero-width AI outputs across migration/projections/prompts (P1-2), preserves cancel intent when trigger history is pruned (P1-3), fails closed on workers-index read error & settlement failure (P2-4), and repairs stale index.json before retiring pending acks (P2-6)",
    () =>
      Effect.gen(function* () {
        const WORKER_1 = "e1".repeat(32);
        const WORKER_2 = "e2".repeat(32);
        const capturedPavraPrompts: Array<readonly { readonly text: string }[]> = [];
        const capturedWorkerPrompts: string[] = [];
        const cancelCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        const clearCalls: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];
        const ackSnapshots: Array<{
          readonly workerId: string;
          readonly requestId: string;
          readonly rawIndexAtAck: {
            readonly rooms: ReadonlyArray<{
              readonly id: string;
              readonly lastSeq: number;
              readonly lastActivityAt: string;
              readonly lastMessagePreview: string | null;
            }>;
          };
        }> = [];
        let cancelConfirmed = true;
        let chmodWorkersIndexOnCancel: number | null = null;
        let activeWorkerDeferred: {
          readonly entered: Deferred.Deferred<void>;
          readonly release: Deferred.Deferred<string>;
        } | null = null;
        let stateDirRef = "";

        const makeBridge = (): PavraFamilyWorkerBridgeService => ({
          listAttachableWorkers: () =>
            Effect.succeed([
              {
                workerId: WORKER_1,
                workerName: "coder",
                machineName: "Mac",
                kind: "project",
                status: "completed",
              },
              {
                workerId: WORKER_2,
                workerName: "reviewer",
                machineName: "Mac",
                kind: "project",
                status: "completed",
              },
            ]),
          getAttachableWorker: (workerId) =>
            Effect.succeed(
              workerId === WORKER_1
                ? {
                    workerId: WORKER_1,
                    workerName: "coder",
                    machineName: "Mac",
                    kind: "project" as const,
                    status: "completed" as const,
                  }
                : workerId === WORKER_2
                  ? {
                      workerId: WORKER_2,
                      workerName: "reviewer",
                      machineName: "Mac",
                      kind: "project" as const,
                      status: "completed" as const,
                    }
                  : null,
            ),
          invokeRoomWorker: (input) => {
            capturedWorkerPrompts.push(input.prompt);
            if (activeWorkerDeferred !== null) {
              const hook = activeWorkerDeferred;
              return Deferred.succeed(hook.entered, undefined).pipe(
                Effect.andThen(Deferred.await(hook.release)),
              );
            }
            return Effect.succeed("Worker reply ok");
          },
          cancelRoomWorker: (input) =>
            Effect.gen(function* () {
              cancelCalls.push(input);
              if (chmodWorkersIndexOnCancel !== null) {
                const mode = chmodWorkersIndexOnCancel;
                chmodWorkersIndexOnCancel = null;
                yield* Effect.promise(() =>
                  NodeFSP.chmod(familyChatStore(stateDirRef).workersIndexPath, mode),
                );
              }
              return { confirmedTerminal: cancelConfirmed };
            }),
          acknowledgeRoomWorkerDelivery: (input) =>
            Effect.tryPromise({
              try: async () => {
                const storeForRead = familyChatStore(stateDirRef);
                const rawIndexAtAck = JSON.parse(
                  await NodeFSP.readFile(storeForRead.indexPath, "utf8"),
                ) as {
                  readonly rooms: ReadonlyArray<{
                    readonly id: string;
                    readonly lastSeq: number;
                    readonly lastActivityAt: string;
                    readonly lastMessagePreview: string | null;
                  }>;
                };
                ackSnapshots.push({ ...input, rawIndexAtAck });
              },
              catch: () => new PavraFamilyFailure({ code: "unavailable" }),
            }),
          clearSilentReturnKeys: (entries) =>
            Effect.sync(() => {
              clearCalls.push(entries);
            }),
        });

        const h1 = yield* makeHarness({
          workerBridge: makeBridge(),
          responder: (ctx) =>
            Effect.sync(() => {
              capturedPavraPrompts.push(ctx.recentMessages.map((m) => ({ text: m.text })));
              return "Pavra ack";
            }),
        });
        stateDirRef = h1.stateDir;
        const alice = yield* h1.joinMember("Alice", "thumb-alice-final7");
        const store = familyChatStore(h1.stateDir);
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* h1.chat.subscribeOwnerEvents({ supportsWorkers: true }).pipe(
          Stream.runForEach((ev) => Queue.offer(ownerEvents, ev).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. [P1-2] Migration + projection fixture containing already-stripped historical
        //    `wordA/home/example` and `wordApassword=Sample1234` PLUS benign
        //    `https://example.com/home/docs` (NO `.workers.json`, NO canonical provenance!).
        const legacyText =
          "Legacy reply wordA/home/example and wordApassword=Sample1234 see https://example.com/home/docs";
        const LEGACY_ROOM_MIGRATE = "f1000000-0000-4000-8000-000000000001";
        const LEGACY_ROOM_SHARED = "f1000000-0000-4000-8000-000000000002";
        const LEGACY_PAVRA_MSG_1 = "f1000000-0000-4000-8000-000000000011";
        const LEGACY_PAVRA_MSG_2 = "f1000000-0000-4000-8000-000000000012";

        // Write pure legacy 2.12.0 `index.json` + `<roomId>.json` directly (no sidecars at all!).
        const legacyIndexSeed = {
          version: 1 as const,
          coordinatorId: h1.network!.id,
          rooms: [
            {
              id: LEGACY_ROOM_MIGRATE,
              kind: "group" as const,
              title: "Owner Legacy Room",
              participantIds: ["owner" as const],
              createdBy: "owner" as const,
              createdAt: "2026-12-17T10:00:00.000Z",
              lastActivityAt: "2026-12-17T10:01:00.000Z",
              lastSeq: 1,
              lastMessagePreview: legacyText,
              assistantEnabled: true,
              readOnly: false,
              origin: null,
            },
            {
              id: LEGACY_ROOM_SHARED,
              kind: "group" as const,
              title: "Already Shared Legacy Room",
              participantIds: ["owner" as const, alice.memberId],
              createdBy: "owner" as const,
              createdAt: "2026-12-17T10:00:00.000Z",
              lastActivityAt: "2026-12-17T10:01:00.000Z",
              lastSeq: 1,
              lastMessagePreview: legacyText,
              assistantEnabled: true,
              readOnly: false,
              origin: null,
            },
          ],
          readCursors: [],
          directPavraRoomByMember: {},
          dmRoomByPair: {},
          invocations: [],
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(store.roomsDir, { recursive: true, mode: 0o700 });
          await NodeFSP.chmod(store.rootDir, 0o700);
          await NodeFSP.chmod(store.roomsDir, 0o700);
          await NodeFSP.writeFile(store.indexPath, JSON.stringify(legacyIndexSeed), {
            mode: 0o600,
          });
          await NodeFSP.writeFile(
            NodePath.join(store.roomsDir, `${LEGACY_ROOM_MIGRATE}.json`),
            JSON.stringify({
              version: 1,
              coordinatorId: h1.network!.id,
              roomId: LEGACY_ROOM_MIGRATE,
              nextSeq: 2,
              messages: [
                {
                  id: LEGACY_PAVRA_MSG_1,
                  roomId: LEGACY_ROOM_MIGRATE,
                  seq: 1,
                  clientMessageId: null,
                  author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
                  text: legacyText,
                  mentions: [],
                  replyToMessageId: null,
                  invocationId: null,
                  createdAt: "2026-12-17T10:01:00.000Z",
                },
              ],
              idempotencyIndex: [],
            }),
            { mode: 0o600 },
          );
          await NodeFSP.writeFile(
            NodePath.join(store.roomsDir, `${LEGACY_ROOM_SHARED}.json`),
            JSON.stringify({
              version: 1,
              coordinatorId: h1.network!.id,
              roomId: LEGACY_ROOM_SHARED,
              nextSeq: 2,
              messages: [
                {
                  id: LEGACY_PAVRA_MSG_2,
                  roomId: LEGACY_ROOM_SHARED,
                  seq: 1,
                  clientMessageId: null,
                  author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
                  text: legacyText,
                  mentions: [],
                  replyToMessageId: null,
                  invocationId: null,
                  createdAt: "2026-12-17T10:01:00.000Z",
                },
              ],
              idempotencyIndex: [],
            }),
            { mode: 0o600 },
          );
        });

        // (1a) Pre-migration already-shared legacy room: member sync previews, modern & legacy
        //      getMessages projections, and `@Pavra` shared-room prompt ALL redact historical items
        //      and preserve `https://example.com/home/docs`!
        const sharedSyncModern = yield* h1.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          { command: "sync" },
          { supportsWorkers: true },
        );
        if (sharedSyncModern.command !== "sync") throw new Error("expected sync");
        const sharedSummary = sharedSyncModern.rooms.find((r) => r.id === LEGACY_ROOM_SHARED)!;
        expect(sharedSummary.lastMessagePreview).not.toContain("/home/example");
        expect(sharedSummary.lastMessagePreview).not.toContain("Sample1234");
        expect(sharedSummary.lastMessagePreview).toContain("https://example.com/home/docs");

        for (const supportsWorkers of [true, false] as const) {
          const sharedMsgs = yield* h1.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId: LEGACY_ROOM_SHARED },
            { supportsWorkers },
          );
          if (sharedMsgs.command !== "getMessages") throw new Error("expected getMessages");
          const msgText = sharedMsgs.messages[0]!.text;
          expect(msgText).not.toContain("/home/example");
          expect(msgText).not.toContain("Sample1234");
          expect(msgText).toContain("https://example.com/home/docs");
        }

        // (1b) Owner-only legacy room migrated via `updateGroupParticipants` adding Alice:
        yield* h1.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId: LEGACY_ROOM_MIGRATE,
          participantIds: ["owner", alice.memberId],
          supportsWorkers: true,
        });

        // Raw `<roomId>.json` and `index.json` MUST be rewritten member-safely (2.12.0-compatible)
        // while `<roomId>.workers.json` stores `ownerMessageTexts` + `canonicalMemberSafeMessageDigests`!
        const rawMigratedRoomText = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(store.roomsDir, `${LEGACY_ROOM_MIGRATE}.json`), "utf8"),
        );
        expect(rawMigratedRoomText).not.toContain("/home/example");
        expect(rawMigratedRoomText).not.toContain("Sample1234");
        expect(rawMigratedRoomText).toContain("https://example.com/home/docs");
        expect(rawMigratedRoomText).not.toContain("canonicalMemberSafeMessageDigests");
        expect(rawMigratedRoomText).not.toContain("canonicalMemberSafeMessageIds");
        const rawMigratedRoom = JSON.parse(rawMigratedRoomText) as {
          messages: Array<{ id: string; text: string }>;
        };
        const migratedSafeText = rawMigratedRoom.messages.find(
          (msg) => msg.id === LEGACY_PAVRA_MSG_1,
        )!.text;
        const rawMigratedWorkers = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(store.roomWorkersFilePath(LEGACY_ROOM_MIGRATE), "utf8"),
          ),
        ) as {
          ownerMessageTexts?: Record<string, string>;
          canonicalMemberSafeMessageDigests?: Record<string, string>;
          canonicalMemberSafeMessageIds?: string[];
        };
        expect(rawMigratedWorkers.ownerMessageTexts?.[LEGACY_PAVRA_MSG_1]).toBe(legacyText);
        expect(rawMigratedWorkers.canonicalMemberSafeMessageDigests?.[LEGACY_PAVRA_MSG_1]).toBe(
          canonicalContentDigest(migratedSafeText),
        );
        expect(rawMigratedWorkers.canonicalMemberSafeMessageIds).toBeUndefined();

        // Member modern & legacy projections + sync previews redact historical items while
        // preserving `https://example.com/home/docs`; owner views retain originals!
        for (const supportsWorkers of [true, false] as const) {
          const memberSync = yield* h1.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (memberSync.command !== "sync") throw new Error("expected sync");
          const migratedPreview = memberSync.rooms.find(
            (r) => r.id === LEGACY_ROOM_MIGRATE,
          )!.lastMessagePreview;
          expect(migratedPreview).not.toContain("/home/example");
          expect(migratedPreview).not.toContain("Sample1234");
          expect(migratedPreview).toContain("https://example.com/home/docs");

          const memberMsgs = yield* h1.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId: LEGACY_ROOM_MIGRATE },
            { supportsWorkers },
          );
          if (memberMsgs.command !== "getMessages") throw new Error("expected getMessages");
          expect(memberMsgs.messages[0]!.text).not.toContain("/home/example");
          expect(memberMsgs.messages[0]!.text).not.toContain("Sample1234");
          expect(memberMsgs.messages[0]!.text).toContain("https://example.com/home/docs");
        }

        const ownerSync = yield* h1.chat.ownerCommand({
          command: "sync",
          supportsWorkers: true,
        });
        if (ownerSync.command !== "sync") throw new Error("expected sync");
        expect(ownerSync.rooms.find((r) => r.id === LEGACY_ROOM_MIGRATE)!.lastMessagePreview).toBe(
          legacyText,
        );
        const ownerMsgs = yield* h1.chat.ownerCommand({
          command: "getMessages",
          roomId: LEGACY_ROOM_MIGRATE,
          supportsWorkers: true,
        });
        if (ownerMsgs.command !== "getMessages") throw new Error("expected getMessages");
        expect(ownerMsgs.messages[0]!.text).toBe(legacyText);

        // Shared-room prompt builders: trigger `@Pavra` in BOTH legacy rooms (unmigrated shared +
        // migrated room) AND `@worker` in the unmigrated shared room (after adjusting joinedAfterSeq=0
        // to simulate a worker that joined before the historical message) -> prompts MUST redact!
        const pavraTrigger = yield* h1.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId: LEGACY_ROOM_SHARED,
          clientMessageId: "f1000000-0000-4000-8000-000000000021",
          text: "@Pavra summarize history",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        if (pavraTrigger.command !== "sendMessage" || !pavraTrigger.invocation) {
          throw new Error("expected pavra invocation");
        }
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === pavraTrigger.invocation.id &&
            ev.invocation.status === "completed"
          ) {
            break;
          }
        }
        const pavraPromptTexts = capturedPavraPrompts
          .at(-1)!
          .map((m) => m.text)
          .join("\n");
        expect(pavraPromptTexts).not.toContain("/home/example");
        expect(pavraPromptTexts).not.toContain("Sample1234");
        expect(pavraPromptTexts).toContain("https://example.com/home/docs");

        // Attach worker to `LEGACY_ROOM_SHARED` and set `joinedAfterSeq = 0` so historical msg 1
        // enters `postJoinMessages` -> worker prompt MUST also redact historical items!
        yield* h1.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: LEGACY_ROOM_SHARED,
          workerId: WORKER_1,
          allowMemberMentions: true,
        });
        const idxWithWorker = yield* Effect.promise(() => store.readIndex(h1.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h1.network!.id, {
            ...idxWithWorker,
            rooms: idxWithWorker.rooms.map((room) =>
              room.id === LEGACY_ROOM_SHARED
                ? {
                    ...room,
                    workers: (room.workers ?? []).map((w) => ({ ...w, joinedAfterSeq: 0 })),
                  }
                : room,
            ),
          }),
        );
        const workerTrigger = yield* h1.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: LEGACY_ROOM_SHARED,
            clientMessageId: "f1000000-0000-4000-8000-000000000022",
            text: "@coder summarize history",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (workerTrigger.command !== "sendMessage" || !workerTrigger.invocation) {
          throw new Error("expected worker invocation");
        }
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === workerTrigger.invocation.id &&
            ev.invocation.status === "completed"
          ) {
            break;
          }
        }
        const latestWorkerPrompt = capturedWorkerPrompts.at(-1)!;
        expect(latestWorkerPrompt).not.toContain("/home/example");
        expect(latestWorkerPrompt).not.toContain("Sample1234");
        expect(latestWorkerPrompt).toContain("https://example.com/home/docs");

        // 2. [P1-3] Room history prunes trigger message while member-triggered worker
        //    invocation is active: BOTH live revocation AND crash-restart orphan recovery
        //    record `pendingRoomCancellations` and execute `cancelRoomWorker`!
        const p13Group = yield* h1.chat.ownerCommand({
          command: "createGroup",
          title: "Pruned Trigger Room",
          participantIds: ["owner", alice.memberId],
        });
        if (p13Group.command !== "createGroup") throw new Error("expected createGroup");
        const p13RoomId = p13Group.room.id;
        yield* h1.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: p13RoomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });

        // (2a) Live revocation after trigger message is pruned from room history:
        const livePruneEntered = yield* Deferred.make<void>();
        const livePruneRelease = yield* Deferred.make<string>();
        activeWorkerDeferred = { entered: livePruneEntered, release: livePruneRelease };
        const memberMention = yield* h1.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: p13RoomId,
            clientMessageId: "f2000000-0000-4000-8000-000000000001",
            text: "@reviewer check this",
            mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
          },
          { supportsWorkers: true },
        );
        if (memberMention.command !== "sendMessage" || !memberMention.invocation) {
          throw new Error("expected worker invocation");
        }
        yield* Deferred.await(livePruneEntered);
        const livePruneInvId = memberMention.invocation.id;
        const livePruneReqId = `family-room-${livePruneInvId}`;

        // Simulate room history pruning removing the trigger message (and idempotency index)
        // from `<roomId>.json` while the worker invocation is still running!
        const p13DataBeforePrune = yield* Effect.promise(() =>
          store.readRoomData(h1.network!.id, p13RoomId),
        );
        yield* Effect.promise(() =>
          store.writeRoomData(
            h1.network!.id,
            {
              ...p13DataBeforePrune,
              messages: [],
              idempotencyIndex: [],
            },
            new Set(),
          ),
        );
        // Verify persisted provenance exists in `workers-index.json`!
        const idxWithProvenance = yield* Effect.promise(() => store.readIndex(h1.network!.id));
        expect(idxWithProvenance.workerInvocationMetaById?.[livePruneInvId]).toEqual({
          triggerAuthorKind: "member",
          triggerMemberId: alice.memberId,
        });

        // Revoke member mentions with `cancelConfirmed = false` first so `pendingRoomCancellations`
        // stays durably observable on disk AND `cancelRoomWorker` is executed!
        cancelConfirmed = false;
        const cancelsBeforeLivePrune = cancelCalls.length;
        yield* h1.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: p13RoomId,
          workerId: WORKER_2,
          allowMemberMentions: false,
        });
        expect(cancelCalls.slice(cancelsBeforeLivePrune)).toContainEqual({
          workerId: WORKER_2,
          requestId: livePruneReqId,
        });
        const idxAfterLiveRevoke = yield* Effect.promise(() => store.readIndex(h1.network!.id));
        expect(
          idxAfterLiveRevoke.pendingRoomCancellations?.some(
            (c) => c.workerId === WORKER_2 && c.requestId === livePruneReqId,
          ),
        ).toBe(true);

        // Confirm cancel terminal on next tick so cleanup drains cleanly.
        cancelConfirmed = true;
        activeWorkerDeferred = null;
        yield* Deferred.succeed(livePruneRelease, "Late reply ignored");
        yield* h1.chat.tick;

        // (2b) Crash-restart orphan recovery when trigger message is pruned:
        const ORPHAN_PRUNED_INV = "f2000000-0000-4000-8000-000000000099";
        const ORPHAN_PRUNED_TRIGGER = "f2000000-0000-4000-8000-000000000098";
        const orphanPrunedReqId = `family-room-${ORPHAN_PRUNED_INV}`;
        const idxBeforeOrphanPrune = yield* Effect.promise(() => store.readIndex(h1.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h1.network!.id, {
            ...idxBeforeOrphanPrune,
            invocations: [
              ...idxBeforeOrphanPrune.invocations,
              {
                id: ORPHAN_PRUNED_INV,
                roomId: p13RoomId,
                triggerMessageId: ORPHAN_PRUNED_TRIGGER,
                targetKind: "worker",
                workerId: WORKER_2,
                workerName: "reviewer",
                status: "running",
                replyMessageId: null,
                errorCode: null,
                createdAt: "2026-12-17T12:30:00.000Z",
                updatedAt: "2026-12-17T12:30:01.000Z",
              },
            ],
            workerInvocationMetaById: {
              ...idxBeforeOrphanPrune.workerInvocationMetaById,
              [ORPHAN_PRUNED_INV]: {
                triggerAuthorKind: "member",
                triggerMemberId: alice.memberId,
              },
            },
          }),
        );
        cancelConfirmed = false;
        const h2 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        const cancelsBeforeOrphan = cancelCalls.length;
        const clearsBeforeOrphan = clearCalls.length;
        expect(yield* h2.chat.reconcileOrphans).toBe(1);
        expect(cancelCalls.slice(cancelsBeforeOrphan)).toContainEqual({
          workerId: WORKER_2,
          requestId: orphanPrunedReqId,
        });
        expect(clearCalls.length).toBe(clearsBeforeOrphan);
        expect(
          (yield* Effect.promise(() =>
            store.readIndex(h2.network!.id),
          )).pendingRoomCancellations?.some(
            (c) => c.workerId === WORKER_2 && c.requestId === orphanPrunedReqId,
          ),
        ).toBe(true);

        // 3. [P2-4] Verify failed `workers-index.json` read defers `clearSilentReturnKeys`
        //    and settlement failure stays gated while a pending cancellation is active.
        cancelConfirmed = true;
        yield* h2.chat.tick;

        yield* h2.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: p13RoomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });
        const readFailEntered = yield* Deferred.make<void>();
        const readFailRelease = yield* Deferred.make<string>();
        activeWorkerDeferred = { entered: readFailEntered, release: readFailRelease };
        const readFailMention = yield* h2.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: p13RoomId,
            clientMessageId: "f3000000-0000-4000-8000-000000000000",
            text: "@reviewer test workers-index read failure gate",
            mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
          },
          { supportsWorkers: true },
        );
        if (readFailMention.command !== "sendMessage" || !readFailMention.invocation) {
          throw new Error("expected worker invocation");
        }
        yield* Deferred.await(readFailEntered);
        const readFailReqId = `family-room-${readFailMention.invocation.id}`;

        // Inside `cancelRoomWorker`, flip `workers-index.json` to `0o644` and return
        // `confirmedTerminal: false`. Immediately afterward, `setRoomWorkerPermissions` invokes
        // `flushPendingSilentReturnCleanupKeys(id, [readFailKey])` with NON-EMPTY `keys`:
        // `readIndex` fails -> MUST defer `clearSilentReturnKeys` completely!
        cancelConfirmed = false;
        chmodWorkersIndexOnCancel = 0o644;
        const clearsBeforeReadErr = clearCalls.length;
        yield* h2.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: p13RoomId,
          workerId: WORKER_2,
          allowMemberMentions: false,
        });
        expect(clearCalls.length).toBe(clearsBeforeReadErr);
        activeWorkerDeferred = null;
        yield* Deferred.succeed(readFailRelease, "Aborted after read error test");

        // Restore `0o600` + confirm cancellation terminal -> next tick runs `clearSilentReturnKeys`!
        yield* Effect.promise(() => NodeFSP.chmod(store.workersIndexPath, 0o600));
        cancelConfirmed = true;
        yield* h2.chat.tick;
        expect(clearCalls.slice(clearsBeforeReadErr)).toEqual([
          [{ workerId: WORKER_2, requestId: readFailReqId }],
        ]);

        // (3b) Settlement failure (`!settled` path when invocation was already transitioned out of
        //      `running` by concurrent revocation with an unconfirmed `pendingRoomCancellation`):
        //      MUST route through `pendingSilentReturnCleanupKeys` + cancellation gate and stay
        //      gated until `cancelRoomWorker` returns `confirmedTerminal: true`!
        yield* h2.chat.ownerCommand({
          command: "setRoomWorkerPermissions",
          roomId: p13RoomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });
        const settleFailEntered = yield* Deferred.make<void>();
        const settleFailRelease = yield* Deferred.make<string>();
        activeWorkerDeferred = { entered: settleFailEntered, release: settleFailRelease };
        const settleFailMention = yield* h2.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: p13RoomId,
            clientMessageId: "f3000000-0000-4000-8000-000000000001",
            text: "@reviewer test settlement gate",
            mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
          },
          { supportsWorkers: true },
        );
        if (settleFailMention.command !== "sendMessage" || !settleFailMention.invocation) {
          throw new Error("expected worker invocation");
        }
        yield* Deferred.await(settleFailEntered);
        const settleFailInvId = settleFailMention.invocation.id;
        const settleFailReqId = `family-room-${settleFailInvId}`;

        // Without interrupting the worker fiber, mark invocation `failed` + record an active
        // unconfirmed `pendingRoomCancellation` in `workers-index.json` so when `invokeRoomWorker`
        // finishes, `dispatchWorkerReply` enters the `if (!settled)` path!
        const idxBeforeSettleFail = yield* Effect.promise(() => store.readIndex(h2.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h2.network!.id, {
            ...idxBeforeSettleFail,
            invocations: idxBeforeSettleFail.invocations.map((inv) =>
              inv.id === settleFailInvId
                ? { ...inv, status: "failed" as const, errorCode: "denied" as const }
                : inv,
            ),
            pendingRoomCancellations: [
              {
                workerId: WORKER_2,
                requestId: settleFailReqId,
                sendKey: taskKey("direct-send", WORKER_2, settleFailReqId),
                roomId: p13RoomId,
                invocationId: settleFailInvId,
                triggerAuthorKind: "member",
                triggerAuthorId: alice.memberId,
                reason: "permission_revoked",
                createdAt: "2026-12-17T12:35:00.000Z",
              },
            ],
          }),
        );
        cancelConfirmed = false;
        const clearsBeforeSettleFail = clearCalls.length;
        activeWorkerDeferred = null;
        yield* Deferred.succeed(settleFailRelease, "Finished while concurrently cancelled");
        // Wait for worker fiber to persist the durable cleanup key on its `!settled` path.
        yield* Effect.promise(() =>
          expect
            .poll(async () => {
              try {
                const curIdx = await store.readIndex(h2.network!.id);
                return (
                  curIdx.pendingSilentReturnCleanupKeys?.some(
                    (k) => k.workerId === WORKER_2 && k.requestId === settleFailReqId,
                  ) ?? false
                );
              } catch {
                return false;
              }
            })
            .toBe(true),
        );
        // Serialize once through `h2` so `flushPendingSilentReturnCleanupKeys` has settled too.
        yield* h2.chat.ownerCommand({ command: "sync" });
        // `clearSilentReturnKeys` MUST stay gated (NOT called directly!) while pending cancel is active!
        expect(clearCalls.length).toBe(clearsBeforeSettleFail);
        expect(
          (yield* Effect.promise(() => store.readIndex(h2.network!.id)))
            .pendingSilentReturnCleanupKeys,
        ).toContainEqual({ workerId: WORKER_2, requestId: settleFailReqId });

        // Still gated on tick while `cancelConfirmed = false`:
        yield* h2.chat.tick;
        expect(clearCalls.length).toBe(clearsBeforeSettleFail);

        // Once `cancelRoomWorker` confirms terminal, `clearSilentReturnKeys` runs cleanly!
        cancelConfirmed = true;
        yield* h2.chat.tick;
        expect(clearCalls.slice(clearsBeforeSettleFail)).toEqual([
          [{ workerId: WORKER_2, requestId: settleFailReqId }],
        ]);

        // 4. [P2-6] Crash after writing `workers-index.json` before `index.json`: restart repairs
        //    `index.json` (`lastSeq`, `lastMessagePreview`, `lastActivityAt`) BEFORE ack retirement.
        const p26RoomRes = yield* h2.chat.ownerCommand({
          command: "createGroup",
          title: "Crash Index Sync Room",
          participantIds: ["owner"],
        });
        if (p26RoomRes.command !== "createGroup") throw new Error("expected createGroup");
        const p26RoomId = p26RoomRes.room.id;
        yield* h2.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: LEGACY_ROOM_SHARED,
          workerId: WORKER_1,
        });
        yield* h2.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: p26RoomId,
          workerId: WORKER_1,
          allowMemberMentions: false,
        });

        const P26_INV_ID = "f4000000-0000-4000-8000-000000000001";
        const P26_TRIGGER_ID = "f4000000-0000-4000-8000-000000000002";
        const P26_REPLY_ID = "f4000000-0000-4000-8000-000000000003";
        const p26ReqId = `family-room-${P26_INV_ID}`;
        const p26ReplyIso = "2026-12-17T12:45:00.000Z";
        const p26TriggerIso = "2026-12-17T12:40:00.000Z";

        // Persist room messages (trigger seq=1 + completed worker reply seq=2).
        yield* Effect.promise(() =>
          store.writeRoomData(h2.network!.id, {
            version: 1,
            coordinatorId: h2.network!.id,
            roomId: p26RoomId,
            nextSeq: 3,
            messages: [
              {
                id: P26_TRIGGER_ID,
                roomId: p26RoomId,
                seq: 1,
                clientMessageId: null,
                author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
                text: "@coder build report",
                mentions: [
                  {
                    target: { kind: "worker", workerId: WORKER_1 },
                    displayLabel: "coder",
                    offset: 0,
                    length: 6,
                  },
                ],
                replyToMessageId: null,
                invocationId: P26_INV_ID,
                createdAt: p26TriggerIso,
              },
              {
                id: P26_REPLY_ID,
                roomId: p26RoomId,
                seq: 2,
                clientMessageId: null,
                author: {
                  kind: "worker",
                  id: WORKER_1,
                  name: "coder",
                  avatar: null,
                  machineName: "Mac",
                },
                text: "Build report finalized cleanly",
                mentions: [],
                replyToMessageId: P26_TRIGGER_ID,
                invocationId: P26_INV_ID,
                createdAt: p26ReplyIso,
              },
            ],
            idempotencyIndex: [],
            canonicalMemberSafeMessageDigests: {
              [P26_REPLY_ID]: canonicalContentDigest("Build report finalized cleanly"),
            },
          }),
        );

        // Commit `workers-index.json` (completed invocation + pending ack), then rewind ONLY
        // `index.json` for `p26RoomId` back to stale `lastSeq: 1`, old preview, old timestamp!
        const idxBeforeP26 = yield* Effect.promise(() => store.readIndex(h2.network!.id));
        yield* Effect.promise(() =>
          store.writeIndex(h2.network!.id, {
            ...idxBeforeP26,
            rooms: idxBeforeP26.rooms.map((room) =>
              room.id === p26RoomId
                ? {
                    ...room,
                    lastSeq: 2,
                    lastActivityAt: p26ReplyIso,
                    lastMessagePreview: "Build report finalized cleanly",
                    hasCanonicalPreview: true,
                  }
                : room,
            ),
            invocations: [
              ...idxBeforeP26.invocations,
              {
                id: P26_INV_ID,
                roomId: p26RoomId,
                triggerMessageId: P26_TRIGGER_ID,
                targetKind: "worker",
                workerId: WORKER_1,
                workerName: "coder",
                status: "completed",
                replyMessageId: P26_REPLY_ID,
                errorCode: null,
                createdAt: p26TriggerIso,
                updatedAt: p26ReplyIso,
              },
            ],
            pendingAckRoomDeliveries: [{ workerId: WORKER_1, requestId: p26ReqId }],
          }),
        );
        const rawBaseBeforeP26Crash = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(store.indexPath, "utf8")),
        ) as { rooms: Array<Record<string, unknown>> };
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            store.indexPath,
            JSON.stringify({
              ...rawBaseBeforeP26Crash,
              rooms: rawBaseBeforeP26Crash.rooms.map((room) =>
                room.id === p26RoomId
                  ? {
                      ...room,
                      lastSeq: 1,
                      lastActivityAt: p26TriggerIso,
                      lastMessagePreview: "@coder build report",
                    }
                  : room,
              ),
            }),
            { mode: 0o600 },
          ),
        );

        // Restart and run `reconcileOrphans`:
        const ackCountBeforeP26 = ackSnapshots.length;
        const h3 = yield* makeHarness({ stateDir: h1.stateDir, workerBridge: makeBridge() });
        yield* h3.chat.reconcileOrphans;

        const p26AckSnapshot = ackSnapshots
          .slice(ackCountBeforeP26)
          .find((entry) => entry.workerId === WORKER_1 && entry.requestId === p26ReqId);
        expect(p26AckSnapshot).toBeDefined();
        // Raw `index.json` on disk MUST ALREADY have been durably repaired BEFORE
        // `acknowledgeRoomWorkerDelivery` ran and BEFORE `pendingAckRoomDeliveries` retired!
        const baseRoomAtAckTime = p26AckSnapshot!.rawIndexAtAck.rooms.find(
          (room) => room.id === p26RoomId,
        )!;
        expect(baseRoomAtAckTime.lastSeq).toBe(2);
        expect(baseRoomAtAckTime.lastMessagePreview).toBe("Build report finalized cleanly");
        expect(baseRoomAtAckTime.lastActivityAt).toBe(p26ReplyIso);

        // Pending ack is now retired cleanly after `index.json` repair + bridge ack!
        expect(
          (yield* Effect.promise(() => store.readIndex(h3.network!.id))).pendingAckRoomDeliveries,
        ).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces digest-bound canonical provenance across split-write crashes (P1-1), retryable fallback barriers on double persistence failure (P2-2), terminal fallback transitions & reply recovery (P2-3), verified merged visibility before acknowledging deliveries (P2-4), and sidecar repair before subsequent human writes (P2-1)",
    () => {
      const seenFallbackPersistFailures = new Set<string>();
      const fallbackPersistFailedWaiters = new Map<string, () => void>();
      const awaitFallbackPersistFailure = (invocationId: string) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (seenFallbackPersistFailures.has(invocationId)) {
                resolve();
                return;
              }
              fallbackPersistFailedWaiters.set(invocationId, resolve);
            }),
        );
      const fallbackFailureObserverLogger = Logger.make(({ message }) => {
        const parts = Array.isArray(message) ? message : [message];
        if (parts[0] !== "PavraFamilyChat.settlementFallbackPersistFailed") return;
        const meta = parts[1];
        if (
          typeof meta === "object" &&
          meta !== null &&
          "invocationId" in meta &&
          typeof meta.invocationId === "string"
        ) {
          seenFallbackPersistFailures.add(meta.invocationId);
          const waiter = fallbackPersistFailedWaiters.get(meta.invocationId);
          if (waiter) {
            fallbackPersistFailedWaiters.delete(meta.invocationId);
            waiter();
          }
        }
      });

      return Effect.gen(function* () {
        const WORKER_1 = "5".repeat(64);
        const WORKER_2 = "6".repeat(64);
        const attachable: PavraFamilyAttachableWorker[] = [
          {
            workerId: WORKER_1,
            workerName: "coder",
            machineName: "Mac",
            status: "completed",
            kind: "project",
          },
          {
            workerId: WORKER_2,
            workerName: "reviewer",
            machineName: "Mac",
            status: "completed",
            kind: "project",
          },
        ];

        const capturedPavraPrompts: Array<
          readonly { readonly authorKind: string; readonly text: string }[]
        > = [];
        const capturedWorkerPrompts: string[] = [];
        const clearCalls: Array<
          ReadonlyArray<{ readonly workerId: string; readonly requestId: string }>
        > = [];
        const cancelCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        const ackCalls: Array<{ readonly workerId: string; readonly requestId: string }> = [];
        let cancelConfirmed = false;
        let deliveriesStoreRef: ReturnType<typeof roomWorkerDeliveriesStore> | null = null;
        let workerInvokeHandler:
          | ((input: {
              readonly workerId: string;
              readonly requestId: string;
              readonly prompt: string;
              readonly onTimedOut?: (cancelResult: { readonly confirmedTerminal: boolean }) => void;
              readonly onSettled?: () => void;
            }) => Effect.Effect<string, PavraFamilyFailure>)
          | null = null;

        const makeBridge = (): PavraFamilyWorkerBridgeService => ({
          listAttachableWorkers: () => Effect.succeed(attachable),
          getAttachableWorker: (workerId) =>
            Effect.succeed(attachable.find((w) => w.workerId === workerId) ?? null),
          invokeRoomWorker: (input) => {
            capturedWorkerPrompts.push(input.prompt);
            if (workerInvokeHandler) {
              return workerInvokeHandler(input);
            }
            return Effect.succeed("Worker ack");
          },
          cancelRoomWorker: (input) =>
            Effect.sync(() => {
              cancelCalls.push({ workerId: input.workerId, requestId: input.requestId });
              return { confirmedTerminal: cancelConfirmed };
            }),
          clearSilentReturnKeys: (keys) =>
            Effect.sync(() => {
              clearCalls.push(keys);
            }),
          acknowledgeRoomWorkerDelivery: (input) =>
            Effect.promise(async () => {
              ackCalls.push({ workerId: input.workerId, requestId: input.requestId });
              if (deliveriesStoreRef) {
                const current = await deliveriesStoreRef.read();
                const sendKey = taskKey("direct-send", input.workerId, input.requestId);
                await deliveriesStoreRef.write(withoutRoomWorkerDeliveryReceipt(current, sendKey));
              }
            }).pipe(Effect.orDie),
        });

        const h1 = yield* makeHarness({
          workerBridge: makeBridge(),
          responder: (context) =>
            Effect.sync(() => {
              capturedPavraPrompts.push(
                context.recentMessages.map((msg) => ({
                  authorKind: msg.authorKind,
                  text: msg.text,
                })),
              );
              return "Pavra summary reply";
            }),
        });
        const store = familyChatStore(h1.stateDir);
        const coordinatorId = h1.network!.id;
        deliveriesStoreRef = roomWorkerDeliveriesStore(h1.stateDir, coordinatorId);
        const alice = yield* h1.joinMember("Alice", "thumb-alice-final5");
        const bob = yield* h1.joinMember("Bob", "thumb-bob-final5");

        // Ensure store directories stay writable even if an assertion fails mid-test.
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await NodeFSP.chmod(store.rootDir, 0o700).catch(() => undefined);
            await NodeFSP.chmod(store.roomsDir, 0o700).catch(() => undefined);
          }),
        );

        // 1. [P1-1] Crash tests at BOTH split-write boundaries.
        const CRASH_ROOM_MSG = "a1000000-0000-4000-8000-000000000001";
        const CRASH_ROOM_PREVIEW = "a1000000-0000-4000-8000-000000000002";
        const CRASH_PAVRA_MSG_1 = "a2000000-0000-4000-8000-000000000001";
        const CRASH_PAVRA_MSG_2 = "a2000000-0000-4000-8000-000000000002";
        const unredactedHistorical =
          "Legacy note wordA/home/example secret wordApassword=Sample1234 link https://example.com/home/docs";
        const redactedHistorical =
          "Legacy note wordA[redacted path] secret wordApassword=[redacted] link https://example.com/home/docs";

        // Seed crash states at both `<roomId>.workers.json` vs `<roomId>.json` and
        // `workers-index.json` vs `index.json` boundaries with unreplaced legacy text/preview.
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(store.roomsDir, { recursive: true, mode: 0o700 });
          await store.writeIndex(coordinatorId, {
            version: 1,
            coordinatorId,
            rooms: [
              {
                id: CRASH_ROOM_MSG,
                kind: "group",
                title: "Crash Msg Boundary",
                participantIds: ["owner", alice.memberId],
                createdBy: "owner",
                createdAt: "2026-12-17T10:00:00.000Z",
                lastActivityAt: "2026-12-17T10:01:00.000Z",
                lastSeq: 1,
                lastMessagePreview: unredactedHistorical,
                assistantEnabled: true,
                readOnly: false,
                origin: null,
                workers: [
                  {
                    workerId: WORKER_1,
                    workerName: "coder",
                    allowMemberMentions: true,
                    joinedAfterSeq: 0,
                    joinedAt: "2026-12-17T10:00:00.000Z",
                  },
                ],
              },
              {
                id: CRASH_ROOM_PREVIEW,
                kind: "group",
                title: "Crash Preview Boundary",
                participantIds: ["owner", alice.memberId],
                createdBy: "owner",
                createdAt: "2026-12-17T10:00:00.000Z",
                lastActivityAt: "2026-12-17T10:01:00.000Z",
                lastSeq: 1,
                lastMessagePreview: redactedHistorical,
                hasCanonicalPreview: true,
                assistantEnabled: true,
                readOnly: false,
                origin: null,
              },
            ],
            readCursors: [],
            directPavraRoomByMember: {},
            dmRoomByPair: {},
            invocations: [],
          });

          // Boundary A: `<CRASH_ROOM_MSG>.workers.json` has canonical digest of `redactedHistorical`
          // while `<CRASH_ROOM_MSG>.json` STILL has unreplaced `unredactedHistorical`!
          await NodeFSP.writeFile(
            NodePath.join(store.roomsDir, `${CRASH_ROOM_MSG}.json`),
            JSON.stringify({
              version: 1,
              coordinatorId,
              roomId: CRASH_ROOM_MSG,
              nextSeq: 2,
              messages: [
                {
                  id: CRASH_PAVRA_MSG_1,
                  roomId: CRASH_ROOM_MSG,
                  seq: 1,
                  clientMessageId: null,
                  author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
                  text: unredactedHistorical,
                  mentions: [],
                  replyToMessageId: null,
                  invocationId: null,
                  createdAt: "2026-12-17T10:01:00.000Z",
                },
              ],
              idempotencyIndex: [],
            }),
            { mode: 0o600 },
          );
          await NodeFSP.writeFile(
            store.roomWorkersFilePath(CRASH_ROOM_MSG),
            JSON.stringify({
              version: 1,
              coordinatorId,
              roomId: CRASH_ROOM_MSG,
              workerMessages: [],
              workerMentionsByMessageId: {},
              canonicalMemberSafeMessageDigests: {
                [CRASH_PAVRA_MSG_1]: canonicalContentDigest(redactedHistorical),
              },
              // Legacy bare ID list also present and MUST be ignored.
              canonicalMemberSafeMessageIds: [CRASH_PAVRA_MSG_1],
            }),
            { mode: 0o600 },
          );

          // Boundary B: `workers-index.json` has canonical preview digest of `redactedHistorical`
          // for `CRASH_ROOM_PREVIEW` while `index.json` STILL has unreplaced `unredactedHistorical`!
          await NodeFSP.writeFile(
            NodePath.join(store.roomsDir, `${CRASH_ROOM_PREVIEW}.json`),
            JSON.stringify({
              version: 1,
              coordinatorId,
              roomId: CRASH_ROOM_PREVIEW,
              nextSeq: 2,
              messages: [
                {
                  id: CRASH_PAVRA_MSG_2,
                  roomId: CRASH_ROOM_PREVIEW,
                  seq: 1,
                  clientMessageId: null,
                  author: { kind: "pavra", id: "pavra", name: "Pavra", avatar: null },
                  text: unredactedHistorical,
                  mentions: [],
                  replyToMessageId: null,
                  invocationId: null,
                  createdAt: "2026-12-17T10:01:00.000Z",
                },
              ],
              idempotencyIndex: [],
            }),
            { mode: 0o600 },
          );
          const rawBaseIndex = JSON.parse(await NodeFSP.readFile(store.indexPath, "utf8")) as {
            rooms: Array<Record<string, unknown>>;
          };
          await NodeFSP.writeFile(
            store.indexPath,
            JSON.stringify({
              ...rawBaseIndex,
              rooms: rawBaseIndex.rooms.map((r) =>
                r.id === CRASH_ROOM_PREVIEW
                  ? { ...r, lastMessagePreview: unredactedHistorical }
                  : r,
              ),
            }),
            { mode: 0o600 },
          );
        });

        // Restart into fresh harness `hRestart`:
        const hRestart = yield* makeHarness({
          stateDir: h1.stateDir,
          workerBridge: makeBridge(),
          responder: (context) =>
            Effect.sync(() => {
              capturedPavraPrompts.push(
                context.recentMessages.map((msg) => ({
                  authorKind: msg.authorKind,
                  text: msg.text,
                })),
              );
              return "Pavra summary reply";
            }),
        });
        const ownerEvents = yield* Queue.unbounded<PavraFamilyChatOwnerEvent>();
        yield* Stream.runForEach(
          hRestart.chat.subscribeOwnerEvents({ supportsWorkers: true }),
          (event) => Queue.offer(ownerEvents, event),
        ).pipe(Effect.forkScoped);

        // Verify Boundary B (`workers-index.json` digest vs stale `index.json` preview):
        // member sync preview MUST still conservatively redact `wordA/home/example` & `Sample1234`!
        for (const supportsWorkers of [true, false] as const) {
          const syncRes = yield* hRestart.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "sync" },
            { supportsWorkers },
          );
          if (syncRes.command !== "sync") throw new Error("expected sync");
          const previewRoom = syncRes.rooms.find((r) => r.id === CRASH_ROOM_PREVIEW)!;
          expect(previewRoom.lastMessagePreview).not.toContain("/home/example");
          expect(previewRoom.lastMessagePreview).not.toContain("Sample1234");
          expect(previewRoom.lastMessagePreview).toContain("https://example.com/home/docs");
        }

        // Verify Boundary A (`<roomId>.workers.json` digest vs stale `<roomId>.json` text):
        // 1) Member modern & legacy getMessages projections MUST still conservatively redact!
        for (const supportsWorkers of [true, false] as const) {
          const msgsRes = yield* hRestart.chat.memberCommand(
            alice.memberId,
            alice.deviceId,
            { command: "getMessages", roomId: CRASH_ROOM_MSG },
            { supportsWorkers },
          );
          if (msgsRes.command !== "getMessages") throw new Error("expected getMessages");
          const text = msgsRes.messages[0]!.text;
          expect(text).not.toContain("/home/example");
          expect(text).not.toContain("Sample1234");
          expect(text).toContain("https://example.com/home/docs");
        }

        // 2) Shared `@Pavra` prompt MUST still conservatively redact!
        const pavraTurn = yield* hRestart.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId: CRASH_ROOM_MSG,
          clientMessageId: "a3000000-0000-4000-8000-000000000001",
          text: "@Pavra check",
          mentions: [{ target: { kind: "pavra", targetId: "pavra" }, offset: 0, length: 6 }],
        });
        if (pavraTurn.command !== "sendMessage" || !pavraTurn.invocation) {
          throw new Error("expected pavra invocation");
        }
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === pavraTurn.invocation.id &&
            ev.invocation.status === "completed"
          ) {
            break;
          }
        }
        const pavraPromptJoined = capturedPavraPrompts
          .at(-1)!
          .map((m) => m.text)
          .join("\n");
        expect(pavraPromptJoined).not.toContain("/home/example");
        expect(pavraPromptJoined).not.toContain("Sample1234");
        expect(pavraPromptJoined).toContain("https://example.com/home/docs");

        // 3) Shared `@worker` prompt MUST still conservatively redact!
        const workerTurn = yield* hRestart.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: CRASH_ROOM_MSG,
            clientMessageId: "a3000000-0000-4000-8000-000000000002",
            text: "@coder check",
            mentions: [{ target: { kind: "worker", workerId: WORKER_1 }, offset: 0, length: 6 }],
          },
          { supportsWorkers: true },
        );
        if (workerTurn.command !== "sendMessage" || !workerTurn.invocation) {
          throw new Error("expected worker invocation");
        }
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === workerTurn.invocation.id &&
            ev.invocation.status === "completed"
          ) {
            break;
          }
        }
        expect(capturedWorkerPrompts.at(-1)!).not.toContain("/home/example");
        expect(capturedWorkerPrompts.at(-1)!).not.toContain("Sample1234");
        expect(capturedWorkerPrompts.at(-1)!).toContain("https://example.com/home/docs");

        // 4) Subsequent `updateGroupParticipants` migration MUST detect the digest mismatch and
        //    conservatively redact `<roomId>.json` AND `index.json` cleanly!
        yield* hRestart.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId: CRASH_ROOM_MSG,
          participantIds: ["owner", alice.memberId, bob.memberId],
          supportsWorkers: true,
        });
        yield* hRestart.chat.ownerCommand({
          command: "updateGroupParticipants",
          roomId: CRASH_ROOM_PREVIEW,
          participantIds: ["owner", alice.memberId, bob.memberId],
          supportsWorkers: true,
        });
        const rawCrashMsgBase = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(store.roomsDir, `${CRASH_ROOM_MSG}.json`), "utf8"),
        );
        expect(rawCrashMsgBase).not.toContain("/home/example");
        expect(rawCrashMsgBase).not.toContain("Sample1234");
        const rawIndexAfterMigration = yield* Effect.promise(() =>
          NodeFSP.readFile(store.indexPath, "utf8"),
        );
        expect(rawIndexAfterMigration).not.toContain("/home/example");
        expect(rawIndexAfterMigration).not.toContain("Sample1234");

        // 2. [P2-2] Double persistence failure during unconfirmed member timeout returns `false`,
        //    blocks cleanup, and recovers via `tick`.
        const p22Group = yield* hRestart.chat.ownerCommand({
          command: "createGroup",
          title: "Double Failure Room",
          participantIds: ["owner", alice.memberId],
        });
        if (p22Group.command !== "createGroup") throw new Error("expected createGroup");
        const p22RoomId = p22Group.room.id;
        yield* hRestart.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: p22RoomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });

        const p22Entered = yield* Deferred.make<void>();
        const p22Release = yield* Deferred.make<void>();
        workerInvokeHandler = (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(p22Entered, undefined);
            yield* Deferred.await(p22Release);
            input.onTimedOut?.({ confirmedTerminal: false });
            return yield* new PavraFamilyFailure({ code: "unavailable" });
          });

        const p22Send = yield* hRestart.chat.memberCommand(
          alice.memberId,
          alice.deviceId,
          {
            command: "sendMessage",
            roomId: p22RoomId,
            clientMessageId: "a4000000-0000-4000-8000-000000000001",
            text: "@reviewer timeout under disk write failure",
            mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
          },
          { supportsWorkers: true },
        );
        if (p22Send.command !== "sendMessage" || !p22Send.invocation) {
          throw new Error("expected p22 worker invocation");
        }
        const p22InvId = p22Send.invocation.id;
        const p22ReqId = `family-room-${p22InvId}`;
        yield* Deferred.await(p22Entered);

        // Make `store.rootDir` read-only (`0o500`): `readIndex` succeeds (seeing NO
        // `pendingRoomCancellations` on disk), while settlement & fallback `writeIndex` both fail.
        cancelConfirmed = false;
        const clearsBeforeP22 = clearCalls.length;
        const cancelsBeforeP22 = cancelCalls.length;
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o500));
        workerInvokeHandler = null;
        yield* Deferred.succeed(p22Release, undefined);
        // Wait deterministically for the worker fiber to finish both failed persistence attempts!
        yield* awaitFallbackPersistFailure(p22InvId);
        // Run sync + tick once while `rootDir` is still read-only (`0o500`) to verify cleanup stays
        // strictly blocked even when `readIndex` succeeds and sees no durable cancellation on disk.
        yield* hRestart.chat.ownerCommand({ command: "sync" });
        yield* hRestart.chat.tick;

        // CRITICAL P2-2 ASSERTION: `clearSilentReturnKeys` MUST NOT have been called!
        expect(clearCalls.length).toBe(clearsBeforeP22);
        expect(cancelCalls.length).toBe(cancelsBeforeP22);
        // Invocation is still `running` on disk while writes fail.
        expect(
          (yield* Effect.promise(() => store.readIndex(coordinatorId))).invocations.find(
            (inv) => inv.id === p22InvId,
          )?.status,
        ).toBe("running");

        // Restore writes (`0o700`): verify invocation was still `running` before `tick`, then
        // `tick` persists durable cancellation + cleanup intent + `failed` status cleanly.
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o700));
        expect(
          (yield* Effect.promise(() => store.readIndex(coordinatorId))).invocations.find(
            (inv) => inv.id === p22InvId,
          )?.status,
        ).toBe("running");
        yield* hRestart.chat.tick;

        // `tick` MUST have persisted `failed` status + durable `pendingRoomCancellations` +
        // `pendingSilentReturnCleanupKeys`, AND invoked `cancelRoomWorker` while STILL gating
        // `clearSilentReturnKeys` because `cancelConfirmed === false`!
        const idxAfterP22Tick = yield* Effect.promise(() => store.readIndex(coordinatorId));
        expect(idxAfterP22Tick.invocations.find((inv) => inv.id === p22InvId)?.status).toBe(
          "failed",
        );
        expect(idxAfterP22Tick.pendingRoomCancellations).toContainEqual(
          expect.objectContaining({
            workerId: WORKER_2,
            requestId: p22ReqId,
            reason: "member_timeout",
          }),
        );
        expect(idxAfterP22Tick.pendingSilentReturnCleanupKeys).toContainEqual({
          workerId: WORKER_2,
          requestId: p22ReqId,
        });
        expect(cancelCalls.slice(cancelsBeforeP22)).toContainEqual({
          workerId: WORKER_2,
          requestId: p22ReqId,
        });
        expect(clearCalls.length).toBe(clearsBeforeP22);

        // Once cancellation confirms terminal, next `tick` runs `clearSilentReturnKeys` cleanly!
        cancelConfirmed = true;
        yield* hRestart.chat.tick;
        expect(clearCalls.slice(clearsBeforeP22)).toEqual([
          [{ workerId: WORKER_2, requestId: p22ReqId }],
        ]);
        const idxAfterP22Drain = yield* Effect.promise(() => store.readIndex(coordinatorId));
        expect(idxAfterP22Drain.pendingRoomCancellations).toBeUndefined();
        expect(idxAfterP22Drain.pendingSilentReturnCleanupKeys).toBeUndefined();

        // 3. [P2-3] Fallback transitions still-running invocation to `failed` when no reply was
        //    persisted (so next `@worker` succeeds immediately) or `completed` if reply exists.
        const p23aEntered = yield* Deferred.make<void>();
        const p23aRelease = yield* Deferred.make<string>();
        workerInvokeHandler = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(p23aEntered, undefined);
            return yield* Deferred.await(p23aRelease);
          });

        const p23aSend = yield* hRestart.chat.ownerCommand({
          command: "sendMessage",
          roomId: p22RoomId,
          clientMessageId: "a5000000-0000-4000-8000-000000000001",
          text: "@reviewer fail before room write",
          mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
        });
        if (p23aSend.command !== "sendMessage" || !p23aSend.invocation) {
          throw new Error("expected p23a invocation");
        }
        const p23aInvId = p23aSend.invocation.id;
        yield* Deferred.await(p23aEntered);

        yield* Effect.promise(() => NodeFSP.chmod(store.roomsDir, 0o500));
        workerInvokeHandler = null;
        yield* Deferred.succeed(p23aRelease, "Reply that fails writeRoomData");

        // Wait for fallback to transition `p23aInvId` out of `running` to `failed`!
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === p23aInvId &&
            ev.invocation.status === "failed"
          ) {
            break;
          }
        }
        yield* Effect.promise(() => NodeFSP.chmod(store.roomsDir, 0o700));
        expect(
          (yield* Effect.promise(() => store.readIndex(coordinatorId))).invocations.find(
            (inv) => inv.id === p23aInvId,
          )?.status,
        ).toBe("failed");

        // Immediately send a subsequent `@reviewer` mention with ZERO restart -> MUST succeed
        // without hitting `"conflict"`!
        const p23aNext = yield* hRestart.chat.ownerCommand({
          command: "sendMessage",
          roomId: p22RoomId,
          clientMessageId: "a5000000-0000-4000-8000-000000000002",
          text: "@reviewer immediate follow-up without conflict",
          mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
        });
        if (p23aNext.command !== "sendMessage" || !p23aNext.invocation) {
          throw new Error("expected p23a follow-up invocation");
        }
        while (true) {
          const ev = yield* Queue.take(ownerEvents);
          if (
            ev.type === "invocation.updated" &&
            ev.invocation.id === p23aNext.invocation.id &&
            ev.invocation.status === "completed"
          ) {
            break;
          }
        }

        // (3b) Settlement persists worker reply to `<roomId>.workers.json` + `<roomId>.json`
        //      (`roomsDir = 0o700`), then fails `writeIndex` (`rootDir = 0o500`): when writes
        //      recover, fallback recovers the persisted reply to `completed` (NOT `failed`!),
        //      repairs `index.json`, and queues + replays `pendingAckRoomDeliveries`!
        const p23bEntered = yield* Deferred.make<void>();
        const p23bRelease = yield* Deferred.make<string>();
        workerInvokeHandler = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(p23bEntered, undefined);
            return yield* Deferred.await(p23bRelease);
          });

        const p23bSend = yield* hRestart.chat.ownerCommand({
          command: "sendMessage",
          roomId: p22RoomId,
          clientMessageId: "a5000000-0000-4000-8000-000000000003",
          text: "@reviewer reply persisted before index failure",
          mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
        });
        if (p23bSend.command !== "sendMessage" || !p23bSend.invocation) {
          throw new Error("expected p23b invocation");
        }
        const p23bInvId = p23bSend.invocation.id;
        const p23bReqId = `family-room-${p23bInvId}`;
        yield* Deferred.await(p23bEntered);

        const acksBeforeP23b = ackCalls.length;
        const clearsBeforeP23b = clearCalls.length;
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o500));
        workerInvokeHandler = null;
        yield* Deferred.succeed(p23bRelease, "Persisted reply recovered cleanly");
        // Wait deterministically for the fallback index-write failure AFTER `writeRoomData` committed
        // the worker-authored reply on disk!
        yield* awaitFallbackPersistFailure(p23bInvId);
        const roomDataBeforeP23bTick = yield* Effect.promise(() =>
          store.readRoomData(coordinatorId, p22RoomId),
        );
        expect(
          roomDataBeforeP23bTick.messages.some(
            (m) => m.invocationId === p23bInvId && m.author.kind === "worker",
          ),
        ).toBe(true);
        // Restore `rootDir` and run `tick`:
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o700));
        yield* hRestart.chat.tick;

        const idxAfterP23b = yield* Effect.promise(() => store.readIndex(coordinatorId));
        const p23bInvAfter = idxAfterP23b.invocations.find((inv) => inv.id === p23bInvId)!;
        expect(p23bInvAfter.status).toBe("completed");
        expect(p23bInvAfter.replyMessageId).not.toBeNull();
        expect(idxAfterP23b.rooms.find((r) => r.id === p22RoomId)?.lastMessagePreview).toBe(
          "Persisted reply recovered cleanly",
        );
        expect(ackCalls.slice(acksBeforeP23b)).toContainEqual({
          workerId: WORKER_2,
          requestId: p23bReqId,
        });
        expect(clearCalls.length).toBe(clearsBeforeP23b);

        // 4. [P2-4] Removing `<roomId>.json` while room exists in `index.json` with a completed
        //    reply in `<roomId>.workers.json` + pending ack keeps ack & receipt intact.
        const p24RoomRes = yield* hRestart.chat.ownerCommand({
          command: "createGroup",
          title: "Missing Base Ack Room",
          participantIds: ["owner"],
        });
        if (p24RoomRes.command !== "createGroup") throw new Error("expected createGroup");
        const p24RoomId = p24RoomRes.room.id;
        const P24_INV_ID = "a6000000-0000-4000-8000-000000000001";
        const P24_TRIGGER_ID = "a6000000-0000-4000-8000-000000000002";
        const P24_REPLY_ID = "a6000000-0000-4000-8000-000000000003";
        const p24ReqId = `family-room-${P24_INV_ID}`;
        const p24SendKey = taskKey("direct-send", WORKER_2, p24ReqId);
        const p24Iso = "2026-12-17T12:50:00.000Z";

        yield* Effect.promise(async () => {
          await store.writeRoomData(coordinatorId, {
            version: 1,
            coordinatorId,
            roomId: p24RoomId,
            nextSeq: 3,
            messages: [
              {
                id: P24_TRIGGER_ID,
                roomId: p24RoomId,
                seq: 1,
                clientMessageId: null,
                author: { kind: "owner", id: "owner", name: "Owner", avatar: null },
                text: "@reviewer ship check",
                mentions: [],
                replyToMessageId: null,
                invocationId: P24_INV_ID,
                createdAt: p24Iso,
              },
              {
                id: P24_REPLY_ID,
                roomId: p24RoomId,
                seq: 2,
                clientMessageId: null,
                author: { kind: "worker", id: WORKER_2, name: "reviewer", avatar: null },
                text: "Ship check complete",
                mentions: [],
                replyToMessageId: P24_TRIGGER_ID,
                invocationId: P24_INV_ID,
                createdAt: p24Iso,
              },
            ],
            idempotencyIndex: [],
            canonicalMemberSafeMessageDigests: {
              [P24_REPLY_ID]: canonicalContentDigest("Ship check complete"),
            },
          });
          const curIdx = await store.readIndex(coordinatorId);
          await store.writeIndex(coordinatorId, {
            ...curIdx,
            rooms: curIdx.rooms.map((room) =>
              room.id === p24RoomId
                ? {
                    ...room,
                    lastSeq: 1,
                    lastActivityAt: p24Iso,
                    lastMessagePreview: "@reviewer ship check",
                  }
                : room,
            ),
            invocations: [
              ...curIdx.invocations,
              {
                id: P24_INV_ID,
                roomId: p24RoomId,
                triggerMessageId: P24_TRIGGER_ID,
                targetKind: "worker",
                workerId: WORKER_2,
                workerName: "reviewer",
                status: "completed",
                replyMessageId: P24_REPLY_ID,
                errorCode: null,
                createdAt: p24Iso,
                updatedAt: p24Iso,
              },
            ],
            pendingAckRoomDeliveries: [
              {
                workerId: WORKER_2,
                requestId: p24ReqId,
                roomId: p24RoomId,
                replyMessageId: P24_REPLY_ID,
                replySeq: 2,
              },
            ],
          });
          // Persist real receipt in `pavra-room-deliveries.json`:
          const existingDeliveries = await deliveriesStoreRef!.read();
          await deliveriesStoreRef!.write(
            withRoomWorkerDeliveryReceipt(existingDeliveries, {
              workerId: WORKER_2,
              requestKey: p24SendKey,
              generation: 1,
              status: "completed",
              assistant: SIDE_THREAD_ID,
              machineId: coordinatorId,
              workerName: "reviewer",
              reply: "Ship check complete",
              finishedAt: p24Iso,
            }),
          );
        });

        // Backup & remove `<p24RoomId>.json` while keeping `<p24RoomId>.workers.json`, `index.json`,
        // `workers-index.json` pending ack, and `pavra-room-deliveries.json` receipt!
        const p24BasePath = NodePath.join(store.roomsDir, `${p24RoomId}.json`);
        const p24BaseBackup = yield* Effect.promise(() => NodeFSP.readFile(p24BasePath, "utf8"));
        yield* Effect.promise(() => NodeFSP.rm(p24BasePath));

        const acksBeforeP24 = ackCalls.length;
        yield* hRestart.chat.tick;

        // ASSERTIONS:
        // 1) `acknowledgeRoomWorkerDelivery` MUST NOT be called!
        expect(ackCalls.length).toBe(acksBeforeP24);
        // 2) Pending ack MUST remain in `workers-index.json`!
        const rawWorkersIndexAfterP24 = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(store.workersIndexPath, "utf8")),
        ) as {
          pendingAckRoomDeliveries?: Array<{
            workerId: string;
            requestId: string;
            roomId?: string;
            replyMessageId?: string;
            replySeq?: number;
          }>;
        };
        expect(rawWorkersIndexAfterP24.pendingAckRoomDeliveries).toContainEqual({
          workerId: WORKER_2,
          requestId: p24ReqId,
          roomId: p24RoomId,
          replyMessageId: P24_REPLY_ID,
          replySeq: 2,
        });
        // 3) Receipt MUST remain in `pavra-room-deliveries.json`!
        const deliveriesAfterMissing = yield* Effect.promise(() => deliveriesStoreRef!.read());
        expect(deliveriesAfterMissing.receipts[p24SendKey]).toBeDefined();

        // Now restore `<p24RoomId>.json` (even with stale `nextSeq: 2`!) -> `tick` repairs
        // `base.nextSeq` + `index.json`, verifies merged visibility, calls ack, retires pending
        // ack from `workers-index.json`, and deletes the receipt from `pavra-room-deliveries.json`!
        const staleBaseObj = JSON.parse(p24BaseBackup) as Record<string, unknown>;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(p24BasePath, JSON.stringify({ ...staleBaseObj, nextSeq: 2 }), {
            mode: 0o600,
          }),
        );
        yield* hRestart.chat.tick;
        expect(ackCalls.slice(acksBeforeP24)).toContainEqual({
          workerId: WORKER_2,
          requestId: p24ReqId,
        });
        const idxAfterP24Restore = yield* Effect.promise(() => store.readIndex(coordinatorId));
        expect(idxAfterP24Restore.pendingAckRoomDeliveries).toBeUndefined();
        expect(idxAfterP24Restore.rooms.find((r) => r.id === p24RoomId)?.lastSeq).toBe(2);
        const deliveriesAfterRestore = yield* Effect.promise(() => deliveriesStoreRef!.read());
        expect(deliveriesAfterRestore.receipts[p24SendKey]).toBeUndefined();

        // 5. [P2-1 End-to-End] Worker reply reaches `<roomId>.workers.json` at seq N while base
        //    `<roomId>.json` stays at `nextSeq: N` (simulating base write + fallback failure). A
        //    subsequent human `sendMessage` BEFORE `tick` repairs `nextSeq` first, takes seq N+1
        //    without overwriting the worker reply, and `tick` recovers the invocation to `completed`!
        const p21Group = yield* hRestart.chat.ownerCommand({
          command: "createGroup",
          title: "Unmerged Sidecar Human Write Room",
          participantIds: ["owner", alice.memberId],
        });
        if (p21Group.command !== "createGroup") throw new Error("expected createGroup");
        const p21RoomId = p21Group.room.id;
        // Detach WORKER_2 from `p22RoomId` first (respecting single-room member-mention guard).
        yield* hRestart.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: p22RoomId,
          workerId: WORKER_2,
        });
        yield* hRestart.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: p21RoomId,
          workerId: WORKER_2,
          allowMemberMentions: true,
        });
        const p21Entered = yield* Deferred.make<void>();
        const p21Release = yield* Deferred.make<string>();
        workerInvokeHandler = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(p21Entered, undefined);
            return yield* Deferred.await(p21Release);
          });
        const p21Send = yield* hRestart.chat.ownerCommand({
          command: "sendMessage",
          roomId: p21RoomId,
          clientMessageId: "a7000000-0000-4000-8000-000000000001",
          text: "@reviewer write reply before base failure",
          mentions: [{ target: { kind: "worker", workerId: WORKER_2 }, offset: 0, length: 9 }],
        });
        if (p21Send.command !== "sendMessage" || !p21Send.invocation) {
          throw new Error("expected p21 invocation");
        }
        const p21InvId = p21Send.invocation.id;
        const p21ReqId = `family-room-${p21InvId}`;
        yield* Deferred.await(p21Entered);

        const acksBeforeP21 = ackCalls.length;
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o500));
        workerInvokeHandler = null;
        yield* Deferred.succeed(p21Release, "Worker reply preserved across human message");
        yield* awaitFallbackPersistFailure(p21InvId);

        // Rewind ONLY `<p21RoomId>.json` `nextSeq` back to 2 (simulating crash/failure after
        // `<p21RoomId>.workers.json` wrote seq 2 and before `<p21RoomId>.json` updated `nextSeq`!).
        const p21BasePath = NodePath.join(store.roomsDir, `${p21RoomId}.json`);
        const p21BaseObj = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(p21BasePath, "utf8")),
        ) as Record<string, unknown>;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(p21BasePath, JSON.stringify({ ...p21BaseObj, nextSeq: 2 }), {
            mode: 0o600,
          }),
        );
        // Restore storage before `tick` runs, and have Alice send a human message FIRST!
        yield* Effect.promise(() => NodeFSP.chmod(store.rootDir, 0o700));
        const p21Human = yield* hRestart.chat.memberCommand(alice.memberId, alice.deviceId, {
          command: "sendMessage",
          roomId: p21RoomId,
          clientMessageId: "a7000000-0000-4000-8000-000000000002",
          text: "Human message right after storage recovers",
          mentions: [],
        });
        if (p21Human.command !== "sendMessage") throw new Error("expected sendMessage");
        // Human message MUST allocate seq 3 (NOT overwrite recoverable worker reply at seq 2)!
        expect(p21Human.message.seq).toBe(3);

        // Now `tick` runs fallback retry -> finds seq 2 intact and transitions invocation to
        // `completed` cleanly!
        yield* hRestart.chat.tick;
        const idxAfterP21 = yield* Effect.promise(() => store.readIndex(coordinatorId));
        expect(idxAfterP21.invocations.find((inv) => inv.id === p21InvId)?.status).toBe(
          "completed",
        );
        expect(ackCalls.slice(acksBeforeP21)).toContainEqual({
          workerId: WORKER_2,
          requestId: p21ReqId,
        });
        const p21FinalRoom = yield* Effect.promise(() =>
          store.readRoomData(coordinatorId, p21RoomId),
        );
        expect(p21FinalRoom.messages.map((m) => [m.seq, m.author.kind])).toEqual([
          [1, "owner"],
          [2, "worker"],
          [3, "member"],
        ]);

        // 6. [P2-2 End-to-End] Owner leaves a still-live group with a pending ack whose base file
        //    is missing: `tick` MUST NOT retire the pending ack or delete its delivery receipt!
        const p22LeftGroup = yield* hRestart.chat.ownerCommand({
          command: "createGroup",
          title: "Owner Leaves Live Group",
          participantIds: ["owner", alice.memberId],
        });
        if (p22LeftGroup.command !== "createGroup") throw new Error("expected createGroup");
        const p22LeftRoomId = p22LeftGroup.room.id;
        yield* hRestart.chat.ownerCommand({
          command: "removeRoomWorker",
          roomId: p21RoomId,
          workerId: WORKER_2,
        });
        yield* hRestart.chat.ownerCommand({
          command: "addRoomWorker",
          roomId: p22LeftRoomId,
          workerId: WORKER_2,
          allowMemberMentions: false,
        });
        const P22L_INV_ID = "a8000000-0000-4000-8000-000000000001";
        const P22L_REPLY_ID = "a8000000-0000-4000-8000-000000000002";
        const p22LReqId = `family-room-${P22L_INV_ID}`;
        const p22LSendKey = taskKey("direct-send", WORKER_2, p22LReqId);
        yield* Effect.promise(async () => {
          const curIdx = await store.readIndex(coordinatorId);
          await store.writeIndex(coordinatorId, {
            ...curIdx,
            pendingAckRoomDeliveries: [
              ...(curIdx.pendingAckRoomDeliveries ?? []),
              {
                workerId: WORKER_2,
                requestId: p22LReqId,
                roomId: p22LeftRoomId,
                replyMessageId: P22L_REPLY_ID,
                replySeq: 2,
              },
            ],
          });
          const curDeliveries = await deliveriesStoreRef!.read();
          await deliveriesStoreRef!.write(
            withRoomWorkerDeliveryReceipt(curDeliveries, {
              workerId: WORKER_2,
              requestKey: p22LSendKey,
              generation: 1,
              status: "completed",
              assistant: SIDE_THREAD_ID,
              machineId: coordinatorId,
              workerName: "reviewer",
              reply: "Reply before owner left group",
              finishedAt: p24Iso,
            }),
          );
        });
        // Owner leaves while Alice remains in the still-live group, and remove `<roomId>.json`!
        yield* hRestart.chat.ownerCommand({ command: "leaveRoom", roomId: p22LeftRoomId });
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(store.roomsDir, `${p22LeftRoomId}.json`), { force: true }),
        );
        const acksBeforeOwnerLeftTick = ackCalls.length;
        yield* hRestart.chat.tick;
        expect(ackCalls.length).toBe(acksBeforeOwnerLeftTick);
        expect(
          (yield* Effect.promise(() => deliveriesStoreRef!.read())).receipts[p22LSendKey],
        ).toBeDefined();

        // 7. [P1 & P2 End-to-End] Missing `index.json` fails closed on `reconcileOrphans` + `tick`
        //    without deleting worker sidecars or retiring receipts, and legacy deleted-room ack
        //    provenance is enriched and drained cleanly once `index.json` is present.
        const indexBackupE2E = yield* Effect.promise(() =>
          NodeFSP.readFile(store.indexPath, "utf8"),
        );
        yield* Effect.promise(() => NodeFSP.rm(store.indexPath));
        const acksBeforeMissingIndex = ackCalls.length;
        yield* hRestart.chat.reconcileOrphans;
        yield* hRestart.chat.tick;
        expect(ackCalls.length).toBe(acksBeforeMissingIndex);
        expect(
          (yield* Effect.promise(() => deliveriesStoreRef!.read())).receipts[p22LSendKey],
        ).toBeDefined();
        yield* Effect.promise(() => NodeFSP.stat(store.workersIndexPath));
        yield* Effect.promise(() => NodeFSP.stat(store.roomWorkersFilePath(p21RoomId)));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(store.indexPath, indexBackupE2E, { mode: 0o600 }),
        );

        const DELETED_E2E_ROOM = "a9000000-0000-4000-8000-000000000001";
        const DELETED_E2E_INV = "a9000000-0000-4000-8000-000000000002";
        const DELETED_E2E_TRIGGER = "a9000000-0000-4000-8000-000000000003";
        const DELETED_E2E_REPLY = "a9000000-0000-4000-8000-000000000004";
        const deletedE2eReqId = `family-room-${DELETED_E2E_INV}`;
        const deletedE2eSendKey = taskKey("direct-send", WORKER_2, deletedE2eReqId);
        yield* Effect.promise(async () => {
          const rawW = JSON.parse(await NodeFSP.readFile(store.workersIndexPath, "utf8")) as {
            workerInvocations: unknown[];
            pendingAckRoomDeliveries?: unknown[];
          };
          rawW.workerInvocations.push({
            id: DELETED_E2E_INV,
            roomId: DELETED_E2E_ROOM,
            triggerMessageId: DELETED_E2E_TRIGGER,
            targetKind: "worker",
            workerId: WORKER_2,
            workerName: "reviewer",
            status: "completed",
            replyMessageId: DELETED_E2E_REPLY,
            errorCode: null,
            createdAt: p24Iso,
            updatedAt: p24Iso,
          });
          rawW.pendingAckRoomDeliveries = [
            ...(rawW.pendingAckRoomDeliveries ?? []),
            { workerId: WORKER_2, requestId: deletedE2eReqId },
          ];
          await NodeFSP.writeFile(store.workersIndexPath, JSON.stringify(rawW), { mode: 0o600 });
          const curDeliveries = await deliveriesStoreRef!.read();
          await deliveriesStoreRef!.write(
            withRoomWorkerDeliveryReceipt(curDeliveries, {
              workerId: WORKER_2,
              requestKey: deletedE2eSendKey,
              generation: 1,
              status: "completed",
              assistant: SIDE_THREAD_ID,
              machineId: coordinatorId,
              workerName: "reviewer",
              reply: "Reply in deleted room",
              finishedAt: p24Iso,
            }),
          );
        });
        const acksBeforeLegacyDrain = ackCalls.length;
        yield* hRestart.chat.reconcileOrphans;
        expect(ackCalls.slice(acksBeforeLegacyDrain)).toContainEqual({
          workerId: WORKER_2,
          requestId: deletedE2eReqId,
        });
        expect(
          (yield* Effect.promise(() => deliveriesStoreRef!.read())).receipts[deletedE2eSendKey],
        ).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(Logger.layer([fallbackFailureObserverLogger])));
    },
  );
});
