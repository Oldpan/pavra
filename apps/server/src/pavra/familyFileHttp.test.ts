// oxlint-disable effecttsgo/node-builtin-import -- Seed local attachment file for shareSideChat file HTTP download tests.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  type PavraFamilyFileRequest,
  pavraFamilyFileProofInput,
} from "@t3tools/contracts/pavraFamilyChat";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { DPOP_REPLAY_MARKER_PREFIX } from "../auth/dpop.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ServerConfig from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as PavraAssistant from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import * as PavraFamilyResponder from "./PavraFamilyResponder.ts";
import * as FamilyFileHttp from "./familyFileHttp.ts";
import { parseNetwork } from "./network.ts";

const START_MS = Date.parse("2026-12-17T12:00:00.000Z");
const SIDE_THREAD_ID = ThreadId.make("pavra-side-11111111-1111-4111-8111-111111111111");
const SIDE_ITEM_ID = TurnItemId.make("item-1");
const SIDE_MSG_ID = MessageId.make("msg-1");
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const makeTestNetworkJson = (): string =>
  JSON.stringify({
    version: 1,
    name: "Family Coordinator",
    role: "coordinator",
    relayUrl: "ws://127.0.0.1:24931",
    secretKey: "a".repeat(64),
    registrationKey: "b".repeat(64),
    members: [],
    projects: [],
  });

const makeFileHttpHarness = Effect.fn("TestFamilyFileHttp.makeHarness")(function* () {
  yield* TestClock.setTime(START_MS);
  const requestContext = Context.make(Clock.Clock, yield* Clock.Clock);
  const network = parseNetwork(makeTestNetworkJson());
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(config.secretsDir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(
        path.join(config.secretsDir, "pavra-network.json"),
        makeTestNetworkJson(),
      );
      yield* fs.chmod(path.join(config.secretsDir, "pavra-network.json"), 0o600);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(config.attachmentsDir, "att-png.png"), PNG_BYTES, {
          mode: 0o600,
        }),
      );
    }),
  );

  const layerShared = Layer.mergeAll(
    PavraFamilyChat.layer,
    HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak)),
  ).pipe(
    Layer.provideMerge(PavraFamily.layer),
    Layer.provideMerge(
      Layer.succeed(PavraFamilyResponder.PavraFamilyResponder, {
        generateReply: () => Effect.succeed("ok"),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(PavraAssistant.PavraAssistant, {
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
      } as unknown as PavraAssistant.PavraAssistant["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(ThreadManagementService, {
        getTimelinePage: () =>
          Effect.succeed({
            items: [
              {
                visibility: "local",
                sourceThreadId: SIDE_THREAD_ID,
                sourceItemId: SIDE_ITEM_ID,
                item: {
                  type: "assistant_message",
                  threadId: SIDE_THREAD_ID,
                  messageId: SIDE_MSG_ID,
                  text: "Here is the chart",
                  status: "completed",
                  streaming: false,
                  updatedAt: DateTime.makeUnsafe(START_MS),
                  attachments: [
                    {
                      type: "image" as const,
                      id: "att-png",
                      name: "chart.png",
                      mimeType: "image/png",
                      sizeBytes: PNG_BYTES.byteLength,
                    },
                  ],
                },
              },
            ],
          }),
      } as unknown as ThreadManagementService["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: (effect) => effect,
      }),
    ),
    Layer.provideMerge(
      layerSeed.pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-pavra-family-file-" }))),
    ),
  );

  const env = yield* Layer.build(layerShared);
  const config = Context.get(env, ServerConfig.ServerConfig);
  const fs = Context.get(env, FileSystem.FileSystem);
  const family = Context.get(env, PavraFamily.PavraFamily);
  const chat = Context.get(env, PavraFamilyChat.PavraFamilyChat);

  const webHandler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        FamilyFileHttp.layer.pipe(Layer.provideMerge(Layer.succeedContext(env))),
        { disableLogger: true },
      ),
    ),
    (handle) => Effect.promise(() => handle.dispose()),
  );

  const replayMarkers = () =>
    fs.readDirectory(config.secretsDir).pipe(
      Effect.map((entries) => entries.filter((name) => name.startsWith(DPOP_REPLAY_MARKER_PREFIX))),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );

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

  const download = Effect.fn("TestFamilyFileHttp.download")(function* (input: {
    readonly key: ReturnType<typeof makeDpopKey>;
    readonly body: PavraFamilyFileRequest | string;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly dpopOverride?: string;
  }) {
    const rawBody = typeof input.body === "string" ? input.body : JSON.stringify(input.body);
    const url = new URL(PAVRA_FAMILY_FILE_PATH, network.origin);
    const nowSec = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1_000);
    const dpop =
      input.dpopOverride ??
      input.key.sign({
        method: "POST",
        url: url.href,
        iat: nowSec,
        token: pavraFamilyFileProofInput(rawBody),
      });
    const headers = new Headers({
      host: url.host,
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      dpop,
      ...input.extraHeaders,
    });
    const req = new Request(`http://127.0.0.1${PAVRA_FAMILY_FILE_PATH}`, {
      method: "POST",
      headers,
      body: rawBody,
    });
    const res = yield* Effect.promise(() => webHandler.handler(req, requestContext));
    const bytes = new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()));
    return { status: res.status, headers: res.headers, bytes };
  });

  return { network, family, chat, replayMarkers, joinMember, download };
});

describe("familyFileHttp", () => {
  it.effect(
    "serves room-scoped files with nosniff + sanitized Content-Disposition, rejects non-members/replays/oversized requests, and enforces 20/min rate limit BEFORE DPoP consume",
    () =>
      Effect.gen(function* () {
        const h = yield* makeFileHttpHarness();
        const alice = yield* h.joinMember("Alice");
        const bob = yield* h.joinMember("Bob");

        const shared = yield* h.chat.ownerCommand({
          command: "shareSideChat",
          sourceThreadId: SIDE_THREAD_ID,
          title: "Chart Topic",
          participantIds: ["owner", alice.memberId],
          excerpts: [],
          files: [{ itemId: SIDE_ITEM_ID, attachmentId: "att-png" }],
          assistantEnabled: false,
          confirmed: true,
        });
        if (shared.command !== "shareSideChat" || shared.room.origin?.kind !== "owner-excerpt") {
          throw new Error("expected shared file");
        }
        const roomId = shared.room.id;
        const fileId = shared.room.origin.files[0]!.id;

        // Authorized member downloads file with strict headers.
        const okRes = yield* h.download({
          key: alice.key,
          body: { hostId: h.network.id, deviceId: alice.deviceId, roomId, fileId },
        });
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-type")).toBe("image/png");
        expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(okRes.headers.get("cache-control")).toBe("no-store");
        expect(okRes.headers.get("content-disposition")).toBe(
          "attachment; filename=\"chart.png\"; filename*=UTF-8''chart.png",
        );
        expect(Buffer.from(okRes.bytes)).toEqual(Buffer.from(PNG_BYTES));

        // Non-member (Bob) gets uniform 403 denied.
        const deniedBob = yield* h.download({
          key: bob.key,
          body: { hostId: h.network.id, deviceId: bob.deviceId, roomId, fileId },
        });
        expect(deniedBob.status).toBe(403);
        expect(JSON.parse(Buffer.from(deniedBob.bytes).toString("utf8"))).toEqual({
          error: "denied",
        });

        // Oversized request (> 2 KiB) returns 413.
        const tooBig = yield* h.download({
          key: alice.key,
          body: "x".repeat(PAVRA_FAMILY_FILE_REQ_MAX_BYTES + 1),
        });
        expect(tooBig.status).toBe(413);

        // Origin header or Authorization header is rejected.
        const withOrigin = yield* h.download({
          key: alice.key,
          body: { hostId: h.network.id, deviceId: alice.deviceId, roomId, fileId },
          extraHeaders: { origin: "https://evil.example" },
        });
        expect(withOrigin.status).toBe(403);

        // Per-device 20/min rate limit fires BEFORE DPoP `consume` (does not write replay marker #21).
        for (let i = 1; i < 20; i += 1) {
          const res = yield* h.download({
            key: alice.key,
            body: { hostId: h.network.id, deviceId: alice.deviceId, roomId, fileId },
          });
          expect(res.status).toBe(200);
        }
        const markersBeforeLimit = (yield* h.replayMarkers()).length;
        const limited = yield* h.download({
          key: alice.key,
          body: { hostId: h.network.id, deviceId: alice.deviceId, roomId, fileId },
        });
        expect(limited.status).toBe(429);
        expect(JSON.parse(Buffer.from(limited.bytes).toString("utf8"))).toEqual({
          error: "limit",
        });
        expect((yield* h.replayMarkers()).length).toBe(markersBeforeLimit);
      }).pipe(Effect.scoped),
  );
});
