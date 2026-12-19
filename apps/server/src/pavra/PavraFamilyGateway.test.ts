import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  type PavraFamilyGatewayCatalogResponse,
  type PavraFamilyGatewayWsServerFrame,
  pavraFamilyGatewayProofInput,
} from "@t3tools/contracts";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import * as FamilyGatewayHttp from "./familyGatewayHttp.ts";
import { runFamilyGatewaySocket } from "./familyGatewayWs.ts";
import type { PavraNetwork } from "./network.ts";

const START_MS = Date.parse("2026-12-19T12:00:00.000Z");
const SECRET_API_KEY = "sk-proj-super-secret-do-not-expose-987654";

const makeNetwork = (role: "coordinator" | "member" = "coordinator"): PavraNetwork => {
  const secretKey = new Uint8Array(32).fill(9);
  const publicKey = noisePublicKey(secretKey);
  const relayUrl = "ws://127.0.0.1:24931";
  return {
    version: 1,
    id: pavraHostId(publicKey),
    name: "Spark",
    role,
    relayUrl,
    origin: pavraRelayOrigin(relayUrl, publicKey),
    secretKey,
    registrationKey: "2".repeat(64),
    projects: [],
    members: [],
  } as unknown as PavraNetwork;
};

const makeMockSocket = Effect.fn("TestGatewayWs.makeMockSocket")(function* () {
  const inbound = yield* Queue.unbounded<string | Uint8Array, Cause.Done>();
  const outbound = yield* Queue.unbounded<
    | { readonly kind: "frame"; readonly frame: PavraFamilyGatewayWsServerFrame }
    | { readonly kind: "close"; readonly code: number; readonly reason: string }
  >();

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
          return Queue.offer(outbound, {
            kind: "frame",
            frame: JSON.parse(chunk) as PavraFamilyGatewayWsServerFrame,
          }).pipe(Effect.asVoid);
        }
        return Effect.void;
      },
      end: Effect.void,
    }),
  } as unknown as Socket.Socket;

  return {
    socket,
    sendJson: (value: unknown) => Queue.offer(inbound, JSON.stringify(value)).pipe(Effect.asVoid),
    nextOut: () => Queue.take(outbound),
    closeInbound: () => Queue.end(inbound),
  };
});

const makeGatewayHarness = Effect.fn("TestGateway.makeHarness")(function* (
  role: "coordinator" | "member" = "coordinator",
) {
  yield* TestClock.setTime(START_MS);
  const network = makeNetwork(role);
  const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-pavra-gateway-" });
  const sharedLayer = Layer.mergeAll(
    PavraFamilyGateway.layer,
    HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak)),
  ).pipe(
    Layer.provideMerge(PavraFamily.layer),
    Layer.provideMerge(
      Layer.succeed(PavraAssistant, {
        network,
        features: () => ({}),
      } as unknown as PavraAssistant["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: (effect) => effect,
      }),
    ),
    Layer.provideMerge(baseLayer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  const env = yield* Layer.build(sharedLayer);
  const requestContext = yield* Effect.context<never>();
  const family = Context.get(env, PavraFamily.PavraFamily);
  const gateway = Context.get(env, PavraFamilyGateway.PavraFamilyGateway);

  const webHandler = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        FamilyGatewayHttp.layer.pipe(Layer.provideMerge(Layer.succeedContext(env))),
        { disableLogger: true },
      ),
    ),
    (handle) => Effect.promise(() => handle.dispose()),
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
            avatar: "🦊",
            label: `${name} Mac`,
          },
        },
        key.thumbprint,
        Effect.void,
      );
      if (session.state !== "active") throw new Error("expected active family session");
      return { key, memberId: session.member.id, deviceId: session.deviceId };
    });

  const callCatalog = Effect.fn("TestGateway.callCatalog")(function* (input: {
    readonly key: ReturnType<typeof makeDpopKey>;
    readonly deviceId: string;
    readonly proofOverride?: string;
    readonly extraHeaders?: Record<string, string>;
    readonly rawBodyOverride?: string;
  }) {
    const rawBody =
      input.rawBodyOverride ?? JSON.stringify({ hostId: network.id, deviceId: input.deviceId });
    const now = yield* DateTime.now;
    const iat = Math.floor(DateTime.toEpochMillis(now) / 1_000);
    const expectedUrl = `${network.origin}${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`;
    const proof =
      input.proofOverride ??
      input.key.sign({
        method: "POST",
        url: expectedUrl,
        iat,
        token: pavraFamilyGatewayProofInput(rawBody),
      });
    const host = new URL(network.origin).host;
    const headers = new Headers({
      host,
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      dpop: proof,
      ...input.extraHeaders,
    });
    const response = yield* Effect.promise(() =>
      webHandler.handler(
        new Request(`http://127.0.0.1${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`, {
          method: "POST",
          headers,
          body: rawBody,
        }),
        requestContext,
      ),
    );
    const json = (yield* Effect.promise(() => response.json())) as unknown;
    return { status: response.status, json, proof };
  });

  const runWsRequest = Effect.fn("TestGateway.runWsRequest")(function* (input: {
    readonly leaseToken: string;
    readonly channelId: string;
    readonly method: "GET" | "POST";
    readonly path: "/v1/responses" | "/v1/chat/completions" | "/v1/models";
    readonly bodyText?: string;
    readonly fetchImpl: typeof globalThis.fetch;
  }) {
    const mock = yield* makeMockSocket();
    const fiber = yield* runFamilyGatewaySocket(mock.socket, {
      hostId: network.id,
      fetch: input.fetchImpl,
      dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
    }).pipe(Effect.provide(env), Effect.scoped, Effect.forkChild);

    const bodyBytes = Buffer.from(input.bodyText ?? "", "utf8");
    yield* mock.sendJson({
      type: "open",
      hostId: network.id,
      leaseToken: input.leaseToken,
      channelId: input.channelId,
      method: input.method,
      path: input.path,
      ...(input.method === "POST" ? { contentType: "application/json" } : {}),
      accept: "text/event-stream",
      totalBytes: bodyBytes.byteLength,
    });
    if (bodyBytes.byteLength > 0) {
      yield* mock.sendJson({ type: "chunk", data: bodyBytes.toString("base64") });
    }
    yield* mock.sendJson({ type: "end" });

    const frames: PavraFamilyGatewayWsServerFrame[] = [];
    while (true) {
      const next = yield* mock.nextOut();
      if (next.kind === "close") break;
      frames.push(next.frame);
    }
    yield* Fiber.await(fiber);
    return frames;
  });

  return { env, network, family, gateway, joinMember, callCatalog, runWsRequest };
});

describe("PavraFamilyGateway coordinator HTTP catalog and WS proxy", () => {
  it.effect(
    "enforces DPoP binding, single-use replay rejection, active device checks, and admin key preservation",
    () =>
      Effect.gen(function* () {
        const h = yield* makeGatewayHarness("coordinator");
        const alice = yield* h.joinMember("Alice");
        const bob = yield* h.joinMember("Bob");

        // Create channel allowed only for Alice.
        const created = yield* h.gateway.admin({
          action: "upsert",
          name: "Spark OpenAI",
          protocol: "openai-responses",
          upstreamBaseUrl: "https://api.openai.com/v1",
          apiKey: SECRET_API_KEY,
          models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: [alice.memberId],
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        expect(created.channels).toHaveLength(1);
        const channel = created.channels[0]!;
        expect(channel.hasApiKey).toBe(true);
        expect(channel.apiKeyHint).toBe("sk-…7654");
        expect(JSON.stringify(created)).not.toContain(SECRET_API_KEY);

        // Edit without apiKey preserves stored apiKey.
        const edited = yield* h.gateway.admin({
          action: "upsert",
          id: channel.id,
          name: "Spark OpenAI Pro",
          protocol: "openai-responses",
          upstreamBaseUrl: "https://api.openai.com/v1",
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: [alice.memberId],
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        expect(edited.channels[0]!.name).toBe("Spark OpenAI Pro");
        expect(edited.channels[0]!.hasApiKey).toBe(true);
        expect(edited.channels[0]!.apiKeyHint).toBe("sk-…7654");

        // Alice receives authorized channel + lease.
        const aliceCatalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        expect(aliceCatalog.status).toBe(200);
        const payload = aliceCatalog.json as PavraFamilyGatewayCatalogResponse;
        expect(payload.coordinatorName).toBe("Spark");
        expect(payload.channels).toHaveLength(1);
        expect(payload.channels[0]!.id).toBe(channel.id);
        expect(payload.lease.token.startsWith("pfgw_")).toBe(true);
        expect(JSON.stringify(payload)).not.toContain(SECRET_API_KEY);
        expect(JSON.stringify(payload)).not.toContain("api.openai.com");

        // Replaying the exact same DPoP proof is rejected with 401.
        const replay = yield* h.callCatalog({
          key: alice.key,
          deviceId: alice.deviceId,
          proofOverride: aliceCatalog.proof,
        });
        expect(replay.status).toBe(401);

        // Bob is active but not allowed on this channel -> empty catalog.
        const bobCatalog = yield* h.callCatalog({ key: bob.key, deviceId: bob.deviceId });
        expect(bobCatalog.status).toBe(200);
        expect((bobCatalog.json as PavraFamilyGatewayCatalogResponse).channels).toEqual([]);

        // Origin / Cookie / Authorization headers are rejected.
        const withOrigin = yield* h.callCatalog({
          key: alice.key,
          deviceId: alice.deviceId,
          extraHeaders: { origin: "https://evil.example" },
        });
        expect(withOrigin.status).toBe(403);
        const withAuth = yield* h.callCatalog({
          key: alice.key,
          deviceId: alice.deviceId,
          extraHeaders: { authorization: "Bearer bad" },
        });
        expect(withAuth.status).toBe(401);

        // Revoked device is immediately denied catalog access.
        yield* h.family.admin({
          action: "revokeDevice",
          memberId: alice.memberId,
          deviceId: alice.deviceId,
        });
        const afterRevoke = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        expect(afterRevoke.status).toBe(403);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "streams upstream SSE chunks, enforces model allowlist, RPM/daily limits, instant revocation, and hides secrets on failure",
    () =>
      Effect.gen(function* () {
        const h = yield* makeGatewayHarness("coordinator");
        const alice = yield* h.joinMember("Alice");

        const created = yield* h.gateway.admin({
          action: "upsert",
          name: "Family OpenAI",
          protocol: "openai-responses",
          upstreamBaseUrl: "https://api.openai.com/v1",
          apiKey: SECRET_API_KEY,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 2,
          dailyRequestLimit: 3,
          enabled: true,
        });
        const channelId = created.channels[0]!.id;
        const catalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const leaseToken = (catalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

        const observedCalls: Array<{
          readonly url: string;
          readonly authHeader: string | null;
          readonly body: string;
        }> = [];
        const streamingFetch: typeof globalThis.fetch = async (input, init) => {
          const headers = new Headers(init?.headers);
          observedCalls.push({
            url: String(input),
            authHeader: headers.get("authorization"),
            body: init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "",
          });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-request-id": "req_123",
              "set-cookie": "should-be-stripped=1",
            },
          });
        };

        // 1. Authorized streaming POST /v1/responses succeeds with real API key injected and allowlisted headers only.
        const frames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
          fetchImpl: streamingFetch,
        });
        expect(observedCalls).toHaveLength(1);
        expect(observedCalls[0]!.url).toBe("https://api.openai.com/v1/responses");
        expect(observedCalls[0]!.authHeader).toBe(`Bearer ${SECRET_API_KEY}`);
        expect(frames[0]).toEqual({
          type: "response",
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "req_123" },
        });
        const chunks = frames
          .filter(
            (f): f is Extract<PavraFamilyGatewayWsServerFrame, { type: "chunk" }> =>
              f.type === "chunk",
          )
          .map((f) => Buffer.from(f.data, "base64").toString("utf8"))
          .join("");
        expect(chunks).toBe("data: hello\n\ndata: [DONE]\n\n");
        expect(frames.at(-1)).toEqual({ type: "end" });

        // 2. Unauthorized model rejected with denied / 403 before hitting upstream.
        const deniedModel = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "o3-pro", input: "hi" }),
          fetchImpl: streamingFetch,
        });
        expect(deniedModel).toEqual([
          {
            type: "error",
            code: "denied",
            status: 403,
            message: "Gateway request is not permitted.",
          },
        ]);
        expect(observedCalls).toHaveLength(1);

        // 3. Missing model rejected with denied / 403.
        const missingModel = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ input: "hi" }),
          fetchImpl: streamingFetch,
        });
        expect(missingModel[0]).toMatchObject({ type: "error", code: "denied", status: 403 });

        // 4. Upstream error never leaks apiKey or upstreamBaseUrl.
        const upstreamFailFrames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "fail" }),
          fetchImpl: async () => {
            throw new Error(`connect failed to https://api.openai.com/v1 with ${SECRET_API_KEY}`);
          },
        });
        expect(upstreamFailFrames[0]).toMatchObject({
          type: "error",
          code: "unavailable",
          status: 502,
        });
        expect(JSON.stringify(upstreamFailFrames)).not.toContain(SECRET_API_KEY);
        expect(JSON.stringify(upstreamFailFrames)).not.toContain("api.openai.com");

        // 5. RPM limit (2/min) blocks 3rd request in same minute with limit / 429.
        const rpmLimited = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "3rd" }),
          fetchImpl: streamingFetch,
        });
        expect(rpmLimited[0]).toMatchObject({ type: "error", code: "limit", status: 429 });

        // 6. Advance clock 61s -> RPM resets, 3rd daily request succeeds, 4th hits dailyRequestLimit (3).
        yield* TestClock.adjust("61 seconds");
        const thirdOk = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "3rd-daily" }),
          fetchImpl: streamingFetch,
        });
        expect(thirdOk.at(-1)).toEqual({ type: "end" });

        yield* TestClock.adjust("61 seconds");
        const dailyLimited = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "4th-daily" }),
          fetchImpl: streamingFetch,
        });
        expect(dailyLimited[0]).toMatchObject({ type: "error", code: "limit", status: 429 });

        // Usage ledger recorded 3 requests for Alice + gpt-5.4.
        const adminState = yield* h.gateway.admin({ action: "list" });
        expect(adminState.usage).toHaveLength(1);
        expect(adminState.usage[0]).toMatchObject({
          channelId,
          memberId: alice.memberId,
          model: "gpt-5.4",
          requestsToday: 3,
          requestsTotal: 3,
        });

        // 7. Instant revocation mid-lease rejects immediately even before lease TTL expires.
        yield* h.family.admin({
          action: "revokeMember",
          memberId: alice.memberId,
        });
        const afterRevoke = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "GET",
          path: "/v1/models",
          fetchImpl: streamingFetch,
        });
        expect(afterRevoke[0]).toMatchObject({ type: "error", code: "revoked", status: 403 });
      }).pipe(Effect.scoped),
  );

  it.effect("aborts upstream OpenAI fetch immediately when client WS disconnects mid-stream", () =>
    Effect.gen(function* () {
      const h = yield* makeGatewayHarness("coordinator");
      const alice = yield* h.joinMember("Alice");
      const created = yield* h.gateway.admin({
        action: "upsert",
        name: "Abort Test",
        protocol: "openai-responses",
        upstreamBaseUrl: "https://api.openai.com/v1",
        apiKey: SECRET_API_KEY,
        models: [{ id: "gpt-5.4" }],
        defaultModel: "gpt-5.4",
        allowedMemberIds: "all",
        rpmLimit: 30,
        dailyRequestLimit: 100,
        enabled: true,
      });
      const channelId = created.channels[0]!.id;
      const catalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
      const leaseToken = (catalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

      const upstreamStarted = yield* Deferred.make<void>();
      const upstreamAborted = yield* Deferred.make<void>();
      const stallingFetch: typeof globalThis.fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          Deferred.doneUnsafe(upstreamStarted, Exit.void);
          init?.signal?.addEventListener(
            "abort",
            () => {
              Deferred.doneUnsafe(upstreamAborted, Exit.void);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });

      const mock = yield* makeMockSocket();
      const fiber = yield* runFamilyGatewaySocket(mock.socket, {
        hostId: h.network.id,
        fetch: stallingFetch,
        dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
      }).pipe(Effect.provide(h.env), Effect.scoped, Effect.forkChild);

      const body = Buffer.from(JSON.stringify({ model: "gpt-5.4", input: "stream" }), "utf8");
      yield* mock.sendJson({
        type: "open",
        hostId: h.network.id,
        leaseToken,
        channelId,
        method: "POST",
        path: "/v1/responses",
        contentType: "application/json",
        totalBytes: body.byteLength,
      });
      yield* mock.sendJson({ type: "chunk", data: body.toString("base64") });
      yield* mock.sendJson({ type: "end" });

      yield* Deferred.await(upstreamStarted);
      yield* mock.closeInbound();
      yield* Deferred.await(upstreamAborted);
      yield* Fiber.await(fiber);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects disallowed paths and immediately aborts in-flight streams when a device is revoked mid-stream",
    () =>
      Effect.gen(function* () {
        const h = yield* makeGatewayHarness("coordinator");
        const alice = yield* h.joinMember("Alice");
        const created = yield* h.gateway.admin({
          action: "upsert",
          name: "Midstream Revoke Test",
          protocol: "openai-responses",
          upstreamBaseUrl: "https://api.openai.com/v1",
          apiKey: SECRET_API_KEY,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        const channelId = created.channels[0]!.id;
        const catalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const leaseToken = (catalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

        // Disallowed path (/v1/files) is rejected on open frame without touching upstream.
        let upstreamCalled = false;
        const badPathMock = yield* makeMockSocket();
        const badPathFiber = yield* runFamilyGatewaySocket(badPathMock.socket, {
          hostId: h.network.id,
          fetch: async () => {
            upstreamCalled = true;
            return new Response("ok");
          },
          dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
        }).pipe(Effect.provide(h.env), Effect.scoped, Effect.forkChild);

        yield* badPathMock.sendJson({
          type: "open",
          hostId: h.network.id,
          leaseToken,
          channelId,
          method: "GET",
          path: "/v1/files",
          totalBytes: 0,
        });
        const badPathOut = yield* badPathMock.nextOut();
        expect(badPathOut).toEqual({
          kind: "frame",
          frame: {
            type: "error",
            code: "invalid",
            status: 400,
            message: "Gateway open frame is required.",
          },
        });
        expect(upstreamCalled).toBe(false);
        yield* Fiber.await(badPathFiber);

        // Mid-stream device revocation aborts the active upstream fetch and emits revoked error frame.
        const upstreamStarted = yield* Deferred.make<void>();
        const upstreamAborted = yield* Deferred.make<void>();
        const stallingFetch: typeof globalThis.fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            Deferred.doneUnsafe(upstreamStarted, Exit.void);
            init?.signal?.addEventListener(
              "abort",
              () => {
                Deferred.doneUnsafe(upstreamAborted, Exit.void);
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });

        const mock = yield* makeMockSocket();
        const fiber = yield* runFamilyGatewaySocket(mock.socket, {
          hostId: h.network.id,
          fetch: stallingFetch,
          dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
        }).pipe(Effect.provide(h.env), Effect.scoped, Effect.forkChild);

        const body = Buffer.from(JSON.stringify({ model: "gpt-5.4", input: "stream" }), "utf8");
        yield* mock.sendJson({
          type: "open",
          hostId: h.network.id,
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          contentType: "application/json",
          totalBytes: body.byteLength,
        });
        yield* mock.sendJson({ type: "chunk", data: body.toString("base64") });
        yield* mock.sendJson({ type: "end" });

        yield* Deferred.await(upstreamStarted);
        yield* h.family.admin({
          action: "revokeDevice",
          memberId: alice.memberId,
          deviceId: alice.deviceId,
        });
        yield* Deferred.await(upstreamAborted);
        const firstOut = yield* mock.nextOut();
        expect(firstOut).toEqual({
          kind: "frame",
          frame: {
            type: "error",
            code: "revoked",
            status: 403,
            message: "Family access has been revoked.",
          },
        });
        yield* Fiber.await(fiber);
      }).pipe(Effect.scoped),
  );
});
