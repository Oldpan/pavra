// oxlint-disable effecttsgo/node-builtin-import -- Full end-to-end loopback test runs real Noise NK relay, HTTP SSE server, isolated CODEX_HOME checks, and codex app-server smoke test.
// oxlint-disable effecttsgo/global-fetch-in-effect -- Tests raw HTTP fetch streaming against the loopback bridge listener.
// oxlint-disable effecttsgo/abort-controller-in-effect -- Tests client HTTP disconnect abort propagation across Noise NK.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as CodexClient from "effect-codex-app-server/client";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  PAVRA_FAMILY_PROVIDER_PREFIX,
  pavraFamilyProviderInstanceId,
} from "@t3tools/contracts/pavraFamilyGateway";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryHydration from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { codexAppServerArgs } from "../provider/codexLaunchArgs.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import * as PavraFamilyGatewayBridge from "./PavraFamilyGatewayBridge.ts";
import * as FamilyGatewayWs from "./familyGatewayWs.ts";
import type { PavraNetwork } from "./network.ts";
import { startPavraRelayHost } from "./relayHost.ts";

const OPEN = 1;
const DATA = 2;
const CLOSE = 3;

async function startLoopbackRelayServer(hostId: string) {
  const server = NodeHttp.createServer();
  const wss = new WebSocketServer({ server });
  let hostSocket: WsSocket | null = null;
  let nextChannelId = 1;
  const clients = new Map<number, WsSocket>();
  let resolveHostOnline: (() => void) | null = null;
  const hostOnline = new Promise<void>((resolve) => {
    resolveHostOnline = resolve;
  });

  wss.on("connection", (ws, req) => {
    const url = req.url ?? "";
    if (url === `/v1/host/${hostId}`) {
      hostSocket = ws;
      let handshaked = false;
      ws.send(Buffer.concat([Buffer.from([16]), NodeCrypto.randomBytes(32)]));
      ws.on("message", (frame: Buffer) => {
        if (!handshaked) {
          handshaked = true;
          ws.send(Buffer.from([18]));
          resolveHostOnline?.();
          return;
        }
        if (frame.length < 5) return;
        const opcode = frame[0];
        const channelId = frame.readUInt32BE(1);
        const client = clients.get(channelId);
        if (!client) return;
        if (opcode === DATA && client.readyState === client.OPEN) {
          client.send(frame.subarray(5));
        } else if (opcode === CLOSE) {
          clients.delete(channelId);
          client.close();
        }
      });
      ws.once("close", () => {
        hostSocket = null;
        for (const client of clients.values()) client.terminate();
        clients.clear();
      });
      return;
    }

    if (
      url === `/v1/connect/${hostId}` &&
      hostSocket &&
      hostSocket.readyState === hostSocket.OPEN
    ) {
      const channelId = nextChannelId++;
      clients.set(channelId, ws);
      const openFrame = Buffer.allocUnsafe(5);
      openFrame[0] = OPEN;
      openFrame.writeUInt32BE(channelId, 1);
      hostSocket.send(openFrame);

      ws.on("message", (data: Buffer) => {
        if (!hostSocket || hostSocket.readyState !== hostSocket.OPEN) return;
        const packet = Buffer.allocUnsafe(5 + data.length);
        packet[0] = DATA;
        packet.writeUInt32BE(channelId, 1);
        data.copy(packet, 5);
        hostSocket.send(packet);
      });
      ws.once("close", () => {
        clients.delete(channelId);
        if (hostSocket && hostSocket.readyState === hostSocket.OPEN) {
          const closeFrame = Buffer.allocUnsafe(5);
          closeFrame[0] = CLOSE;
          closeFrame.writeUInt32BE(channelId, 1);
          hostSocket.send(closeFrame);
        }
      });
      return;
    }

    ws.close(1008);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");

  return {
    port: address.port,
    relayUrl: `ws://127.0.0.1:${address.port}`,
    hostOnline,
    close: async () => {
      for (const client of clients.values()) client.terminate();
      hostSocket?.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function resolveCodexBinary(): string | null {
  const probe = NodeChildProcess.spawnSync("codex", ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return probe.status === 0 ? "codex" : null;
}

describe("PavraFamilyGatewayBridge end-to-end Noise NK streaming and ProviderInstanceRegistry overlay", () => {
  it.live(
    "streams SSE + compact + local /v1/models + backpressure end-to-end, enforces method/path bindings, signals needsResync on denied/expired, and aborts upstream on client disconnect",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-e2e-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const secretKey = new Uint8Array(32).fill(5);
        const publicKey = noisePublicKey(secretKey);
        const hostId = pavraHostId(publicKey);

        // 1. Start mock upstream OpenAI Responses SSE server (loopback opt-in).
        let upstreamReceivedAuth: string | undefined;
        const upstreamPathsSeen: string[] = [];
        let resolveSlowStarted: (() => void) | null = null;
        const slowStarted = new Promise<void>((resolve) => {
          resolveSlowStarted = resolve;
        });
        let resolveSlowAborted: (() => void) | null = null;
        const slowAborted = new Promise<void>((resolve) => {
          resolveSlowAborted = resolve;
        });

        const upstreamServer = NodeHttp.createServer((req, res) => {
          upstreamReceivedAuth = req.headers.authorization;
          upstreamPathsSeen.push(`${req.method} ${req.url}`);
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              readonly input?: string;
              readonly store?: boolean;
            };
            if (req.url === "/v1/responses/compact") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ compacted: true, store: parsed.store }));
              return;
            }
            if (parsed.input === "slow-abort") {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.flushHeaders();
              res.write("data: first-frame\n\n");
              resolveSlowStarted?.();
              res.once("close", () => {
                if (!res.writableEnded) {
                  resolveSlowAborted?.();
                }
              });
              return;
            }
            if (parsed.input === "big-backpressure") {
              res.writeHead(200, { "content-type": "application/octet-stream" });
              res.flushHeaders();
              const chunk = Buffer.alloc(64 * 1024, 0x42);
              for (let i = 0; i < 32; i += 1) {
                res.write(chunk);
              }
              res.end();
              return;
            }
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "openai-request-id": "req_e2e_42",
            });
            res.flushHeaders();
            res.write('event: response.output_text.delta\ndata: {"delta":"Hello "}\n\n');
            res.write('event: response.output_text.delta\ndata: {"delta":"Family!"}\n\n');
            res.end("data: [DONE]\n\n");
          });
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<void>((resolve) =>
                upstreamServer.listen(0, "127.0.0.1", () => resolve()),
              ),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  upstreamServer.close(() => resolve());
                  upstreamServer.closeAllConnections();
                }),
            ),
        );
        const upstreamPort = (upstreamServer.address() as { port: number }).port;

        // 2. Start in-process loopback relay server.
        const relay = yield* Effect.acquireRelease(
          Effect.promise(() => startLoopbackRelayServer(hostId)),
          (r) => Effect.promise(() => r.close()),
        );
        const origin = pavraRelayOrigin(relay.relayUrl, publicKey);
        const network: PavraNetwork = {
          version: 1,
          id: hostId,
          name: "Spark",
          role: "coordinator",
          relayUrl: relay.relayUrl,
          origin,
          secretKey,
          registrationKey: "3".repeat(64),
          projects: [],
          members: [],
        } as unknown as PavraNetwork;

        // 3. Boot Spark coordinator services + real HTTP/WS listener serving FamilyGatewayWs.
        const coordStateDir = NodePath.join(tempRoot, "spark");
        const coordSecretsDir = NodePath.join(coordStateDir, "secrets");
        const coordBaseLayer = Layer.mergeAll(
          Layer.succeed(ServerConfig, {
            stateDir: coordStateDir,
            secretsDir: coordSecretsDir,
            attachmentsDir: NodePath.join(coordStateDir, "attachments"),
          } as unknown as ServerConfig["Service"]),
          Layer.succeed(PavraAssistant, {
            network,
            features: () => ({}),
          } as unknown as PavraAssistant["Service"]),
          Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
          }),
          EffectNodeCrypto.layer,
        );
        const coordLayer = PavraFamilyGateway.layer.pipe(
          Layer.provideMerge(PavraFamily.layer),
          Layer.provideMerge(coordBaseLayer),
        );
        const coordEnv = yield* Layer.build(coordLayer);
        const family = Context.get(coordEnv, PavraFamily.PavraFamily);
        const gateway = Context.get(coordEnv, PavraFamilyGateway.PavraFamilyGateway);

        const coordHttpEnv = yield* Layer.build(
          HttpRouter.serve(FamilyGatewayWs.layer, { disableLogger: true }).pipe(
            Layer.provide(Layer.succeedContext(coordEnv)),
            Layer.provideMerge(
              NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
            ),
          ),
        );
        const httpAddress = Context.get(coordHttpEnv, HttpServer.HttpServer).address;
        if (typeof httpAddress === "string" || !("port" in httpAddress)) {
          throw new Error("expected tcp address");
        }
        const coordPort = httpAddress.port;

        // 4. Connect real Noise NK relayHost to the loopback relay server.
        const stopRelayHost = startPavraRelayHost({
          network,
          destination: { address: "127.0.0.1", port: coordPort },
          receivePeer: async () => "{}",
        });
        yield* Effect.addFinalizer(() => Effect.sync(stopRelayHost));
        yield* Effect.promise(() => relay.hostOnline);

        // 5. Seed family member + loopback OpenAI channel on Spark and mint lease via catalog().
        const memberKey = makeDpopKey();
        const invited = yield* family.admin({ action: "invite" });
        const joined = yield* family.device(
          {
            hostId,
            command: {
              action: "join",
              key: invited.invitation!.key,
              name: "Alice",
              avatar: "🐼",
              label: "Alice Mac",
            },
          },
          memberKey.thumbprint,
          Effect.void,
        );
        if (joined.state !== "active") throw new Error("expected active family session");

        const channelRes = yield* gateway.admin({
          action: "upsert",
          name: "Shared Codex",
          protocol: "openai-responses",
          upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          allowLoopbackUpstream: true,
          apiKey: "sk-real-spark-secret-key",
          models: [{ id: "gpt-5.4", displayName: "GPT-5.4" }],
          defaultModel: "gpt-5.4",
          allowedMemberIds: "all",
          rpmLimit: 30,
          dailyRequestLimit: 500,
          enabled: true,
        });
        const channelId = channelRes.channels[0]!.id;

        const catalog = yield* gateway.catalog({
          hostId,
          deviceId: joined.deviceId,
          thumbprint: memberKey.thumbprint,
          consume: Effect.void,
        });

        // 6. Start Family Mac PavraFamilyGatewayBridge and sync catalog + lease.
        const macStateDir = NodePath.join(tempRoot, "mac");
        const macCacheDir = NodePath.join(macStateDir, "provider-status-cache");
        const macEnv = yield* Layer.build(
          PavraFamilyGatewayBridge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, {
                  stateDir: macStateDir,
                  secretsDir: NodePath.join(macStateDir, "secrets"),
                  providerStatusCacheDir: macCacheDir,
                } as unknown as ServerConfig["Service"]),
                EffectNodeCrypto.layer,
              ),
            ),
          ),
        );
        const bridge = Context.get(macEnv, PavraFamilyGatewayBridge.PavraFamilyGatewayBridge);

        const synced = yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          ...(catalog.coordinatorName !== undefined
            ? { coordinatorName: catalog.coordinatorName }
            : {}),
          deviceId: joined.deviceId,
          leaseToken: catalog.lease.token,
          expiresAt: catalog.lease.expiresAt,
          channels: catalog.channels,
        });
        expect(synced.active).toBe(true);
        expect(synced.channelCount).toBe(1);
        expect(synced.syncedInstanceIds).toEqual([pavraFamilyProviderInstanceId(channelId)]);
        expect(synced.needsResync).toBe(false);

        // Verify isolated CODEX_HOME directory was created with 0o700 mode!
        const codexHome = PavraFamilyGatewayBridge.familyGatewayCodexHomePath(
          macStateDir,
          channelId,
        );
        const homeStat = yield* Effect.promise(() => NodeFSP.lstat(codexHome));
        expect(homeStat.isDirectory()).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          expect(homeStat.mode & 0o777).toBe(0o700);
        }

        const port = yield* bridge.bridgePort;
        expect(port).not.toBeNull();
        const overlayMap = yield* bridge.getOverlayConfigMap;
        const instanceConfig = overlayMap[pavraFamilyProviderInstanceId(channelId)]!;
        const bridgeToken = instanceConfig.environment!.find(
          (v) => v.name === "PAVRA_FAMILY_GATEWAY_TOKEN",
        )!.value as string;

        // 7a. Invalid bridgeToken returns 401.
        const badAuthRes = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: "Bearer wrong-token",
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
          }),
        );
        expect(badAuthRes.status).toBe(401);

        // 7b. Disallowed (method, path) pairs and removed /v1/chat/completions return 403 denied on the bridge.
        for (const bad of [
          { method: "POST", path: "/v1/chat/completions" },
          { method: "GET", path: "/v1/chat/completions" },
          { method: "GET", path: "/v1/responses" },
          { method: "GET", path: "/v1/responses/compact" },
          { method: "POST", path: "/v1/models" },
        ]) {
          const deniedRes = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${port}/c/${channelId}${bad.path}`, {
              method: bad.method,
              headers: {
                authorization: `Bearer ${bridgeToken}`,
                "content-type": "application/json",
              },
              ...(bad.method === "POST"
                ? { body: JSON.stringify({ model: "gpt-5.4", input: "x" }) }
                : {}),
            }),
          );
          expect(deniedRes.status, `${bad.method} ${bad.path}`).toBe(403);
        }

        // 7c. GET /v1/models returns coordinator-synthesized allowlist without touching upstream!
        const modelsRes = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/models`, {
            method: "GET",
            headers: { authorization: `Bearer ${bridgeToken}` },
          }),
        );
        expect(modelsRes.status).toBe(200);
        expect(yield* Effect.promise(() => modelsRes.json())).toEqual({
          object: "list",
          data: [{ id: "gpt-5.4", object: "model", created: 0, owned_by: "pavra-family" }],
        });
        expect(upstreamPathsSeen).toEqual([]);

        // 7d. POST /v1/responses streams SSE chunks end-to-end over real Noise NK!
        const okRes = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bridgeToken}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
          }),
        );
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-type")).toBe("text/event-stream");
        expect(okRes.headers.get("openai-request-id")).toBe("req_e2e_42");
        const sseText = yield* Effect.promise(() => okRes.text());
        expect(sseText).toContain('{"delta":"Hello "}');
        expect(sseText).toContain('{"delta":"Family!"}');
        expect(sseText).toContain("[DONE]");
        expect(upstreamReceivedAuth).toBe("Bearer sk-real-spark-secret-key");

        // 7e. POST /v1/responses/compact works end-to-end with forced store:false!
        const compactRes = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/responses/compact`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bridgeToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-5.4", store: true, input: [] }),
          }),
        );
        expect(compactRes.status).toBe(200);
        expect(yield* Effect.promise(() => compactRes.json())).toEqual({
          compacted: true,
          store: false,
        });

        // 7f. Backpressure: slow local HTTP reader receives 2 MiB streamed payload completely intact.
        const slowReadTotal = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const req = NodeHttp.request(
                {
                  host: "127.0.0.1",
                  port: port!,
                  path: `/c/${channelId}/v1/responses`,
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${bridgeToken}`,
                    "content-type": "application/json",
                  },
                },
                (res) => {
                  let total = 0;
                  res.on("data", (chunk: Buffer) => {
                    total += chunk.byteLength;
                    res.pause();
                    queueMicrotask(() => res.resume());
                  });
                  res.on("end", () => resolve(total));
                  res.on("error", reject);
                },
              );
              req.on("error", reject);
              req.end(JSON.stringify({ model: "gpt-5.4", input: "big-backpressure" }));
            }),
        );
        expect(slowReadTotal).toBe(32 * 64 * 1024);

        // 7g. Local client disconnect aborts the upstream OpenAI SSE request through Noise NK!
        const abortController = new AbortController();
        const abortFetchPromise = fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bridgeToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "gpt-5.4", input: "slow-abort" }),
          signal: abortController.signal,
        }).catch(() => undefined);

        yield* Effect.promise(() => slowStarted);
        abortController.abort();
        yield* Effect.promise(() => slowAborted);
        yield* Effect.promise(() => abortFetchPromise);

        // 7h. Spark rejecting a stale RAM lease (403 denied after Spark restart) marks needsResync + increments resyncNonce.
        yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          coordinatorName: "Spark",
          deviceId: joined.deviceId,
          leaseToken: "pfgw_stale_lease_after_spark_restart",
          expiresAt: catalog.lease.expiresAt,
          channels: catalog.channels,
        });
        const staleRes = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${port}/c/${channelId}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bridgeToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-5.4", input: "stale" }),
          }),
        );
        expect(staleRes.status).toBe(403);
        const statusAfterStale = yield* bridge.handleLocal({ action: "status" });
        expect(statusAfterStale.needsResync).toBe(true);
        expect(statusAfterStale.resyncNonce).toBeGreaterThanOrEqual(1);

        // Re-syncing with a valid lease clears needsResync while preserving session files inside CODEX_HOME.
        const sessionSentinel = NodePath.join(codexHome, "history.jsonl");
        yield* Effect.promise(() => NodeFSP.writeFile(sessionSentinel, '{"turn":1}\n'));
        const resynced = yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          coordinatorName: "Spark",
          deviceId: joined.deviceId,
          leaseToken: catalog.lease.token,
          expiresAt: catalog.lease.expiresAt,
          channels: catalog.channels,
        });
        expect(resynced.needsResync).toBe(false);
        expect(yield* Effect.promise(() => NodeFSP.readFile(sessionSentinel, "utf8"))).toBe(
          '{"turn":1}\n',
        );

        // 7i. Clear stops loopback listener, removes channel CODEX_HOME, and sweeps stale status cache files.
        yield* Effect.promise(() => NodeFSP.mkdir(macCacheDir, { recursive: true }));
        const staleCacheFile = NodePath.join(
          macCacheDir,
          `${pavraFamilyProviderInstanceId(channelId)}.json`,
        );
        yield* Effect.promise(() => NodeFSP.writeFile(staleCacheFile, "{}"));
        const cleared = yield* bridge.handleLocal({ action: "clear" });
        expect(cleared.active).toBe(false);
        expect(cleared.channelCount).toBe(0);
        expect(yield* bridge.bridgePort).toBeNull();
        expect(
          yield* Effect.promise(() =>
            NodeFSP.lstat(codexHome).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
        expect(
          yield* Effect.promise(() =>
            NodeFSP.lstat(staleCacheFile).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
        expect(PAVRA_FAMILY_GATEWAY_WS_PATH).toBe("/api/pavra/family/gateway/ws");
      }).pipe(Effect.scoped),
  );

  it.live(
    "creates 0o700 CODEX_HOME and initializes real codex app-server cleanly against it when codex is installed",
    () =>
      Effect.gen(function* () {
        const codexBin = resolveCodexBinary();
        if (codexBin === null) return;

        const tempRoot = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-codex-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const channelId = "11111111-1111-4111-8111-111111111111";
        const secretKey = new Uint8Array(32).fill(7);
        const publicKey = noisePublicKey(secretKey);
        const origin = pavraRelayOrigin("ws://127.0.0.1:24931", publicKey);
        const hostId = pavraHostId(publicKey);

        const bridgeEnv = yield* Layer.build(
          PavraFamilyGatewayBridge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, {
                  stateDir: tempRoot,
                  secretsDir: NodePath.join(tempRoot, "secrets"),
                  providerStatusCacheDir: NodePath.join(tempRoot, "cache"),
                } as unknown as ServerConfig["Service"]),
                EffectNodeCrypto.layer,
              ),
            ),
          ),
        );
        const bridge = Context.get(bridgeEnv, PavraFamilyGatewayBridge.PavraFamilyGatewayBridge);
        yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          coordinatorName: "Spark",
          deviceId: "22222222-2222-4222-8222-222222222222",
          leaseToken: "pfgw_codex_smoke",
          expiresAt: "2099-01-01T00:00:00.000Z",
          channels: [
            {
              id: channelId,
              name: "Shared Codex",
              protocol: "openai-responses",
              targetDriver: "codex",
              models: [{ id: "gpt-5.4" }],
              defaultModel: "gpt-5.4",
              enabled: true,
              rpmLimit: 30,
              dailyRequestLimit: 500,
            },
          ],
        });

        const port = yield* bridge.bridgePort;
        const overlayMap = yield* bridge.getOverlayConfigMap;
        const instanceConfig = overlayMap[pavraFamilyProviderInstanceId(channelId)]!;
        const cfg = instanceConfig.config as {
          readonly homePath: string;
          readonly launchArgs: string;
        };
        const bridgeToken = instanceConfig.environment!.find(
          (v) => v.name === "PAVRA_FAMILY_GATEWAY_TOKEN",
        )!.value as string;

        const homeStat = yield* Effect.promise(() => NodeFSP.lstat(cfg.homePath));
        expect(homeStat.isDirectory()).toBe(true);
        if ((yield* HostProcess.Platform) !== "win32") {
          expect(homeStat.mode & 0o777).toBe(0o700);
        }

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const hostEnv = yield* HostProcess.Environment;
        const handle = yield* spawner.spawn(
          ChildProcess.make(codexBin, codexAppServerArgs(cfg.launchArgs), {
            cwd: tempRoot,
            shell: false,
            env: {
              PATH: hostEnv.PATH ?? "",
              HOME: tempRoot,
              CODEX_HOME: cfg.homePath,
              PAVRA_FAMILY_GATEWAY_TOKEN: bridgeToken,
            },
          }),
        );
        const layerCodex = CodexClient.layerChildProcess(handle);
        yield* Effect.gen(function* () {
          const client = yield* CodexClient.CodexAppServerClient;
          yield* client.request("initialize", {
            clientInfo: {
              name: "pavra-gateway-smoke",
              title: "Pavra Gateway Smoke",
              version: "0.0.0",
            },
            capabilities: {
              experimentalApi: true,
              optOutNotificationMethods: null,
            },
          });
          yield* client.notify("initialized", undefined);

          const account = yield* client.request("account/read", {});
          expect(account.requiresOpenaiAuth).toBe(false);

          const configRead = yield* client.request("config/read", {
            cwd: tempRoot,
            includeLayers: false,
          });
          const providers = (
            configRead.config as {
              readonly model_providers?: Record<string, { readonly base_url?: string }>;
            }
          ).model_providers;
          expect(providers?.pavra_family?.base_url).toBe(
            `http://127.0.0.1:${port}/c/${channelId}/v1`,
          );
        }).pipe(Effect.provide(layerCodex));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "overlays pavra-family-<uuid> providers, propagates defaultModel & displayName changes via ProviderRegistry, serializes hydration reconciliation, and blocks settings.json mutations",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-overlay-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const channelId = "11111111-1111-4111-8111-111111111111";
        const secondChannelId = "33333333-3333-4333-8333-333333333333";
        const instanceId = pavraFamilyProviderInstanceId(channelId);
        expect(instanceId).toBe(`pavra-family-${channelId}`);
        const secretKey = new Uint8Array(32).fill(4);
        const publicKey = noisePublicKey(secretKey);
        const origin = pavraRelayOrigin("ws://127.0.0.1:24931", publicKey);
        const hostId = pavraHostId(publicKey);

        const cacheDir = NodePath.join(tempDir, "provider-status-cache");
        const serverConfigService = {
          stateDir: tempDir,
          secretsDir: NodePath.join(tempDir, "secrets"),
          providerStatusCacheDir: cacheDir,
        } as unknown as ServerConfig["Service"];

        const bridgeEnv = yield* Layer.build(
          PavraFamilyGatewayBridge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, serverConfigService),
                EffectNodeCrypto.layer,
              ),
            ),
          ),
        );
        const bridge = Context.get(bridgeEnv, PavraFamilyGatewayBridge.PavraFamilyGatewayBridge);

        // Pre-create an empty unused leftover channel dir to verify safe cleanup during sync.
        const emptyUnusedDir = PavraFamilyGatewayBridge.familyGatewayCodexHomePath(
          tempDir,
          secondChannelId,
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(emptyUnusedDir, { recursive: true, mode: 0o700 }),
        );

        yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          coordinatorName: "Spark",
          deviceId: "22222222-2222-4222-8222-222222222222",
          leaseToken: "pfgw_test_lease",
          expiresAt: "2099-01-01T00:00:00.000Z",
          channels: [
            {
              id: channelId,
              name: "Family OpenAI",
              protocol: "openai-responses",
              targetDriver: "codex",
              models: [{ id: "gpt-5.4", displayName: "GPT-5.4 Shared" }, { id: "gpt-5.4-mini" }],
              defaultModel: "gpt-5.4-mini",
              enabled: true,
              rpmLimit: 30,
              dailyRequestLimit: 500,
            },
          ],
        });

        // Empty unused dir cleaned up; active channel dir created with 0o700.
        expect(
          yield* Effect.promise(() =>
            NodeFSP.lstat(emptyUnusedDir).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);

        const nowIso = "2026-12-19T12:00:00.000Z";
        const fakeCodexDriver: AnyProviderDriver<never> = {
          driverKind: ProviderDriverKind.make("codex"),
          metadata: { displayName: "Codex", supportsMultipleInstances: true },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          create: ({ instanceId: createdId, displayName }) => {
            const rawSnapshot: ServerProvider = {
              instanceId: createdId,
              driver: ProviderDriverKind.make("codex"),
              ...(displayName ? { displayName } : {}),
              enabled: true,
              installed: true,
              version: "0.170.0",
              status: "warning",
              auth: { status: "unauthenticated" },
              checkedAt: nowIso,
              setup: { canAuthenticate: true, canInstall: true },
              models: [
                {
                  slug: "gpt-5.4",
                  name: "GPT-5.4",
                  isCustom: false,
                  isDefault: true,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select",
                        options: [{ id: "high", label: "High", isDefault: true }],
                        currentValue: "high",
                      },
                    ],
                  },
                },
                {
                  slug: "unauthorized-secret-model",
                  name: "Unauthorized",
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            };
            const instance = {
              instanceId: createdId,
              driverKind: ProviderDriverKind.make("codex"),
              continuationIdentity: { continuationKey: `codex:${createdId}` },
              displayName,
              enabled: true,
              snapshot: {
                getSnapshot: Effect.succeed(rawSnapshot),
                refresh: Effect.succeed(rawSnapshot),
                streamChanges: Stream.empty,
              },
              snapshotForCwd: () =>
                Effect.succeed({ ...rawSnapshot, workspaceModels: rawSnapshot.models }),
              orchestrationAdapter: { retired: Deferred.await(Deferred.makeUnsafe<void>()) },
            } as unknown as ProviderInstance;
            return Effect.succeed(instance);
          },
        };

        const overlayConfigMap = yield* bridge.getOverlayConfigMap;
        const { registry, mutator } = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
          drivers: [fakeCodexDriver],
          configMap: overlayConfigMap,
          transformSnapshot: (id, snapshot) => bridge.projectProviderSnapshot(id, snapshot),
        }).pipe(
          Effect.provideService(SecretResolver.SecretResolver, {
            read: () => Effect.succeed([]),
            invalidate: () => Effect.void,
          } as unknown as SecretResolver.SecretResolver["Service"]),
        );

        const settingsEnv = yield* Layer.build(
          ServerSettings.layerTest().pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(NodeServices.layer),
          ),
        );
        const settingsService = Context.get(settingsEnv, ServerSettings.ServerSettingsService);

        const providerRegistryEnv = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry),
                Layer.succeed(
                  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                  mutator,
                ),
                Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
                Layer.succeed(ServerConfig, serverConfigService),
                ModelManifest.layerTest,
                ProviderLatestVersions.layer,
                Layer.succeed(HostProcess.Environment, {}),
                NodeServices.layer,
              ),
            ),
          ),
        );
        const providerRegistry = Context.get(
          providerRegistryEnv,
          ProviderRegistry.ProviderRegistry,
        );

        // Wire hydration settings + overlay watcher so updates flow end-to-end.
        const settingsChangesPubSub = yield* PubSub.unbounded<ServerSettingsContract>();
        const overlayChangesStream = yield* bridge.subscribeOverlayChanges;
        yield* Layer.build(
          ProviderInstanceRegistryHydration.layerSettingsWatcher(
            Stream.fromPubSub(settingsChangesPubSub),
            yield* settingsService.getSettings,
            { bridge, changes: overlayChangesStream },
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(
                  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                  mutator,
                ),
                Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
              ),
            ),
          ),
        );

        const initialProviders = yield* providerRegistry.getProviders;
        const mountedSnap = initialProviders.find((p) => p.instanceId === instanceId)!;
        expect(mountedSnap).toBeDefined();
        expect(mountedSnap.displayName).toBe("Family OpenAI · Spark");
        expect(mountedSnap.status).toBe("ready");
        expect(mountedSnap.setup).toEqual({ canAuthenticate: false, canInstall: true });
        expect(mountedSnap.auth).toEqual({
          status: "authenticated",
          type: "apiKey",
          label: "Shared via Spark",
        });
        expect(mountedSnap.models.map((m) => m.slug)).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
        expect(mountedSnap.models[0]!.name).toBe("GPT-5.4 Shared");
        expect(mountedSnap.models[0]!.isDefault).toBeUndefined();
        expect(mountedSnap.models[1]!.isDefault).toBe(true);
        expect(mountedSnap.models.some((m) => m.slug === "unauthorized-secret-model")).toBe(false);

        // P3-2: Updating ONLY defaultModel and model displayName (keeping same model IDs & instance live)
        // must immediately propagate into ProviderRegistry snapshots!
        const updatedChangeFiber = yield* providerRegistry.streamChanges.pipe(
          Stream.filter((providers) =>
            providers.some(
              (p) => p.instanceId === instanceId && p.models[0]?.name === "GPT-5.4 Renamed",
            ),
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* bridge.handleLocal({
          action: "sync",
          origin,
          hostId,
          coordinatorName: "Spark",
          deviceId: "22222222-2222-4222-8222-222222222222",
          leaseToken: "pfgw_test_lease_2",
          expiresAt: "2099-01-01T00:00:00.000Z",
          channels: [
            {
              id: channelId,
              name: "Family OpenAI",
              protocol: "openai-responses",
              targetDriver: "codex",
              models: [
                { id: "gpt-5.4", displayName: "GPT-5.4 Renamed" },
                { id: "gpt-5.4-mini", displayName: "GPT-5.4 Mini Renamed" },
              ],
              defaultModel: "gpt-5.4",
              enabled: true,
              rpmLimit: 30,
              dailyRequestLimit: 500,
            },
          ],
        });
        yield* Fiber.join(updatedChangeFiber);
        const updatedSnap = (yield* providerRegistry.getProviders).find(
          (p) => p.instanceId === instanceId,
        )!;
        expect(updatedSnap.models[0]!.name).toBe("GPT-5.4 Renamed");
        expect(updatedSnap.models[0]!.isDefault).toBe(true);
        expect(updatedSnap.models[1]!.name).toBe("GPT-5.4 Mini Renamed");
        expect(updatedSnap.models[1]!.isDefault).toBeUndefined();

        // P3-1: Concurrent settings change + overlay clear must serialize cleanly and never restore a cleared overlay.
        const clearedChangeFiber = yield* providerRegistry.streamChanges.pipe(
          Stream.filter((providers) => !providers.some((p) => p.instanceId === instanceId)),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const currentSettings = yield* settingsService.getSettings;
        yield* Effect.all(
          [
            PubSub.publish(settingsChangesPubSub, currentSettings),
            bridge.handleLocal({ action: "clear" }),
          ],
          { concurrency: "unbounded" },
        );
        yield* Fiber.join(clearedChangeFiber);
        expect(
          (yield* providerRegistry.getProviders).some((p) => p.instanceId === instanceId),
        ).toBe(false);

        // ServerSettingsService must reject user mutations targeting pavra-family-* IDs.
        const mutError = yield* settingsService
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver: ProviderDriverKind.make("codex") },
          })
          .pipe(Effect.flip);
        expect(mutError._tag).toBe("ServerSettingsError");
        expect(mutError.operation).toBe("write-managed-setting");

        const patchError = yield* settingsService
          .updateSettings({
            providerInstances: {
              [ProviderInstanceId.make(`${PAVRA_FAMILY_PROVIDER_PREFIX}${channelId}`)]: {
                driver: ProviderDriverKind.make("codex"),
              },
            },
          })
          .pipe(Effect.flip);
        expect(patchError._tag).toBe("ServerSettingsError");
        expect(patchError.operation).toBe("write-managed-setting");

        // Regular settings never contain pavra-family-* entries.
        const latestSettings = yield* settingsService.getSettings;
        expect(Object.keys(latestSettings.providerInstances)).not.toContain(instanceId);
      }).pipe(Effect.scoped),
  );
});
