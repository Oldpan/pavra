// oxlint-disable effecttsgo/node-builtin-import -- Real local HTTPS + CONNECT proxy tests bind ephemeral loopback sockets and inspect secrets/usage files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  type PavraFamilyGatewayCatalogResponse,
  type PavraFamilyGatewayWsServerFrame,
  pavraFamilyGatewayProofInput,
} from "@t3tools/contracts/pavraFamilyGateway";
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
import { fetch as undiciFetch } from "undici";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import { familyGatewayStorePath, familyGatewayUsageStorePath } from "./PavraFamilyGatewayStore.ts";
import * as FamilyGatewayHttp from "./familyGatewayHttp.ts";
import {
  createPinnedDnsLookup,
  createPinnedHttpsDispatcher,
  runFamilyGatewaySocket,
  sanitizeGatewayPostBody,
  shouldUseExplicitEnvProxy,
} from "./familyGatewayWs.ts";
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

async function generateSelfSignedCertForHost(hostname: string) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-tls-"));
  const keyPath = NodePath.join(dir, "server.key");
  const certPath = NodePath.join(dir, "server.crt");
  const res = NodeChildProcess.spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    await NodeFSP.rm(dir, { recursive: true, force: true });
    throw new Error(`openssl failed: ${res.stderr}`);
  }
  const [key, cert] = await Promise.all([
    NodeFSP.readFile(keyPath, "utf8"),
    NodeFSP.readFile(certPath, "utf8"),
  ]);
  await NodeFSP.rm(dir, { recursive: true, force: true });
  return { key, cert };
}

const makeGatewayHarness = Effect.fn("TestGateway.makeHarness")(function* (
  role: "coordinator" | "member" = "coordinator",
  options?: { readonly useLiveClock?: boolean },
) {
  if (options?.useLiveClock !== true) {
    yield* TestClock.setTime(START_MS);
  }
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
  const config = Context.get(env, ServerConfig.ServerConfig);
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
    readonly method: string;
    readonly path: string;
    readonly contentType?: string;
    readonly bodyText?: string;
    readonly fetchImpl?: typeof globalThis.fetch;
    readonly proxyEnv?: Readonly<Record<string, string | undefined>>;
    readonly tlsCa?: string | Buffer;
  }) {
    const mock = yield* makeMockSocket();
    const fiber = yield* runFamilyGatewaySocket(mock.socket, {
      hostId: network.id,
      ...(input.fetchImpl !== undefined ? { fetch: input.fetchImpl } : {}),
      ...(input.proxyEnv !== undefined ? { env: input.proxyEnv } : {}),
      ...(input.tlsCa !== undefined ? { tlsCa: input.tlsCa } : {}),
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
      ...(input.method === "POST" ? { contentType: input.contentType ?? "application/json" } : {}),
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

  return { env, config, network, family, gateway, joinMember, callCatalog, runWsRequest };
});

describe("PavraFamilyGateway coordinator HTTP catalog and WS proxy", () => {
  it.effect(
    "enforces DPoP binding, single-use replay rejection, active device checks, 60m lease TTL, and admin key preservation",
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
        expect(channel.apiKeyHint).toBe("••••7654");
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
        expect(edited.channels[0]!.apiKeyHint).toBe("••••7654");

        // Alice receives authorized channel + 60-minute RAM lease.
        const aliceCatalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        expect(aliceCatalog.status).toBe(200);
        const payload = aliceCatalog.json as PavraFamilyGatewayCatalogResponse;
        expect(payload.coordinatorName).toBe("Spark");
        expect(payload.channels).toHaveLength(1);
        expect(payload.channels[0]!.id).toBe(channel.id);
        expect(payload.lease.token.startsWith("pfgw_")).toBe(true);
        expect(Date.parse(payload.lease.expiresAt) - START_MS).toBe(
          PavraFamilyGateway.PAVRA_FAMILY_GATEWAY_LEASE_TTL_MS,
        );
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
    "binds methods to paths, synthesizes GET /v1/models locally, supports /v1/responses/compact, sanitizes POST bodies & 401/403 responses, and decouples usage from secrets file",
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
          models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 10,
          dailyRequestLimit: 20,
          enabled: true,
        });
        const channelId = created.channels[0]!.id;
        const secretsFilePath = familyGatewayStorePath(h.config.secretsDir);
        const secretsStatBefore = yield* Effect.promise(() => NodeFSP.lstat(secretsFilePath));

        const catalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const leaseToken = (catalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

        const observedCalls: Array<{
          readonly url: string;
          readonly authHeader: string | null;
          readonly contentType: string | null;
          readonly body: string;
        }> = [];
        const streamingFetch: typeof globalThis.fetch = async (input, init) => {
          const headers = new Headers(init?.headers);
          observedCalls.push({
            url: String(input),
            authHeader: headers.get("authorization"),
            contentType: headers.get("content-type"),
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

        // 1. GET /v1/models synthesizes local OpenAI list strictly from allowlist and NEVER calls upstream.
        const modelsFrames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "GET",
          path: "/v1/models",
          fetchImpl: async () => {
            throw new Error("GET /v1/models must never touch upstream");
          },
        });
        expect(modelsFrames[0]).toEqual({
          type: "response",
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
        const modelsBody = JSON.parse(
          modelsFrames
            .filter(
              (f): f is Extract<PavraFamilyGatewayWsServerFrame, { type: "chunk" }> =>
                f.type === "chunk",
            )
            .map((f) => Buffer.from(f.data, "base64").toString("utf8"))
            .join(""),
        );
        expect(modelsBody).toEqual({
          object: "list",
          data: [
            { id: "gpt-5.4", object: "model", created: 0, owned_by: "pavra-family" },
            { id: "gpt-5.4-mini", object: "model", created: 0, owned_by: "pavra-family" },
          ],
        });
        expect(observedCalls).toHaveLength(0);

        // 2. Disallowed (method, path) combinations and removed /v1/chat/completions return 403 denied.
        for (const bad of [
          { method: "GET", path: "/v1/responses" },
          { method: "GET", path: "/v1/responses/compact" },
          { method: "POST", path: "/v1/models" },
          { method: "POST", path: "/v1/chat/completions" },
          { method: "GET", path: "/v1/chat/completions" },
          { method: "GET", path: "/v1/files" },
        ]) {
          const deniedFrames = yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: bad.method,
            path: bad.path,
            ...(bad.method === "POST"
              ? { bodyText: JSON.stringify({ model: "gpt-5.4", input: "x" }) }
              : {}),
            fetchImpl: streamingFetch,
          });
          expect(deniedFrames[0], `${bad.method} ${bad.path}`).toEqual({
            type: "error",
            code: "denied",
            status: 403,
            message: "Gateway request is not permitted.",
          });
        }
        expect(observedCalls).toHaveLength(0);

        // 3. POST /v1/responses forces store:false, re-serializes JSON, forces content-type:application/json, and allows Codex tools + safe service_tier.
        const frames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          contentType: "text/plain; charset=utf-8",
          bodyText: JSON.stringify({
            model: "gpt-5.4",
            store: true,
            service_tier: "auto",
            tools: [
              { type: "function", name: "read_file" },
              { type: "namespace", name: "ns", tools: [{ type: "custom", name: "c1" }] },
              { type: "web_search" },
              { type: "web_search_preview" },
              { type: "web_search_preview_2025_03_11" },
            ],
            input: "hi",
          }),
          fetchImpl: streamingFetch,
        });
        expect(observedCalls).toHaveLength(1);
        expect(observedCalls[0]!.url).toBe("https://api.openai.com/v1/responses");
        expect(observedCalls[0]!.authHeader).toBe(`Bearer ${SECRET_API_KEY}`);
        expect(observedCalls[0]!.contentType).toBe("application/json");
        expect(JSON.parse(observedCalls[0]!.body)).toMatchObject({
          model: "gpt-5.4",
          store: false,
          service_tier: "auto",
          input: "hi",
        });
        expect(frames[0]).toEqual({
          type: "response",
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "req_123" },
        });
        expect(frames.at(-1)).toEqual({ type: "end" });

        // 4. POST /v1/responses/compact works with identical model allowlist + body sanitization.
        const compactFrames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses/compact",
          bodyText: JSON.stringify({ model: "gpt-5.4-mini", store: true, input: [] }),
          fetchImpl: streamingFetch,
        });
        expect(compactFrames.at(-1)).toEqual({ type: "end" });
        expect(observedCalls[1]!.url).toBe("https://api.openai.com/v1/responses/compact");
        expect(JSON.parse(observedCalls[1]!.body)).toEqual({
          model: "gpt-5.4-mini",
          store: false,
          input: [],
        });

        // 5. Disallowed top-level fields, priority service_tier, and hosted owner-resource tools are rejected with 403 denied.
        const disallowedBodies = [
          { model: "gpt-5.4", previous_response_id: "resp_owner_1", input: "hi" },
          { model: "gpt-5.4", conversation: "conv_owner_1", input: "hi" },
          { model: "gpt-5.4", prompt: { id: "pmpt_owner_1" }, input: "hi" },
          { model: "gpt-5.4", background: true, input: "hi" },
          { model: "gpt-5.4", service_tier: "priority", input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "file_search" }], input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "code_interpreter" }], input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "mcp", server_url: "https://x" }], input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "image_generation" }], input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "computer_use_preview" }], input: "hi" },
          { model: "gpt-5.4", tools: [{ type: "unknown_hosted_tool" }], input: "hi" },
          {
            model: "gpt-5.4",
            tools: [{ type: "namespace", name: "ns", tools: [{ type: "file_search" }] }],
            input: "hi",
          },
          { model: "o3-pro", input: "hi" },
          { input: "missing model" },
        ];
        for (const payloadObj of disallowedBodies) {
          const rejected = yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify(payloadObj),
            fetchImpl: streamingFetch,
          });
          expect(rejected[0], JSON.stringify(payloadObj)).toEqual({
            type: "error",
            code: "denied",
            status: 403,
            message: "Gateway request is not permitted.",
          });
        }
        expect(observedCalls).toHaveLength(2);

        // 6. Upstream 401/403 bodies are replaced with safe generic JSON error and never echo upstream key prefixes.
        for (const status of [401, 403] as const) {
          const authErrFrames = yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "auth-err" }),
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  error: {
                    message: `Incorrect API key provided: sk-proj-leaked-prefix***7654`,
                    type: "invalid_request_error",
                  },
                }),
                { status, headers: { "content-type": "application/json" } },
              ),
          });
          expect(authErrFrames[0]).toEqual({
            type: "response",
            status,
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          });
          const errBody = authErrFrames
            .filter(
              (f): f is Extract<PavraFamilyGatewayWsServerFrame, { type: "chunk" }> =>
                f.type === "chunk",
            )
            .map((f) => Buffer.from(f.data, "base64").toString("utf8"))
            .join("");
          expect(JSON.parse(errBody)).toEqual({
            error: {
              message: "Upstream provider authentication failed.",
              type: "gateway_error",
            },
          });
          expect(errBody).not.toContain("sk-proj-leaked-prefix");
          expect(authErrFrames.at(-1)).toEqual({ type: "end" });
        }

        // 7. POST requests must NOT rewrite secretsDir/pavra-family-gateway.json; usage flushes to stateDir/pavra-family-gateway-usage.json.
        const secretsStatAfter = yield* Effect.promise(() => NodeFSP.lstat(secretsFilePath));
        expect(secretsStatAfter.ino).toBe(secretsStatBefore.ino);
        expect(secretsStatAfter.mtimeMs).toBe(secretsStatBefore.mtimeMs);

        const adminState = yield* h.gateway.admin({ action: "list" });
        expect(adminState.usage).toHaveLength(2);
        const gpt54Usage = adminState.usage.find((row) => row.model === "gpt-5.4");
        expect(gpt54Usage).toMatchObject({ requestsToday: 3, requestsTotal: 3 });

        // Debounced flush writes usage to stateDir/pavra-family-gateway-usage.json after 5s.
        yield* TestClock.adjust("5 seconds");
        const usagePath = familyGatewayUsageStorePath(h.config.stateDir);
        yield* Effect.promise(() =>
          expect
            .poll(() => NodeFSP.readFile(usagePath, "utf8").catch(() => null), { timeout: 2_000 })
            .not.toBeNull(),
        );
        const usageFileRaw = yield* Effect.promise(() => NodeFSP.readFile(usagePath, "utf8"));
        expect(usageFileRaw).toContain("gpt-5.4");
        expect(usageFileRaw).not.toContain(SECRET_API_KEY);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "authenticates open frame BEFORE reading body chunks, enforces 12-stream cap without charging usage, and enforces RPM/daily limits + 60m lease expiry",
    () =>
      Effect.gen(function* () {
        const h = yield* makeGatewayHarness("coordinator");
        const alice = yield* h.joinMember("Alice");

        const created = yield* h.gateway.admin({
          action: "upsert",
          name: "Cap & Limits",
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

        // 1. Unauthorized caller is rejected immediately after `open` WITHOUT ever sending chunk/end!
        const badAuthMock = yield* makeMockSocket();
        const badAuthFiber = yield* runFamilyGatewaySocket(badAuthMock.socket, {
          hostId: h.network.id,
          fetch: async () => {
            throw new Error("must not call upstream");
          },
          dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
        }).pipe(Effect.provide(h.env), Effect.scoped, Effect.forkChild);

        yield* badAuthMock.sendJson({
          type: "open",
          hostId: h.network.id,
          leaseToken: "pfgw_invalid_lease_token",
          channelId,
          method: "POST",
          path: "/v1/responses",
          contentType: "application/json",
          totalBytes: 1024 * 1024,
        });
        const immediateErr = yield* badAuthMock.nextOut();
        expect(immediateErr).toEqual({
          kind: "frame",
          frame: {
            type: "error",
            code: "denied",
            status: 403,
            message: "Gateway request is not permitted.",
          },
        });
        const immediateClose = yield* badAuthMock.nextOut();
        expect(immediateClose).toMatchObject({ kind: "close", code: 1008 });
        yield* Fiber.await(badAuthFiber);

        // 2. Total concurrent stream budget is capped at 12 (< 32 relay family cap) and 4 per member.
        const heldSlots: Array<PavraFamilyGateway.GatewayStreamSlot> = [];
        const membersToFill =
          PavraFamilyGateway.PAVRA_FAMILY_GATEWAY_MAX_TOTAL_STREAMS /
          PavraFamilyGateway.PAVRA_FAMILY_GATEWAY_MAX_CONCURRENT_STREAMS_PER_MEMBER;
        for (let m = 0; m < membersToFill; m += 1) {
          for (
            let s = 0;
            s < PavraFamilyGateway.PAVRA_FAMILY_GATEWAY_MAX_CONCURRENT_STREAMS_PER_MEMBER;
            s += 1
          ) {
            const slot = h.gateway.acquireStreamSlot({
              memberId: `member-${m}`,
              deviceId: `device-${m}`,
              onRevoked: () => undefined,
            });
            expect(slot).not.toBeNull();
            heldSlots.push(slot!);
          }
          // 5th slot for same member is rejected even if global slots remain.
          expect(
            h.gateway.acquireStreamSlot({
              memberId: `member-${m}`,
              deviceId: `device-${m}`,
              onRevoked: () => undefined,
            }),
          ).toBeNull();
        }
        expect(heldSlots).toHaveLength(PavraFamilyGateway.PAVRA_FAMILY_GATEWAY_MAX_TOTAL_STREAMS);
        // 13th global stream (even for a 4th member, Alice!) is rejected with 429 and records zero usage!
        const cappedFrames = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "capped" }),
          fetchImpl: async () => new Response("ok"),
        });
        expect(cappedFrames[0]).toMatchObject({ type: "error", code: "limit", status: 429 });
        expect((yield* h.gateway.admin({ action: "list" })).usage).toEqual([]);

        for (const slot of heldSlots) h.gateway.releaseStreamSlot(slot);

        // 3. RPM (2/min) & daily (3/day) limits enforced cleanly.
        const okFetch: typeof globalThis.fetch = async () =>
          new Response("data: [DONE]\n\n", {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        expect(
          (yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "1" }),
            fetchImpl: okFetch,
          })).at(-1),
        ).toEqual({ type: "end" });
        expect(
          (yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "2" }),
            fetchImpl: okFetch,
          })).at(-1),
        ).toEqual({ type: "end" });
        expect(
          (yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "3-rpm" }),
            fetchImpl: okFetch,
          }))[0],
        ).toMatchObject({ type: "error", code: "limit", status: 429 });

        yield* TestClock.adjust("61 seconds");
        expect(
          (yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "3-daily" }),
            fetchImpl: okFetch,
          })).at(-1),
        ).toEqual({ type: "end" });

        yield* TestClock.adjust("61 seconds");
        expect(
          (yield* h.runWsRequest({
            leaseToken,
            channelId,
            method: "POST",
            path: "/v1/responses",
            bodyText: JSON.stringify({ model: "gpt-5.4", input: "4-daily" }),
            fetchImpl: okFetch,
          }))[0],
        ).toMatchObject({ type: "error", code: "limit", status: 429 });

        // 4. Lease remains valid at 55m, expires at 60m.
        yield* TestClock.adjust("53 minutes");
        const modelsBeforeExpiry = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "GET",
          path: "/v1/models",
          fetchImpl: okFetch,
        });
        // Daily limit hit on GET /v1/models confirms lease is still valid (not expired) at 55m.
        expect(modelsBeforeExpiry[0]).toMatchObject({ type: "error", code: "limit", status: 429 });

        yield* TestClock.adjust("6 minutes");
        const afterExpiry = yield* h.runWsRequest({
          leaseToken,
          channelId,
          method: "GET",
          path: "/v1/models",
          fetchImpl: okFetch,
        });
        expect(afterExpiry[0]).toMatchObject({ type: "error", code: "expired", status: 401 });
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
    "immediately aborts requests when a device is revoked between open and body end or mid-stream",
    () =>
      Effect.gen(function* () {
        const h = yield* makeGatewayHarness("coordinator");
        const alice = yield* h.joinMember("Alice");
        const bob = yield* h.joinMember("Bob");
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
        const aliceCatalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const aliceLease = (aliceCatalog.json as PavraFamilyGatewayCatalogResponse).lease.token;
        const bobCatalog = yield* h.callCatalog({ key: bob.key, deviceId: bob.deviceId });
        const bobLease = (bobCatalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

        // 1. Revocation arriving between `open` auth and `end` aborts before upstream is ever called.
        let upstreamCalledForBob = false;
        const bobMock = yield* makeMockSocket();
        const bobFiber = yield* runFamilyGatewaySocket(bobMock.socket, {
          hostId: h.network.id,
          fetch: async () => {
            upstreamCalledForBob = true;
            return new Response("ok");
          },
          dnsLookup: async () => [{ address: "104.18.7.192", family: 4 }],
        }).pipe(Effect.provide(h.env), Effect.scoped, Effect.forkChild);

        const bobBody = Buffer.from(JSON.stringify({ model: "gpt-5.4", input: "bob" }), "utf8");
        yield* bobMock.sendJson({
          type: "open",
          hostId: h.network.id,
          leaseToken: bobLease,
          channelId,
          method: "POST",
          path: "/v1/responses",
          contentType: "application/json",
          totalBytes: bobBody.byteLength,
        });
        yield* Effect.yieldNow;
        yield* h.family.admin({
          action: "revokeDevice",
          memberId: bob.memberId,
          deviceId: bob.deviceId,
        });
        yield* bobMock.sendJson({ type: "chunk", data: bobBody.toString("base64") });
        yield* bobMock.sendJson({ type: "end" });
        const bobOut = yield* bobMock.nextOut();
        expect(bobOut).toEqual({
          kind: "frame",
          frame: {
            type: "error",
            code: "revoked",
            status: 403,
            message: "Family access has been revoked.",
          },
        });
        expect(upstreamCalledForBob).toBe(false);
        yield* Fiber.await(bobFiber);

        // 2. Mid-stream device revocation aborts the active upstream fetch and emits revoked error frame.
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
          leaseToken: aliceLease,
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

  it.live(
    "verifies real HTTPS TLS SNI, certificate validation, pinned DNS lookup ({ all: true } and single), and EnvHttpProxyAgent CONNECT tunneling",
    () =>
      Effect.gen(function* () {
        const targetHost = "api.gateway.test";
        const { key, cert } = yield* Effect.promise(() =>
          generateSelfSignedCertForHost(targetHost),
        );

        let observedSni: string | undefined;
        let observedBody = "";
        let observedContentType: string | undefined;
        const httpsServer = NodeHttps.createServer({ key, cert }, (req, res) => {
          observedSni = (req.socket as { servername?: string }).servername;
          observedContentType = req.headers["content-type"];
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            observedBody = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, sni: observedSni }));
          });
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", () => resolve())),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  httpsServer.close(() => resolve());
                  httpsServer.closeAllConnections();
                }),
            ),
        );
        const httpsPort = (httpsServer.address() as { port: number }).port;

        // 1. Verify pinned lookup callback handles both `{ all: true }` and single-address callers.
        const pinnedLookup = createPinnedDnsLookup([
          { address: "127.0.0.1", family: 4 },
          { address: "198.18.0.5", family: 4 },
        ]);
        const allResult = yield* Effect.promise(
          () =>
            new Promise<unknown>((resolve, reject) =>
              pinnedLookup(targetHost, { all: true }, (err, addresses) =>
                err ? reject(err) : resolve(addresses),
              ),
            ),
        );
        expect(allResult).toEqual([
          { address: "127.0.0.1", family: 4 },
          { address: "198.18.0.5", family: 4 },
        ]);
        const singleResult = yield* Effect.promise(
          () =>
            new Promise<unknown>((resolve, reject) =>
              pinnedLookup(targetHost, undefined, (err, address, family) =>
                err ? reject(err) : resolve({ address, family }),
              ),
            ),
        );
        expect(singleResult).toEqual({ address: "127.0.0.1", family: 4 });

        // 2. Real undiciFetch + createPinnedHttpsDispatcher verifies SNI + CA cert + pinned lookup (`{ all: true }`).
        const dispatcher = createPinnedHttpsDispatcher([{ address: "127.0.0.1", family: 4 }], {
          ca: cert,
        });
        try {
          const okRes = yield* Effect.promise(() =>
            undiciFetch(`https://${targetHost}:${httpsPort}/v1/responses`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model: "gpt-5.4", store: false }),
              redirect: "error",
              dispatcher,
            }),
          );
          expect(okRes.status).toBe(200);
          expect(yield* Effect.promise(() => okRes.json())).toEqual({
            ok: true,
            sni: targetHost,
          });
          expect(observedSni).toBe(targetHost);

          // Wrong hostname against the same cert/IP MUST fail TLS verification.
          const wrongHostFailed = yield* Effect.promise(() =>
            undiciFetch(`https://wrong.gateway.test:${httpsPort}/v1/responses`, {
              method: "POST",
              body: "{}",
              redirect: "error",
              dispatcher,
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(wrongHostFailed).toBe(true);
        } finally {
          yield* Effect.promise(() => dispatcher.close());
        }

        // Untrusted cert (without test CA) MUST fail TLS verification.
        const untrustedDispatcher = createPinnedHttpsDispatcher([
          { address: "127.0.0.1", family: 4 },
        ]);
        try {
          const untrustedFailed = yield* Effect.promise(() =>
            undiciFetch(`https://${targetHost}:${httpsPort}/v1/responses`, {
              method: "POST",
              body: "{}",
              redirect: "error",
              dispatcher: untrustedDispatcher,
            }).then(
              () => false,
              () => true,
            ),
          );
          expect(untrustedFailed).toBe(true);
        } finally {
          yield* Effect.promise(() => untrustedDispatcher.close());
        }

        // 3. Explicit HTTP CONNECT proxy + EnvHttpProxyAgent + NO_PROXY handling end-to-end through runFamilyGatewaySocket.
        let observedConnectTarget: string | undefined;
        const proxyServer = NodeHttp.createServer((_req, res) => {
          res.writeHead(405);
          res.end();
        });
        proxyServer.on("connect", (req, clientSocket, head) => {
          observedConnectTarget = req.url;
          const upstreamSocket = NodeNet.connect(httpsPort, "127.0.0.1", () => {
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) upstreamSocket.write(head);
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
          });
          upstreamSocket.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upstreamSocket.destroy());
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve())),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  proxyServer.close(() => resolve());
                  proxyServer.closeAllConnections();
                }),
            ),
        );
        const proxyPort = (proxyServer.address() as { port: number }).port;
        const proxyUrl = `http://127.0.0.1:${proxyPort}`;

        expect(
          shouldUseExplicitEnvProxy(new URL(`https://${targetHost}/v1/responses`), {
            HTTPS_PROXY: proxyUrl,
          }),
        ).toBe(true);
        expect(
          shouldUseExplicitEnvProxy(new URL(`https://${targetHost}/v1/responses`), {
            HTTPS_PROXY: proxyUrl,
            NO_PROXY: targetHost,
          }),
        ).toBe(false);
        expect(
          shouldUseExplicitEnvProxy(new URL("https://93.184.216.34/v1/responses"), {
            HTTPS_PROXY: proxyUrl,
          }),
        ).toBe(false);

        const h = yield* makeGatewayHarness("coordinator", { useLiveClock: true });
        const alice = yield* h.joinMember("Alice");
        const created = yield* h.gateway.admin({
          action: "upsert",
          name: "Proxied HTTPS",
          protocol: "openai-responses",
          upstreamBaseUrl: `https://${targetHost}/v1`,
          apiKey: SECRET_API_KEY,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        const catalog = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const leaseToken = (catalog.json as PavraFamilyGatewayCatalogResponse).lease.token;

        const proxyFrames = yield* h.runWsRequest({
          leaseToken,
          channelId: created.channels[0]!.id,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", store: true, input: "via-proxy" }),
          proxyEnv: { HTTPS_PROXY: proxyUrl },
          tlsCa: cert,
        });
        expect(observedConnectTarget).toBe(`${targetHost}:443`);
        expect(observedContentType).toBe("application/json");
        expect(JSON.parse(observedBody)).toEqual({
          model: "gpt-5.4",
          store: false,
          input: "via-proxy",
        });
        expect(proxyFrames[0]).toMatchObject({ type: "response", status: 200 });
        expect(proxyFrames.at(-1)).toEqual({ type: "end" });

        // 4. Per-channel proxyUrl routes HTTPS CONNECT via ProxyAgent even with empty env or overriding a broken HTTPS_PROXY + NO_PROXY.
        observedConnectTarget = undefined;
        observedBody = "";
        const proxiedChannelRes = yield* h.gateway.admin({
          action: "upsert",
          name: "Per-Channel Proxy",
          protocol: "openai-responses",
          upstreamBaseUrl: `https://${targetHost}/v1`,
          proxyUrl: `${proxyUrl}/`,
          apiKey: SECRET_API_KEY,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        const perChannel = proxiedChannelRes.channels.find((c) => c.name === "Per-Channel Proxy")!;
        expect(perChannel.proxyUrl).toBe(proxyUrl);

        // Catalog must never expose proxyUrl to family devices.
        const catalogAfter = yield* h.callCatalog({ key: alice.key, deviceId: alice.deviceId });
        const catalogJson = catalogAfter.json as PavraFamilyGatewayCatalogResponse;
        expect(JSON.stringify(catalogJson)).not.toContain(proxyUrl);
        expect(catalogJson.channels.every((channel) => !("proxyUrl" in channel))).toBe(true);

        // Works with completely empty proxyEnv (like Spark systemd `env -i`).
        const perChannelFrames = yield* h.runWsRequest({
          leaseToken: catalogJson.lease.token,
          channelId: perChannel.id,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "per-channel-proxy-empty-env" }),
          proxyEnv: {},
          tlsCa: cert,
        });
        expect(observedConnectTarget).toBe(`${targetHost}:443`);
        expect(JSON.parse(observedBody)).toEqual({
          model: "gpt-5.4",
          store: false,
          input: "per-channel-proxy-empty-env",
        });
        expect(perChannelFrames[0]).toMatchObject({ type: "response", status: 200 });
        expect(perChannelFrames.at(-1)).toEqual({ type: "end" });

        // Overrides a broken host HTTPS_PROXY + NO_PROXY when channel proxyUrl is explicitly set.
        observedConnectTarget = undefined;
        const overrideFrames = yield* h.runWsRequest({
          leaseToken: catalogJson.lease.token,
          channelId: perChannel.id,
          method: "POST",
          path: "/v1/responses",
          bodyText: JSON.stringify({ model: "gpt-5.4", input: "per-channel-proxy-override" }),
          proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: targetHost },
          tlsCa: cert,
        });
        expect(observedConnectTarget).toBe(`${targetHost}:443`);
        expect(overrideFrames[0]).toMatchObject({ type: "response", status: 200 });
        expect(overrideFrames.at(-1)).toEqual({ type: "end" });

        // Editing without proxyUrl preserves it; setting proxyUrl: null clears it; non-loopback proxyUrl is rejected.
        const preserved = yield* h.gateway.admin({
          action: "upsert",
          id: perChannel.id,
          name: "Per-Channel Proxy Renamed",
          protocol: "openai-responses",
          upstreamBaseUrl: `https://${targetHost}/v1`,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        expect(preserved.channels.find((c) => c.id === perChannel.id)?.proxyUrl).toBe(proxyUrl);

        const cleared = yield* h.gateway.admin({
          action: "upsert",
          id: perChannel.id,
          name: "Per-Channel Proxy Renamed",
          protocol: "openai-responses",
          upstreamBaseUrl: `https://${targetHost}/v1`,
          proxyUrl: null,
          models: [{ id: "gpt-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 100,
          enabled: true,
        });
        expect(cleared.channels.find((c) => c.id === perChannel.id)?.proxyUrl).toBeNull();

        const rejectedProxy = yield* h.gateway
          .admin({
            action: "upsert",
            id: perChannel.id,
            name: "Bad Proxy",
            protocol: "openai-responses",
            upstreamBaseUrl: `https://${targetHost}/v1`,
            proxyUrl: "http://192.168.0.149:7893",
            models: [{ id: "gpt-5.4" }],
            defaultModel: "gpt-5.4",
            allowedMemberIds: "all",
            rpmLimit: 30,
            dailyRequestLimit: 100,
            enabled: true,
          })
          .pipe(Effect.exit);
        expect(Exit.isFailure(rejectedProxy)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it("sanitizes duplicate-key/whitespace JSON and rejects malformed bodies cleanly", () => {
    const ok = sanitizeGatewayPostBody(
      Buffer.from('  { "model": "gpt-5.4", "store": true, "input": "hello" }  ', "utf8"),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.model).toBe("gpt-5.4");
      expect(ok.bodyBytes.toString("utf8")).toBe(
        '{"model":"gpt-5.4","store":false,"input":"hello"}',
      );
    }

    const badJson = sanitizeGatewayPostBody(Buffer.from("{bad", "utf8"));
    expect(badJson).toMatchObject({ ok: false, code: "invalid", status: 400 });

    const arrayBody = sanitizeGatewayPostBody(Buffer.from("[]", "utf8"));
    expect(arrayBody).toMatchObject({ ok: false, code: "invalid", status: 400 });
  });
});
