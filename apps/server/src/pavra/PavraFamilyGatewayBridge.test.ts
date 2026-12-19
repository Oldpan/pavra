// oxlint-disable effecttsgo/node-builtin-import -- Full end-to-end loopback test runs real Noise NK relay, HTTP SSE server, and gateway bridge.
// oxlint-disable effecttsgo/global-fetch-in-effect -- Tests raw HTTP fetch streaming against the loopback bridge listener.
// oxlint-disable effecttsgo/abort-controller-in-effect -- Tests client HTTP disconnect abort propagation across Noise NK.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  PAVRA_FAMILY_PROVIDER_PREFIX,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  pavraFamilyProviderInstanceId,
} from "@t3tools/contracts";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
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

describe("PavraFamilyGatewayBridge end-to-end Noise NK streaming and ProviderInstanceRegistry overlay", () => {
  it.live(
    "streams SSE responses end-to-end through Noise NK relayHost + familyGatewayWs, rejects bad bridgeToken, and aborts upstream on client disconnect",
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
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              readonly input?: string;
            };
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
        const macEnv = yield* Layer.build(
          PavraFamilyGatewayBridge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, {
                  stateDir: macStateDir,
                  secretsDir: NodePath.join(macStateDir, "secrets"),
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

        // 7b. Valid request streams SSE chunks end-to-end over real Noise NK relayHost + familyGatewayWs!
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

        // 7c. Local client disconnect aborts the upstream OpenAI SSE request through Noise NK!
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

        // 7d. Clear stops loopback listener and clears overlay cleanly.
        const cleared = yield* bridge.handleLocal({ action: "clear" });
        expect(cleared.active).toBe(false);
        expect(cleared.channelCount).toBe(0);
        expect(yield* bridge.bridgePort).toBeNull();
        expect(PAVRA_FAMILY_GATEWAY_WS_PATH).toBe("/api/pavra/family/gateway/ws");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "overlays managed providers in ProviderInstanceRegistry with strict model projection without writing settings.json, and blocks user mutations for pavra-family:*",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-overlay-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const channelId = "11111111-1111-4111-8111-111111111111";
        const instanceId = pavraFamilyProviderInstanceId(channelId);
        const secretKey = new Uint8Array(32).fill(4);
        const publicKey = noisePublicKey(secretKey);
        const origin = pavraRelayOrigin("ws://127.0.0.1:24931", publicKey);
        const hostId = pavraHostId(publicKey);

        const bridgeEnv = yield* Layer.build(
          PavraFamilyGatewayBridge.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ServerConfig, {
                  stateDir: tempDir,
                  secretsDir: NodePath.join(tempDir, "secrets"),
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

        // Build a test Codex driver that advertises extra unauthorized models + sign-in enabled.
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
        const { registry } = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
          drivers: [fakeCodexDriver],
          configMap: overlayConfigMap,
          transformSnapshot: (id, snapshot) => bridge.projectProviderSnapshot(id, snapshot),
        }).pipe(
          Effect.provideService(SecretResolver.SecretResolver, {
            read: () => Effect.succeed([]),
            invalidate: () => Effect.void,
          } as unknown as SecretResolver.SecretResolver["Service"]),
        );

        const mounted = yield* registry.getInstance(instanceId);
        expect(mounted).toBeDefined();
        const snap = yield* mounted!.snapshot.getSnapshot;
        expect(snap.displayName).toBe("Family OpenAI · Spark");
        expect(snap.status).toBe("ready");
        expect(snap.setup).toEqual({ canAuthenticate: false, canInstall: true });
        expect(snap.auth).toEqual({
          status: "authenticated",
          type: "apiKey",
          label: "Shared via Spark",
        });
        expect(snap.models.map((m) => m.slug)).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
        expect(snap.models[0]!.name).toBe("GPT-5.4 Shared");
        expect(snap.models[0]!.capabilities?.optionDescriptors?.[0]?.id).toBe("reasoningEffort");
        expect(snap.models[0]!.isDefault).toBeUndefined();
        expect(snap.models[1]!.isDefault).toBe(true);
        expect(snap.models.some((m) => m.slug === "unauthorized-secret-model")).toBe(false);

        const cwdSnap = yield* mounted!.snapshotForCwd!("/tmp");
        expect(cwdSnap.workspaceModels?.map((m) => m.slug)).toEqual(["gpt-5.4", "gpt-5.4-mini"]);

        // ServerSettingsService must reject user mutations targeting pavra-family:* IDs.
        const settingsEnv = yield* Layer.build(
          ServerSettings.layerTest().pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(NodeServices.layer),
          ),
        );
        const settingsService = Context.get(settingsEnv, ServerSettings.ServerSettingsService);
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

        // Regular settings never contain pavra-family:* entries.
        const currentSettings = yield* settingsService.getSettings;
        expect(Object.keys(currentSettings.providerInstances)).not.toContain(instanceId);
      }).pipe(Effect.scoped),
  );
});
