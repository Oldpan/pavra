// oxlint-disable effecttsgo/global-timers -- Imperative WebSocket handshake timeouts must arm and clear synchronously.
// oxlint-disable effecttsgo/node-builtin-import -- Local loopback HTTP bridge, isolated CODEX_HOME dirs, and outbound Noise NK WebSocket tunnel run directly on Node primitives.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import { PavraFamilyFailure } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  PAVRA_FAMILY_PROVIDER_PREFIX,
  type PavraFamilyGatewayChannelPublic,
  PavraFamilyGatewayLocalInput,
  type PavraFamilyGatewayLocalResult,
  type PavraFamilyGatewayMethod,
  type PavraFamilyGatewayPath,
  type PavraFamilyGatewayWsClientFrame,
  PavraFamilyGatewayWsServerFrame,
  isAllowedPavraFamilyGatewayMethodPath,
  pavraFamilyProviderInstanceId,
} from "@t3tools/contracts/pavraFamilyGateway";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createClientHandshake, type PavraCipher } from "@t3tools/shared/pavra/noise";
import { createPavraCodec, parsePavraRelayUrl, pavraHostId } from "@t3tools/shared/pavra/relay";
import { codexModelFamily, createModelCapabilities } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { WebSocket } from "ws";

import * as ServerConfig from "../config.ts";
import { ensureLocalDirectory, isMissingFileError } from "./assistantHome.ts";
import { timingSafeEqualUtf8 } from "./familyLogic.ts";

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BRIDGE_CHANNEL_PATH_PATTERN =
  /^\/c\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(\/[^?#]*)$/;

const decodeLocalInput = Schema.decodeUnknownOption(PavraFamilyGatewayLocalInput, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeServerFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(PavraFamilyGatewayWsServerFrame),
  { errors: "first", onExcessProperty: "error" },
);

const DEFAULT_CODEX_GATEWAY_MODEL_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
      ],
      currentValue: "medium",
    },
  ],
});

/**
 * Single-quotes TOML string assignments so `tokenizeCliArgs` preserves the inner double quotes
 * when spawning `codex app-server` or `codex exec`.
 */
export function buildFamilyGatewayCodexLaunchArgs(port: number, channelId: string): string {
  return [
    `-c 'model_provider="pavra_family"'`,
    `-c 'model_providers.pavra_family.name="Pavra Family"'`,
    `-c 'model_providers.pavra_family.base_url="http://127.0.0.1:${port}/c/${channelId}/v1"'`,
    `-c 'model_providers.pavra_family.wire_api="responses"'`,
    `-c 'model_providers.pavra_family.env_key="PAVRA_FAMILY_GATEWAY_TOKEN"'`,
    "-c model_providers.pavra_family.requires_openai_auth=false",
    "-c model_providers.pavra_family.supports_websockets=false",
  ].join(" ");
}

export interface FamilyGatewayOverlayMetadata {
  readonly channel: PavraFamilyGatewayChannelPublic;
  readonly coordinatorName: string | null;
  readonly origin: string;
  readonly hostId: string;
}

function projectAuthorizedModels(
  sourceModels: ReadonlyArray<ServerProviderModel>,
  channel: PavraFamilyGatewayChannelPublic,
): Array<ServerProviderModel> {
  const byExactSlug = new Map<string, ServerProviderModel>();
  const byFamily = new Map<string, ServerProviderModel>();
  for (const model of sourceModels) {
    if (!byExactSlug.has(model.slug)) byExactSlug.set(model.slug, model);
    const family = codexModelFamily(model.slug);
    if (!byFamily.has(family)) byFamily.set(family, model);
  }
  return channel.models.map((entry) => {
    const matched = byExactSlug.get(entry.id) ?? byFamily.get(codexModelFamily(entry.id));
    return {
      slug: entry.id,
      name: entry.displayName ?? matched?.name ?? entry.id,
      isCustom: false,
      ...(entry.id === channel.defaultModel ? { isDefault: true } : {}),
      ...(matched?.supportsAudioInput !== undefined
        ? { supportsAudioInput: matched.supportsAudioInput }
        : {}),
      capabilities: matched?.capabilities ?? DEFAULT_CODEX_GATEWAY_MODEL_CAPABILITIES,
    };
  });
}

function projectFamilyGatewayProviderSnapshot<S extends ServerProvider>(
  snapshot: S,
  metadata: FamilyGatewayOverlayMetadata,
): S {
  const models = projectAuthorizedModels(snapshot.models, metadata.channel);
  const authLabel = metadata.coordinatorName
    ? `Shared via ${metadata.coordinatorName}`
    : "Shared via Family";
  const nextStatus =
    snapshot.installed &&
    snapshot.auth.status === "unauthenticated" &&
    snapshot.status === "warning"
      ? ("ready" as const)
      : snapshot.status;
  const { updateRequiredModels: _dropUpdateRequired, ...rest } = snapshot;
  const projected: Record<string, unknown> = {
    ...rest,
    status: nextStatus,
    models,
    setup: {
      canAuthenticate: false,
      canInstall: true,
    },
    auth: {
      status: "authenticated" as const,
      type: "apiKey",
      label: authLabel,
    },
  };
  if (nextStatus === "ready" && snapshot.status !== "ready") {
    delete projected.message;
  }
  if ("workspaceModels" in snapshot && Array.isArray(snapshot.workspaceModels)) {
    projected.workspaceModels = projectAuthorizedModels(
      snapshot.workspaceModels as ReadonlyArray<ServerProviderModel>,
      metadata.channel,
    );
  }
  return projected as S;
}

export class PavraFamilyGatewayBridge extends Context.Service<
  PavraFamilyGatewayBridge,
  {
    readonly handleLocal: (
      input: PavraFamilyGatewayLocalInput,
    ) => Effect.Effect<PavraFamilyGatewayLocalResult, PavraFamilyFailure>;
    readonly getOverlayConfigMap: Effect.Effect<ProviderInstanceConfigMap>;
    readonly getOverlayMetadata: (
      instanceId: ProviderInstanceId,
    ) => FamilyGatewayOverlayMetadata | undefined;
    readonly projectProviderSnapshot: <S extends ServerProvider>(
      instanceId: ProviderInstanceId,
      snapshot: S,
    ) => S;
    readonly subscribeOverlayChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    readonly bridgePort: Effect.Effect<number | null>;
  }
>()("t3/pavra/PavraFamilyGatewayBridge") {}

interface SyncedGatewayState {
  readonly origin: string;
  readonly hostId: string;
  readonly connectUrl: string;
  readonly publicKey: Uint8Array;
  readonly coordinatorName: string | null;
  readonly deviceId: string;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
  readonly leaseExpiresAtMs: number;
  readonly channels: ReadonlyArray<PavraFamilyGatewayChannelPublic>;
  readonly channelsById: ReadonlyMap<string, PavraFamilyGatewayChannelPublic>;
  readonly syncedInstanceIds: ReadonlyArray<ProviderInstanceId>;
}

function writeJsonError(
  res: NodeHttp.ServerResponse,
  status: number,
  type: string,
  message: string,
): void {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
  }
  res.end(JSON.stringify({ error: { message, type } }));
}

function readHttpBody(
  req: NodeHttp.IncomingMessage,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly status: number; readonly message: string }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      result:
        | { readonly ok: true; readonly body: Buffer }
        | { readonly ok: false; readonly status: number; readonly message: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        finish({ ok: false, status: 413, message: "Request body too large." });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      finish({ ok: true, body: Buffer.concat(chunks, total) });
    });
    req.on("aborted", () => {
      finish({ ok: false, status: 499, message: "Client closed request." });
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, message: "Failed to read request body." });
    });
  });
}

function isAuthorizedBearer(header: string | undefined, expectedToken: string | null): boolean {
  if (expectedToken === null || typeof header !== "string") return false;
  const match = /^Bearer (.+)$/i.exec(header.trim());
  if (!match) return false;
  return timingSafeEqualUtf8(match[1]!, expectedToken);
}

async function ensurePrivateDirectory(dirPath: string, isPosix: boolean): Promise<void> {
  await ensureLocalDirectory(dirPath, true);
  if (isPosix) {
    await NodeFSP.chmod(dirPath, 0o700);
  }
}

export function familyGatewayCodexHomePath(stateDir: string, channelId: string): string {
  return NodePath.join(stateDir, "pavra-family-gateway", "codex", channelId);
}

const make = Effect.gen(function* () {
  const { stateDir, providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const isPosix = (yield* HostProcess.Platform) !== "win32";
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  const overlayChanges = yield* PubSub.unbounded<void>();

  const gatewayRootDir = NodePath.join(stateDir, "pavra-family-gateway");
  const codexHomesRoot = NodePath.join(gatewayRootDir, "codex");

  let syncedState: SyncedGatewayState | null = null;
  let lastError: string | null = null;
  let needsResync = false;
  let resyncNonce = 0;
  let bridgeServer: NodeHttp.Server | null = null;
  let bridgePort: number | null = null;
  let bridgeToken: string | null = null;
  const activeTunnelAborts = new Set<() => void>();

  const markNeedsResync = (): void => {
    needsResync = true;
    resyncNonce += 1;
  };

  const ensureCodexHomes = async (channelIds: ReadonlyArray<string>): Promise<void> => {
    if (channelIds.length === 0) return;
    await ensurePrivateDirectory(gatewayRootDir, isPosix);
    await ensurePrivateDirectory(codexHomesRoot, isPosix);
    for (const channelId of channelIds) {
      if (!UUID_PATTERN.test(channelId)) {
        throw new Error("Invalid family gateway channel identifier.");
      }
      await ensurePrivateDirectory(NodePath.join(codexHomesRoot, channelId), isPosix);
    }
  };

  const cleanupCodexHomes = async (
    activeChannelIds: ReadonlySet<string>,
    removedChannelIds: ReadonlySet<string>,
  ): Promise<void> => {
    let entries: ReadonlyArray<string>;
    try {
      const rootStat = await NodeFSP.lstat(codexHomesRoot);
      if (!rootStat.isDirectory()) return;
      entries = await NodeFSP.readdir(codexHomesRoot);
    } catch (cause) {
      if (isMissingFileError(cause)) return;
      return;
    }

    for (const entry of entries) {
      if (!UUID_PATTERN.test(entry) || activeChannelIds.has(entry)) continue;
      const entryPath = NodePath.join(codexHomesRoot, entry);
      try {
        const stat = await NodeFSP.lstat(entryPath);
        if (!stat.isDirectory()) continue;
        if (removedChannelIds.has(entry)) {
          await NodeFSP.rm(entryPath, { recursive: true, force: true });
        } else {
          const children = await NodeFSP.readdir(entryPath);
          if (children.length === 0) {
            await NodeFSP.rmdir(entryPath);
          }
        }
      } catch {
        // Best-effort cleanup of stale directories; active channels remain untouched.
      }
    }
  };

  const cleanupStaleStatusCaches = async (
    removedChannelIds: ReadonlySet<string>,
    sweepAllFamilyCaches: boolean,
  ): Promise<void> => {
    if (typeof providerStatusCacheDir !== "string" || providerStatusCacheDir.length === 0) {
      return;
    }
    const targetFilenames = new Set<string>();
    for (const channelId of removedChannelIds) {
      if (UUID_PATTERN.test(channelId)) {
        targetFilenames.add(`${pavraFamilyProviderInstanceId(channelId)}.json`);
      }
    }
    if (sweepAllFamilyCaches) {
      try {
        const entries = await NodeFSP.readdir(providerStatusCacheDir);
        for (const entry of entries) {
          if (entry.startsWith(PAVRA_FAMILY_PROVIDER_PREFIX) && entry.endsWith(".json")) {
            targetFilenames.add(entry);
          }
        }
      } catch {
        // Cache directory may not exist yet.
      }
    }
    for (const filename of targetFilenames) {
      const filePath = NodePath.join(providerStatusCacheDir, filename);
      try {
        await NodeFSP.rm(filePath, { force: true });
      } catch {
        // Best-effort stale cache removal.
      }
    }
  };

  const abortAllTunnels = (): void => {
    for (const abort of Array.from(activeTunnelAborts)) {
      abort();
    }
    activeTunnelAborts.clear();
  };

  const stopBridgeServer = (): Promise<void> => {
    abortAllTunnels();
    bridgeToken = null;
    const server = bridgeServer;
    bridgeServer = null;
    bridgePort = null;
    if (server === null) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  const handleBridgeHttpRequest = (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
  ): void => {
    const rawUrl = req.url ?? "";
    if (rawUrl.includes("?") || rawUrl.includes("#")) {
      writeJsonError(res, 403, "denied", "Gateway request is not permitted.");
      return;
    }
    const match = BRIDGE_CHANNEL_PATH_PATTERN.exec(rawUrl);
    if (!match) {
      writeJsonError(res, 404, "not_found", "Unsupported gateway endpoint.");
      return;
    }
    const channelId = match[1]!;
    const rawSubPath = match[2]!;
    const rawMethod = (req.method ?? "").toUpperCase();
    if (!isAllowedPavraFamilyGatewayMethodPath(rawMethod, rawSubPath)) {
      writeJsonError(res, 403, "denied", "Gateway request is not permitted.");
      return;
    }
    const method = rawMethod as PavraFamilyGatewayMethod;
    const gatewayPath = rawSubPath as PavraFamilyGatewayPath;

    if (!isAuthorizedBearer(req.headers.authorization, bridgeToken)) {
      writeJsonError(res, 401, "authentication_error", "Invalid gateway bridge token.");
      return;
    }

    const current = syncedState;
    if (current === null || !current.channelsById.has(channelId)) {
      writeJsonError(res, 404, "not_found", "Shared family channel is not active.");
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-date -- Imperative Node HTTP callback checks lease expiration against epoch ms.
    if (Date.now() >= current.leaseExpiresAtMs) {
      lastError = "Family gateway lease has expired.";
      markNeedsResync();
      writeJsonError(res, 401, "authentication_error", "Family gateway lease has expired.");
      return;
    }

    const contentType =
      typeof req.headers["content-type"] === "string" &&
      req.headers["content-type"].trim().length > 0
        ? req.headers["content-type"].trim().slice(0, 256)
        : undefined;
    const accept =
      typeof req.headers.accept === "string" && req.headers.accept.trim().length > 0
        ? req.headers.accept.trim().slice(0, 256)
        : undefined;

    void readHttpBody(req, PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES)
      .then((bodyResult) => {
        if (!bodyResult.ok) {
          if (!res.writableEnded) {
            writeJsonError(res, bodyResult.status, "invalid_request_error", bodyResult.message);
          }
          return;
        }
        if (res.destroyed || res.writableEnded) return;

        const latest = syncedState;
        if (latest === null || !latest.channelsById.has(channelId)) {
          writeJsonError(res, 404, "not_found", "Shared family channel is not active.");
          return;
        }

        const body = bodyResult.body;
        const handshake = createClientHandshake(latest.publicKey, NodeCrypto.randomBytes);
        const outer = new WebSocket(latest.connectUrl, {
          handshakeTimeout: 12_000,
          perMessageDeflate: false,
          followRedirects: false,
          maxPayload: 65_540,
        });

        let cipher: PavraCipher | undefined;
        let codec: ReturnType<typeof createPavraCodec> | undefined;
        let tunnelReady = false;
        let settled = false;
        let draining = false;
        let pendingEnd = false;
        const pendingChunks: Buffer[] = [];

        const handshakeTimer = NodeTimers.setTimeout(() => {
          if (!tunnelReady) {
            failBridge(504, "unavailable", "Timed out connecting to family coordinator.");
          }
        }, 15_000);

        const cleanup = () => {
          NodeTimers.clearTimeout(handshakeTimer);
          activeTunnelAborts.delete(abortTunnel);
          req.off("aborted", onLocalDisconnect);
          res.off("close", onLocalDisconnect);
          res.off("drain", onResponseDrain);
          pendingChunks.length = 0;
          draining = false;
          pendingEnd = false;
          cipher?.destroy();
          cipher = undefined;
          codec = undefined;
          outer.terminate();
        };

        const finishSuccess = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!res.writableEnded) {
            res.end();
          }
        };

        const failBridge = (status: number, code: string, message: string) => {
          if (settled) return;
          settled = true;
          lastError = message.slice(0, 256);
          if ((status === 401 || status === 403) && (code === "denied" || code === "expired")) {
            markNeedsResync();
          }
          cleanup();
          if (!res.writableEnded) {
            if (!res.headersSent) {
              writeJsonError(res, status, code, message);
            } else {
              res.end();
            }
          }
        };

        const abortTunnel = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!res.writableEnded) {
            res.destroy();
          }
        };

        const onLocalDisconnect = () => {
          if (!res.writableEnded) {
            abortTunnel();
          }
        };

        const sendTunnelPacket = (
          packet:
            | { readonly type: "ws"; readonly path: string; readonly protocols: readonly string[] }
            | { readonly type: "text"; readonly data: string }
            | { readonly type: "close"; readonly code: number; readonly reason: string },
        ) => {
          if (settled || !codec || outer.readyState !== WebSocket.OPEN) return;
          for (const encrypted of codec.encode(packet)) {
            outer.send(encrypted);
          }
        };

        const sendClientFrame = (frame: PavraFamilyGatewayWsClientFrame) => {
          sendTunnelPacket({ type: "text", data: JSON.stringify(frame) });
        };

        const onResponseDrain = () => {
          if (settled || res.writableEnded) return;
          while (pendingChunks.length > 0 && !settled && !res.writableEnded) {
            const nextChunk = pendingChunks.shift()!;
            if (!res.write(nextChunk)) {
              res.once("drain", onResponseDrain);
              return;
            }
          }
          draining = false;
          if (pendingEnd && !settled) {
            sendTunnelPacket({ type: "close", code: 1000, reason: "Done" });
            finishSuccess();
            return;
          }
          if (!settled && outer.readyState === WebSocket.OPEN) {
            outer.resume();
          }
        };

        const writeResponseChunk = (chunk: Buffer) => {
          if (settled || res.writableEnded) return;
          if (draining) {
            pendingChunks.push(chunk);
            return;
          }
          if (!res.write(chunk)) {
            draining = true;
            if (outer.readyState === WebSocket.OPEN) {
              outer.pause();
            }
            res.once("drain", onResponseDrain);
          }
        };

        activeTunnelAborts.add(abortTunnel);
        req.once("aborted", onLocalDisconnect);
        res.once("close", onLocalDisconnect);

        outer.on("error", () => {
          failBridge(502, "unavailable", "Could not reach family coordinator gateway.");
        });
        outer.once("close", () => {
          if (!settled) {
            if (draining && pendingEnd) return;
            failBridge(502, "unavailable", "Family gateway connection closed unexpectedly.");
          }
        });
        outer.once("open", () => {
          if (settled) return;
          outer.send(handshake.hello);
        });
        outer.on("message", (frame: Buffer, binary) => {
          if (settled || !binary) {
            failBridge(502, "unavailable", "Unexpected family gateway transport frame.");
            return;
          }
          try {
            if (!codec) {
              cipher = handshake.finish(frame);
              codec = createPavraCodec(cipher, () => PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES);
              sendTunnelPacket({
                type: "ws",
                path: PAVRA_FAMILY_GATEWAY_WS_PATH,
                protocols: [],
              });
              return;
            }

            const packet = codec.push(frame);
            if (packet === null) return;

            if (!tunnelReady) {
              if (packet.type === "ready") {
                tunnelReady = true;
                NodeTimers.clearTimeout(handshakeTimer);
                sendClientFrame({
                  type: "open",
                  hostId: latest.hostId,
                  leaseToken: latest.leaseToken,
                  channelId,
                  method,
                  path: gatewayPath,
                  ...(contentType !== undefined ? { contentType } : {}),
                  ...(accept !== undefined ? { accept } : {}),
                  totalBytes: body.byteLength,
                });
                for (
                  let offset = 0;
                  offset < body.byteLength;
                  offset += PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES
                ) {
                  const slice = body.subarray(
                    offset,
                    Math.min(body.byteLength, offset + PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES),
                  );
                  sendClientFrame({
                    type: "chunk",
                    data: slice.toString("base64"),
                  });
                }
                sendClientFrame({ type: "end" });
                return;
              }
              if (packet.type === "error") {
                failBridge(502, "unavailable", "Family coordinator rejected gateway tunnel.");
                return;
              }
              failBridge(502, "unavailable", "Unexpected gateway handshake response.");
              return;
            }

            if (packet.type === "close") {
              if (res.headersSent) {
                if (draining || pendingChunks.length > 0) {
                  pendingEnd = true;
                } else {
                  finishSuccess();
                }
              } else {
                failBridge(502, "unavailable", "Family gateway stream closed before response.");
              }
              return;
            }
            if (packet.type === "error") {
              failBridge(502, "unavailable", "Family gateway relay error.");
              return;
            }
            if (packet.type !== "text") {
              failBridge(502, "unavailable", "Unexpected binary gateway frame.");
              return;
            }

            const decoded = decodeServerFrame(packet.data);
            if (Option.isNone(decoded)) {
              failBridge(502, "unavailable", "Malformed family gateway frame.");
              return;
            }

            const serverFrame = decoded.value;
            switch (serverFrame.type) {
              case "response": {
                lastError = null;
                if (!res.headersSent) {
                  res.writeHead(serverFrame.status, serverFrame.headers);
                  res.flushHeaders();
                }
                return;
              }
              case "chunk": {
                const decodedBytes = Buffer.from(serverFrame.data, "base64");
                writeResponseChunk(decodedBytes);
                return;
              }
              case "end": {
                if (draining || pendingChunks.length > 0) {
                  pendingEnd = true;
                  return;
                }
                sendTunnelPacket({ type: "close", code: 1000, reason: "Done" });
                finishSuccess();
                return;
              }
              case "error": {
                failBridge(serverFrame.status, serverFrame.code, serverFrame.message);
                return;
              }
            }
          } catch {
            failBridge(502, "unavailable", "Family gateway decryption or protocol failure.");
          }
        });
      })
      .catch(() => {
        if (!res.writableEnded) {
          writeJsonError(res, 502, "unavailable", "Family gateway bridge error.");
        }
      });
  };

  const ensureBridgeRunning = Effect.fnUntraced(function* () {
    if (bridgeServer !== null && bridgePort !== null && bridgeToken !== null) {
      return { port: bridgePort, token: bridgeToken };
    }
    const tokenBytes = yield* random.randomBytes(32).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- PavraFamilyFailure exposes only a safe code.
      Effect.mapError(() => new PavraFamilyFailure({ code: "unavailable" })),
    );
    const nextToken = `pfgb_${Base64Url.encode(tokenBytes)}`;
    const started = yield* Effect.tryPromise({
      try: () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
          (resolve, reject) => {
            const server = NodeHttp.createServer(handleBridgeHttpRequest);
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (address === null || typeof address === "string") {
                server.close();
                reject(new Error("Invalid bridge listener address."));
                return;
              }
              resolve({ server, port: address.port });
            });
          },
        ),
      catch: () => new PavraFamilyFailure({ code: "unavailable" }),
    });
    bridgeServer = started.server;
    bridgePort = started.port;
    bridgeToken = nextToken;
    return { port: started.port, token: nextToken };
  });

  yield* Effect.addFinalizer(() =>
    Effect.promise(() => stopBridgeServer()).pipe(
      Effect.andThen(PubSub.shutdown(overlayChanges)),
      Effect.ignore,
    ),
  );

  const buildOverlayConfigMap = (): ProviderInstanceConfigMap => {
    const current = syncedState;
    if (current === null || bridgePort === null || bridgeToken === null) {
      return {} as ProviderInstanceConfigMap;
    }
    const map: Record<string, ProviderInstanceConfig> = {};
    for (const channel of current.channels) {
      const instanceId = pavraFamilyProviderInstanceId(channel.id);
      const displayName = current.coordinatorName
        ? `${channel.name} · ${current.coordinatorName}`
        : `${channel.name} · Family`;
      map[instanceId] = {
        driver: CODEX_DRIVER_KIND,
        enabled: true,
        displayName,
        environment: [
          {
            name: "PAVRA_FAMILY_GATEWAY_TOKEN",
            value: bridgeToken,
            sensitive: true,
          },
        ],
        config: {
          homePath: familyGatewayCodexHomePath(stateDir, channel.id),
          launchArgs: buildFamilyGatewayCodexLaunchArgs(bridgePort, channel.id),
          customModels: channel.models.map((model) => model.id),
        },
      };
    }
    return map as ProviderInstanceConfigMap;
  };

  const currentStatus = (): PavraFamilyGatewayLocalResult => {
    const current = syncedState;
    if (current === null) {
      return {
        active: false,
        origin: null,
        coordinatorName: null,
        channelCount: 0,
        syncedInstanceIds: [],
        leaseExpiresAt: null,
        lastError,
        needsResync,
        resyncNonce,
      };
    }
    return {
      active: current.channels.length > 0 && bridgePort !== null,
      origin: current.origin,
      coordinatorName: current.coordinatorName,
      channelCount: current.channels.length,
      syncedInstanceIds: [...current.syncedInstanceIds],
      leaseExpiresAt: current.leaseExpiresAt,
      lastError,
      needsResync,
      resyncNonce,
    };
  };

  const handleLocal = Effect.fn("PavraFamilyGatewayBridge.handleLocal")(function* (
    rawInput: PavraFamilyGatewayLocalInput,
  ): Effect.fn.Return<PavraFamilyGatewayLocalResult, PavraFamilyFailure> {
    const decoded = decodeLocalInput(rawInput);
    if (Option.isNone(decoded)) {
      return yield* new PavraFamilyFailure({ code: "invalid" });
    }
    const input = decoded.value;

    return yield* lock(
      Effect.gen(function* (): Effect.fn.Return<PavraFamilyGatewayLocalResult, PavraFamilyFailure> {
        switch (input.action) {
          case "status":
            return currentStatus();

          case "clear": {
            const removedChannelIds = new Set(
              syncedState?.channels.map((channel) => channel.id) ?? [],
            );
            syncedState = null;
            lastError = null;
            needsResync = false;
            yield* Effect.promise(() => stopBridgeServer());
            yield* PubSub.publish(overlayChanges, undefined);
            yield* Effect.promise(() => cleanupCodexHomes(new Set(), removedChannelIds));
            yield* Effect.promise(() => cleanupStaleStatusCaches(removedChannelIds, true));
            return currentStatus();
          }

          case "sync": {
            const parsedRelay = yield* Effect.try({
              try: () => parsePavraRelayUrl(input.origin),
              catch: () => new PavraFamilyFailure({ code: "invalid" }),
            });
            if (
              parsedRelay === null ||
              parsedRelay.origin !== input.origin ||
              pavraHostId(parsedRelay.publicKey) !== input.hostId
            ) {
              return yield* new PavraFamilyFailure({ code: "invalid" });
            }
            const leaseExpiresAtMs = Date.parse(input.expiresAt);
            if (!Number.isFinite(leaseExpiresAtMs)) {
              return yield* new PavraFamilyFailure({ code: "invalid" });
            }

            const previousChannelIds = new Set(
              syncedState?.channels.map((channel) => channel.id) ?? [],
            );
            const enabledChannels = input.channels.filter((channel) => channel.enabled);
            const activeChannelIds = new Set(enabledChannels.map((channel) => channel.id));
            const removedChannelIds = new Set(
              [...previousChannelIds].filter((channelId) => !activeChannelIds.has(channelId)),
            );

            // Create isolated 0o700 CODEX_HOME directories BEFORE reconciling into ProviderInstanceRegistry.
            yield* Effect.tryPromise({
              try: () => ensureCodexHomes(enabledChannels.map((channel) => channel.id)),
              catch: () => new PavraFamilyFailure({ code: "unavailable" }),
            });

            if (enabledChannels.length > 0) {
              yield* ensureBridgeRunning();
            } else {
              yield* Effect.promise(() => stopBridgeServer());
            }

            const channelsById = new Map(enabledChannels.map((channel) => [channel.id, channel]));
            const syncedInstanceIds = enabledChannels.map((channel) =>
              pavraFamilyProviderInstanceId(channel.id),
            );
            syncedState = {
              origin: input.origin,
              hostId: input.hostId,
              connectUrl: parsedRelay.connectUrl,
              publicKey: parsedRelay.publicKey,
              coordinatorName: input.coordinatorName ?? null,
              deviceId: input.deviceId,
              leaseToken: input.leaseToken,
              leaseExpiresAt: input.expiresAt,
              leaseExpiresAtMs,
              channels: enabledChannels,
              channelsById,
              syncedInstanceIds,
            };
            lastError = null;
            needsResync = false;
            yield* PubSub.publish(overlayChanges, undefined);
            yield* Effect.promise(() => cleanupCodexHomes(activeChannelIds, removedChannelIds));
            yield* Effect.promise(() =>
              cleanupStaleStatusCaches(removedChannelIds, enabledChannels.length === 0),
            );
            return currentStatus();
          }
        }
      }),
    );
  });

  const getOverlayMetadata = (
    instanceId: ProviderInstanceId,
  ): FamilyGatewayOverlayMetadata | undefined => {
    const current = syncedState;
    if (current === null) return undefined;
    for (const channel of current.channels) {
      if (pavraFamilyProviderInstanceId(channel.id) === instanceId) {
        return {
          channel,
          coordinatorName: current.coordinatorName,
          origin: current.origin,
          hostId: current.hostId,
        };
      }
    }
    return undefined;
  };

  const projectProviderSnapshot = <S extends ServerProvider>(
    instanceId: ProviderInstanceId,
    snapshot: S,
  ): S => {
    const metadata = getOverlayMetadata(instanceId);
    return metadata === undefined
      ? snapshot
      : projectFamilyGatewayProviderSnapshot(snapshot, metadata);
  };

  return PavraFamilyGatewayBridge.of({
    handleLocal,
    getOverlayConfigMap: Effect.sync(buildOverlayConfigMap),
    getOverlayMetadata,
    projectProviderSnapshot,
    subscribeOverlayChanges: PubSub.subscribe(overlayChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    bridgePort: Effect.sync(() => bridgePort),
  });
});

export const layer = Layer.effect(PavraFamilyGatewayBridge, make);
