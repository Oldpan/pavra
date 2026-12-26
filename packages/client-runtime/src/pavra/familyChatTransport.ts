// oxlint-disable effecttsgo/global-timers -- Imperative WebSocket handshake, keepalive, request, and backoff timers must arm and clear synchronously.
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { PavraTaskDeliveryName } from "@t3tools/contracts/pavraAssistant";
import {
  PavraFamilyErrorResponse,
  PavraFamilyInvitation,
  type PavraFamilyErrorCode,
} from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_WORKERS_CAPABILITY,
  PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES,
  PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES,
  PAVRA_FAMILY_WS_PROOF_MAX_CHARS,
  PavraFamilyChatMemberCommand,
  PavraFamilyChatOwnerCommand,
  PavraFamilyChatOwnerResult,
  PavraFamilyFileRequest,
  PavraFamilySharedFileMimeType,
  PavraFamilyWsServerFrame,
  pavraFamilyFileProofInput,
  pavraFamilyWsProofInput,
  type PavraFamilyChatEvent,
  type PavraFamilyChatOwnerEvent,
  type PavraFamilyRoomId,
  type PavraFamilySharedFileId,
  type PavraFamilyWsAuthFrame,
  type PavraFamilyWsPingFrame,
  type PavraFamilyWsRequestFrame,
} from "@t3tools/contracts/pavraFamilyChat";
import type { PavraFamilyChatConnectionStatus } from "@t3tools/shared/pavra/familyChatCopy";
import { pavraHostId } from "@t3tools/shared/pavra/relay";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as DpopProof from "../relay/dpopProof.ts";
import { familyErrorCode, PavraFamilyError } from "./family.ts";
import { resolvePavraRandomBytes } from "./random.ts";
import { resolvePavraRelayUrl } from "./url.ts";
import { PavraWebSocket } from "./webSocket.ts";

const STRICT_DECODE_OPTIONS = { onExcessProperty: "error" } as const;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 15_000;
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_BACKOFF_STABLE_RESET_MS = 10_000;
const DEFAULT_FILE_TIMEOUT_MS = 30_000;
const UNSUPPORTED_CLOSE_CODES = new Set([4004, 4404]);
// Exclude generic relay forwarding errors so transient restarts/outages reconnect instead of locking unsupported.
const UNSUPPORTED_REASON_PATTERN =
  /\b404\b|not found|unsupported socket route|unsupported route|upgrade refused|unexpected server response:\s*404/i;
const HEX64_PATTERN = /^[a-f0-9]{64}$/i;

const DEFAULT_CRYPTO_LAYER: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.mergeAll(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
);

const utf8Encoder = new TextEncoder();

const isValidOriginSyntax = Schema.is(PavraFamilyInvitation.fields.origin);
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isPavraFamilyError = Schema.is(PavraFamilyError);
const isAllowedFileMimeType = Schema.is(PavraFamilySharedFileMimeType);
const isSafeSharedFilename = Schema.is(PavraTaskDeliveryName);
const decodeServerFrameStrict = Schema.decodeUnknownOption(
  PavraFamilyWsServerFrame,
  STRICT_DECODE_OPTIONS,
);
const decodeMemberCommandStrict = Schema.decodeUnknownOption(
  PavraFamilyChatMemberCommand,
  STRICT_DECODE_OPTIONS,
);
const decodeOwnerCommandStrict = Schema.decodeUnknownOption(
  PavraFamilyChatOwnerCommand,
  STRICT_DECODE_OPTIONS,
);
const decodeOwnerResultStrict = Schema.decodeUnknownOption(
  PavraFamilyChatOwnerResult,
  STRICT_DECODE_OPTIONS,
);
const decodeFileRequestStrict = Schema.decodeUnknownOption(
  PavraFamilyFileRequest,
  STRICT_DECODE_OPTIONS,
);
const decodeErrorResponseStrict = Schema.decodeUnknownOption(
  PavraFamilyErrorResponse,
  STRICT_DECODE_OPTIONS,
);

export type FamilyChatTransportRole = "member" | "owner";
export type FamilyChatConnectionState = PavraFamilyChatConnectionStatus;

export type FamilyChatCommandResult<TCommand extends PavraFamilyChatOwnerCommand> = Extract<
  PavraFamilyChatOwnerResult,
  { readonly command: TCommand["command"] }
>;

export interface DownloadedFamilyFile {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly sha256: string;
  readonly filename?: string | undefined;
}

export interface FamilyChatTransportListeners {
  readonly onStateChange?: (state: FamilyChatConnectionState) => void;
  readonly onCapabilitiesChange?: () => void;
  readonly onEvent?: (event: PavraFamilyChatEvent) => void;
}

export interface FamilyChatTransport<
  TCommand extends PavraFamilyChatOwnerCommand = PavraFamilyChatMemberCommand,
> {
  readonly role: FamilyChatTransportRole;
  readonly getState: () => FamilyChatConnectionState;
  readonly isChatSupported: () => boolean;
  readonly isWorkersSupported?: () => boolean;
  readonly start: () => void;
  readonly stop: () => void;
  readonly reconnect: () => void;
  readonly setNetworkOnline?: (online: boolean) => void;
  readonly setAppActive?: (active: boolean) => void;
  readonly subscribe: (listeners: FamilyChatTransportListeners) => () => void;
  readonly send: <C extends TCommand>(
    command: C,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<FamilyChatCommandResult<C>>;
  readonly downloadFile: (input: {
    readonly roomId: PavraFamilyRoomId;
    readonly fileId: PavraFamilySharedFileId;
    readonly expectedSha256?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<DownloadedFamilyFile>;
}

export interface FamilyChatWebSocketLike {
  readonly readyState: number;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface MemberFamilyChatTransportOptions<KeyError = unknown> {
  readonly origin: string;
  readonly deviceId: string;
  readonly loadKey: () => Effect.Effect<DpopProof.DpopProofKey, KeyError>;
  readonly cryptoLayer?: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> | undefined;
  readonly createWebSocket?: ((url: string) => FamilyChatWebSocketLike) | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly probeHostReachable?: (() => Promise<"active" | "revoked" | "unreachable">) | undefined;
  readonly random?: (() => number) | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly pingIntervalMs?: number | undefined;
  readonly pongTimeoutMs?: number | undefined;
  readonly backoffBaseMs?: number | undefined;
  readonly backoffMaxMs?: number | undefined;
  readonly backoffStableResetMs?: number | undefined;
  readonly fileTimeoutMs?: number | undefined;
}

export interface DownloadPavraFamilyFileOptions<KeyError = unknown> {
  readonly origin: string;
  readonly deviceId: string;
  readonly roomId: PavraFamilyRoomId;
  readonly fileId: PavraFamilySharedFileId;
  readonly expectedSha256?: string | undefined;
  readonly loadKey: () => Effect.Effect<DpopProof.DpopProofKey, KeyError>;
  readonly cryptoLayer?: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface OwnerFamilyChatSubscribeHandlers {
  readonly onEvent: (event: PavraFamilyChatOwnerEvent) => void;
  readonly onConnected: () => void;
  readonly onDisconnected: (error?: unknown) => void;
}

export interface OwnerFamilyChatTransportOptions {
  readonly chatSupported: boolean;
  readonly workersSupported?: boolean | undefined;
  readonly executeCommand: (
    command: PavraFamilyChatOwnerCommand,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<PavraFamilyChatOwnerResult>;
  readonly subscribeEvents: (
    handlers: OwnerFamilyChatSubscribeHandlers,
    options?: { readonly supportsWorkers?: boolean | undefined },
  ) => () => void;
  readonly cryptoLayer?: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> | undefined;
}

export interface OwnerFamilyChatTransport extends FamilyChatTransport<PavraFamilyChatOwnerCommand> {
  readonly setChatSupported: (supported: boolean) => void;
  readonly setWorkersSupported: (supported: boolean) => void;
}

interface ValidatedOriginEndpoints {
  readonly origin: string;
  readonly hostId: string;
  readonly wsDialUrl: string;
  readonly canonicalWsHtu: string;
  readonly fileUrl: string;
}

function familyError(code: PavraFamilyErrorCode): PavraFamilyError {
  return new PavraFamilyError({ code });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function defaultJitterFraction(): number {
  const bytes = resolvePavraRandomBytes()(4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, 4);
  return view.getUint32(0, false) / 0x1_0000_0000;
}

function parseValidatedOrigin(origin: string): ValidatedOriginEndpoints | null {
  if (!isValidOriginSyntax(origin)) return null;
  try {
    const httpResolved = resolvePavraRelayUrl(origin, "http");
    if (
      httpResolved === null ||
      httpResolved.origin !== origin ||
      httpResolved.path !== "/" ||
      httpResolved.url !== `${origin}/`
    ) {
      return null;
    }
    const wsResolved = resolvePavraRelayUrl(`${origin}${PAVRA_FAMILY_CHAT_WS_PATH}`, "ws");
    if (wsResolved === null || wsResolved.origin !== origin) {
      return null;
    }
    return {
      origin: httpResolved.origin,
      hostId: pavraHostId(httpResolved.publicKey),
      wsDialUrl: wsResolved.url,
      // Pin canonical DPoP htu to https://<host>.pavra.invalid/ws/pavra-family (never wss://).
      canonicalWsHtu: `${httpResolved.origin}${PAVRA_FAMILY_CHAT_WS_PATH}`,
      fileUrl: `${httpResolved.origin}${PAVRA_FAMILY_FILE_PATH}`,
    };
  } catch {
    return null;
  }
}

function parseNormalizedMimeType(headerValue: string | null): string | null {
  if (headerValue === null) return null;
  const mediaType = headerValue.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return isAllowedFileMimeType(mediaType) ? mediaType : null;
}

function parseSafeDispositionFilename(headerValue: string | null): string | undefined {
  if (headerValue === null) return undefined;
  const rfc5987 = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(headerValue);
  let candidate: string | undefined;
  if (rfc5987?.[1] !== undefined) {
    try {
      candidate = decodeURIComponent(rfc5987[1].trim());
    } catch {
      candidate = undefined;
    }
  }
  if (candidate === undefined) {
    const quoted = /filename\s*=\s*"([^"\r\n]+)"/i.exec(headerValue);
    candidate = quoted?.[1]?.trim();
  }
  if (candidate === undefined || candidate.length === 0) return undefined;
  return isSafeSharedFilename(candidate) ? candidate : undefined;
}

function extractMessageData(event: unknown): unknown {
  if (typeof event === "object" && event !== null && "data" in event) {
    return (event as { readonly data?: unknown }).data;
  }
  return undefined;
}

function extractCloseInfo(event: unknown): { readonly code: number; readonly reason: string } {
  if (typeof event === "object" && event !== null) {
    const record = event as { readonly code?: unknown; readonly reason?: unknown };
    return {
      code: typeof record.code === "number" ? record.code : 1006,
      reason: typeof record.reason === "string" ? record.reason : "",
    };
  }
  return { code: 1006, reason: "" };
}

function extractErrorMessage(event: unknown): string {
  if (typeof event === "string") return event;
  if (event instanceof Error) return event.message;
  if (typeof event === "object" && event !== null) {
    const record = event as { readonly message?: unknown; readonly error?: unknown };
    if (typeof record.message === "string" && record.message.length > 0) return record.message;
    if (record.error instanceof Error) return record.error.message;
  }
  return "";
}

function isExplicitUnsupportedUpgrade(code: number, reason: string, lastError: string): boolean {
  if (UNSUPPORTED_CLOSE_CODES.has(code)) return true;
  if (UNSUPPORTED_REASON_PATTERN.test(reason)) return true;
  if (UNSUPPORTED_REASON_PATTERN.test(lastError)) return true;
  return false;
}

async function computeSha256Hex(
  bytes: Uint8Array,
  cryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom>,
): Promise<string> {
  try {
    return (
      await Effect.runPromise(
        Digest.Digest.pipe(
          Effect.flatMap((digest) => digest.digestHex(Digest.sha256, bytes)),
          Effect.provide(cryptoLayer),
        ),
      )
    ).toLowerCase();
  } catch {
    throw familyError("unavailable");
  }
}

async function nextUuidV4(
  cryptoLayer: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom>,
): Promise<string> {
  try {
    return await Effect.runPromise(
      SecureRandom.SecureRandom.pipe(
        Effect.flatMap((rng) => rng.uuidV4()),
        Effect.provide(cryptoLayer),
      ),
    );
  } catch {
    throw familyError("unavailable");
  }
}

function currentTimeMs(): number {
  return Effect.runSync(Clock.currentTimeMillis);
}

function normalizeOwnerCommandError(error: unknown): PavraFamilyError {
  if (isPavraFamilyError(error)) return error;
  if (isAuthorizationError(error)) return familyError("denied");
  const code = familyErrorCode(error);
  return familyError(code);
}

export async function downloadPavraFamilyFile<KeyError = unknown>(
  options: DownloadPavraFamilyFileOptions<KeyError>,
): Promise<DownloadedFamilyFile> {
  const endpoints = parseValidatedOrigin(options.origin);
  if (endpoints === null || !isUuid(options.deviceId)) {
    throw familyError("invalid");
  }
  const expectedSha256 =
    options.expectedSha256 === undefined ? undefined : options.expectedSha256.trim().toLowerCase();
  if (expectedSha256 !== undefined && !HEX64_PATTERN.test(expectedSha256)) {
    throw familyError("invalid");
  }

  const decodedReq = decodeFileRequestStrict({
    hostId: endpoints.hostId,
    deviceId: options.deviceId,
    roomId: options.roomId,
    fileId: options.fileId,
  });
  if (Option.isNone(decodedReq)) {
    throw familyError("invalid");
  }

  const rawBody = JSON.stringify(decodedReq.value);
  if (utf8ByteLength(rawBody) > PAVRA_FAMILY_FILE_REQ_MAX_BYTES) {
    throw familyError("invalid");
  }

  const cryptoLayer = options.cryptoLayer ?? DEFAULT_CRYPTO_LAYER;
  let key: DpopProof.DpopProofKey;
  try {
    key = await Effect.runPromise(Effect.suspend(() => options.loadKey()));
  } catch {
    throw familyError("unavailable");
  }

  let proof: string;
  try {
    proof = await Effect.runPromise(
      DpopProof.createProof({
        method: "POST",
        url: endpoints.fileUrl,
        accessToken: pavraFamilyFileProofInput(rawBody),
        key,
      }).pipe(Effect.provide(cryptoLayer)),
    );
  } catch {
    throw familyError("unavailable");
  }

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      throw familyError("unavailable");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timeoutMs = positiveMs(options.timeoutMs, DEFAULT_FILE_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  let response: Response;
  try {
    response = await fetchImpl(endpoints.fileUrl, {
      method: "POST",
      headers: {
        accept: "*/*",
        "content-type": "application/json",
        dpop: proof,
      },
      body: rawBody,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    throw familyError("unavailable");
  }

  try {
    const redirected =
      response.redirected || (response.url !== "" && response.url !== endpoints.fileUrl);
    if (redirected) {
      throw familyError("unavailable");
    }

    if (response.status >= 400 && response.status < 500) {
      const errorText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(errorText);
      } catch {
        parsed = null;
      }
      const decodedError = isPlainObject(parsed)
        ? decodeErrorResponseStrict(parsed)
        : Option.none();
      if (Option.isSome(decodedError)) {
        throw familyError(decodedError.value.error);
      }
      throw familyError("unavailable");
    }

    if (response.status !== 200) {
      throw familyError("unavailable");
    }

    const mimeType = parseNormalizedMimeType(response.headers.get("content-type"));
    if (mimeType === null) {
      throw familyError("unavailable");
    }

    const declaredLengthRaw = response.headers.get("content-length")?.trim() ?? "";
    if (declaredLengthRaw.length > 0) {
      if (!/^\d+$/.test(declaredLengthRaw)) {
        throw familyError("limit");
      }
      const declaredLength = Number(declaredLengthRaw);
      if (
        !Number.isSafeInteger(declaredLength) ||
        declaredLength < 1 ||
        declaredLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES
      ) {
        throw familyError("limit");
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength < 1 || bytes.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
      throw familyError("limit");
    }

    const sha256 = await computeSha256Hex(bytes, cryptoLayer);
    if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
      throw familyError("unavailable");
    }

    const filename = parseSafeDispositionFilename(response.headers.get("content-disposition"));
    return {
      bytes,
      mimeType,
      sha256,
      ...(filename !== undefined ? { filename } : {}),
    };
  } catch (error) {
    if (isPavraFamilyError(error)) throw error;
    throw familyError("unavailable");
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

interface PendingMemberRequest {
  readonly expectedCommand: PavraFamilyChatMemberCommand["command"];
  readonly resolve: (result: PavraFamilyChatOwnerResult) => void;
  readonly reject: (error: PavraFamilyError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

export function createMemberFamilyChatTransport<KeyError = unknown>(
  options: MemberFamilyChatTransportOptions<KeyError>,
): FamilyChatTransport<PavraFamilyChatMemberCommand> {
  const endpoints = parseValidatedOrigin(options.origin);
  if (endpoints === null || !isUuid(options.deviceId)) {
    throw familyError("invalid");
  }
  const validatedEndpoints = endpoints;
  const cryptoLayer = options.cryptoLayer ?? DEFAULT_CRYPTO_LAYER;
  const createWebSocket =
    options.createWebSocket ?? ((url: string): FamilyChatWebSocketLike => new PavraWebSocket(url));
  const randomFraction = options.random ?? defaultJitterFraction;

  const handshakeTimeoutMs = positiveMs(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
  const requestTimeoutMs = positiveMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const pingIntervalMs = positiveMs(options.pingIntervalMs, DEFAULT_PING_INTERVAL_MS);
  const pongTimeoutMs = positiveMs(options.pongTimeoutMs, DEFAULT_PONG_TIMEOUT_MS);
  const backoffBaseMs = positiveMs(options.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS);
  const backoffMaxMs = positiveMs(options.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS);
  const backoffStableResetMs = positiveMs(
    options.backoffStableResetMs,
    DEFAULT_BACKOFF_STABLE_RESET_MS,
  );

  const listeners = new Set<FamilyChatTransportListeners>();
  const pendingRequests = new Map<string, PendingMemberRequest>();

  let state: FamilyChatConnectionState = "offline";
  let chatSupported = true;
  let workersSupported = false;
  let started = false;
  let revoked = false;
  let everAuthenticated = false;
  let networkOnline = true;
  let appActive = true;
  let connectionGeneration = 0;
  let backoffAttempt = 0;

  let activeSocket: FamilyChatWebSocketLike | null = null;
  let activeCleanup: (() => void) | null = null;
  let socketPhase: "idle" | "opening" | "awaiting-challenge" | "authenticating" | "authenticated" =
    "idle";
  let authFrameSent = false;

  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let stableResetTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let cachedKey: DpopProof.DpopProofKey | null = null;
  let loadingKey: Promise<DpopProof.DpopProofKey> | null = null;

  function emitState(next: FamilyChatConnectionState): void {
    if (state === next) return;
    state = next;
    for (const listener of Array.from(listeners)) {
      listener.onStateChange?.(next);
    }
  }

  function emitCapabilitiesChange(): void {
    for (const listener of Array.from(listeners)) {
      listener.onCapabilitiesChange?.();
    }
  }

  function emitEvent(event: PavraFamilyChatEvent): void {
    for (const listener of Array.from(listeners)) {
      listener.onEvent?.(event);
    }
  }

  function clearSocketTimers(): void {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    if (stableResetTimer !== null) {
      clearTimeout(stableResetTimer);
      stableResetTimer = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function rejectAllPending(code: PavraFamilyErrorCode): void {
    const entries = [...pendingRequests.values()];
    pendingRequests.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.reject(familyError(code));
    }
  }

  function detachSocket(closeCode?: number): void {
    clearSocketTimers();
    const socket = activeSocket;
    const cleanup = activeCleanup;
    activeSocket = null;
    activeCleanup = null;
    socketPhase = "idle";
    authFrameSent = false;
    cleanup?.();
    if (socket !== null && closeCode !== undefined) {
      try {
        socket.close(closeCode);
      } catch {
        // Ignore errors closing an already-closed socket.
      }
    }
  }

  function enterRevoked(): void {
    if (revoked) return;
    revoked = true;
    started = false;
    connectionGeneration += 1;
    clearReconnectTimer();
    detachSocket(1000);
    cachedKey = null;
    loadingKey = null;
    rejectAllPending("revoked");
    emitState("revoked");
    emitEvent({ type: "revoked" });
  }

  function enterUnsupported(): void {
    const hadWorkers = workersSupported;
    chatSupported = false;
    workersSupported = false;
    connectionGeneration += 1;
    clearReconnectTimer();
    detachSocket(1000);
    rejectAllPending("unavailable");
    if (hadWorkers) emitCapabilitiesChange();
    emitState("unsupported");
  }

  async function resolveProofKey(): Promise<DpopProof.DpopProofKey> {
    if (cachedKey !== null) return cachedKey;
    if (loadingKey !== null) return loadingKey;
    const keyGen = connectionGeneration;
    const pending = Effect.runPromise(Effect.suspend(() => options.loadKey()))
      .then(
        (key) => {
          if (!revoked && keyGen === connectionGeneration) cachedKey = key;
          return key;
        },
        () => {
          throw familyError("unavailable");
        },
      )
      .finally(() => {
        if (loadingKey === pending) loadingKey = null;
      });
    loadingKey = pending;
    return pending;
  }

  function computeBackoffDelayMs(): number {
    const exponent = Math.min(backoffAttempt, 10);
    const raw = Math.min(backoffMaxMs, backoffBaseMs * 2 ** exponent);
    const clampedRandom = Math.max(0, Math.min(1, randomFraction()));
    return Math.max(1, Math.round(raw * (0.5 + 0.5 * clampedRandom)));
  }

  function scheduleReconnect(): void {
    if (!started || revoked || !chatSupported) return;
    if (!networkOnline || !appActive) {
      clearReconnectTimer();
      emitState("offline");
      return;
    }
    if (reconnectTimer !== null) return;
    const delayMs = computeBackoffDelayMs();
    backoffAttempt += 1;
    emitState("reconnecting");
    const gen = connectionGeneration;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!started || revoked || !chatSupported || gen !== connectionGeneration) return;
      if (!networkOnline || !appActive) {
        emitState("offline");
        return;
      }
      openConnection();
    }, delayMs);
  }

  function sendTextFrame(socket: FamilyChatWebSocketLike, serialized: string): boolean {
    if (utf8ByteLength(serialized) > PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES) {
      return false;
    }
    try {
      socket.send(serialized);
      return true;
    } catch {
      return false;
    }
  }

  function sendPing(socket: FamilyChatWebSocketLike, gen: number): void {
    if (
      socket !== activeSocket ||
      gen !== connectionGeneration ||
      socketPhase !== "authenticated"
    ) {
      return;
    }
    if (pongTimer !== null) return;
    const frame: PavraFamilyWsPingFrame = { type: "ping", ts: currentTimeMs() };
    const serialized = JSON.stringify(frame);
    if (!sendTextFrame(socket, serialized)) {
      handleSocketDropped(gen, 1006, "", "", true);
      return;
    }
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (socket !== activeSocket || gen !== connectionGeneration) return;
      detachSocket(1000);
      rejectAllPending("unavailable");
      scheduleReconnect();
    }, pongTimeoutMs);
  }

  function clearPongTimer(): void {
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  }

  function probeOfflineRevocation(gen: number): void {
    if (options.probeHostReachable === undefined) return;
    void options.probeHostReachable().then(
      (probeResult) => {
        if (gen !== connectionGeneration || revoked) return;
        if (probeResult === "revoked") {
          enterRevoked();
        }
      },
      () => {
        // Keep offline state until explicit reconnect wakeup.
      },
    );
  }

  function handleSocketDropped(
    gen: number,
    code: number,
    reason: string,
    lastError: string,
    hadOpened: boolean,
  ): void {
    if (gen !== connectionGeneration || revoked) return;
    detachSocket();
    rejectAllPending("unavailable");

    if (code === PAVRA_FAMILY_WS_CLOSE_REVOKED) {
      enterRevoked();
      return;
    }
    if (!started) {
      emitState("offline");
      return;
    }
    if (code === PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED) {
      // Auth failures wait for an explicit wakeup, but probe Phase 2 status to detect offline revocation.
      emitState("offline");
      probeOfflineRevocation(gen);
      return;
    }

    if (!hadOpened && !everAuthenticated) {
      if (isExplicitUnsupportedUpgrade(code, reason, lastError)) {
        enterUnsupported();
        return;
      }
      if (options.probeHostReachable !== undefined) {
        const probeGen = gen;
        void options.probeHostReachable().then(
          (probeResult) => {
            if (probeGen !== connectionGeneration || revoked || !started) return;
            if (probeResult === "revoked") {
              enterRevoked();
              return;
            }
            if (probeResult === "active") {
              enterUnsupported();
              return;
            }
            scheduleReconnect();
          },
          () => {
            if (probeGen !== connectionGeneration || revoked || !started) return;
            scheduleReconnect();
          },
        );
        return;
      }
    }

    scheduleReconnect();
  }

  async function handleChallenge(
    socket: FamilyChatWebSocketLike,
    gen: number,
    hostId: string,
    nonce: string,
    advertiseWorkers: boolean,
  ): Promise<void> {
    if (socket !== activeSocket || gen !== connectionGeneration || authFrameSent) return;
    if (hostId !== validatedEndpoints.hostId) {
      detachSocket(1008);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }
    authFrameSent = true;
    socketPhase = "authenticating";

    let proof: string;
    try {
      const key = await resolveProofKey();
      proof = await Effect.runPromise(
        DpopProof.createProof({
          method: "GET",
          url: validatedEndpoints.canonicalWsHtu,
          accessToken: pavraFamilyWsProofInput(validatedEndpoints.hostId, options.deviceId, nonce),
          key,
        }).pipe(Effect.provide(cryptoLayer)),
      );
    } catch {
      if (socket !== activeSocket || gen !== connectionGeneration) return;
      detachSocket(1000);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }

    if (socket !== activeSocket || gen !== connectionGeneration || revoked) return;
    if (proof.length > PAVRA_FAMILY_WS_PROOF_MAX_CHARS) {
      detachSocket(1008);
      rejectAllPending("unavailable");
      emitState("offline");
      return;
    }

    // Only advertise `family-workers-v1` when the server's challenge announced it; older 2.12.0
    // servers strictly reject unknown fields in the auth frame.
    const authFrame: PavraFamilyWsAuthFrame = {
      type: "auth",
      hostId: validatedEndpoints.hostId,
      deviceId: options.deviceId,
      proof,
      ...(advertiseWorkers ? { capabilities: [PAVRA_FAMILY_WORKERS_CAPABILITY] } : {}),
    };
    const serialized = JSON.stringify(authFrame);
    if (!sendTextFrame(socket, serialized)) {
      detachSocket(1008);
      rejectAllPending("unavailable");
      scheduleReconnect();
    }
  }

  function handleInboundFrame(socket: FamilyChatWebSocketLike, gen: number, data: unknown): void {
    if (socket !== activeSocket || gen !== connectionGeneration || revoked) return;

    // Reject binary frames immediately per protocol invariants.
    if (typeof data !== "string") {
      detachSocket(1003);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }

    // Enforce bounded server -> client frame cap (512 KiB).
    if (utf8ByteLength(data) > PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES) {
      detachSocket(1009);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      detachSocket(1008);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }

    if (
      socketPhase === "awaiting-challenge" &&
      isPlainObject(parsed) &&
      parsed.type === "challenge"
    ) {
      const version = parsed.protocolVersion;
      const capabilities = parsed.capabilities;
      if (
        version !== PAVRA_FAMILY_CHAT_PROTOCOL_VERSION ||
        !Array.isArray(capabilities) ||
        !capabilities.includes(PAVRA_FAMILY_CHAT_CAPABILITY)
      ) {
        enterUnsupported();
        return;
      }
    }

    const decoded = decodeServerFrameStrict(parsed);
    if (Option.isNone(decoded)) {
      detachSocket(1008);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }
    const frame = decoded.value;

    if (frame.type === "event" && frame.event.type === "revoked") {
      enterRevoked();
      return;
    }

    if (socketPhase === "awaiting-challenge") {
      if (frame.type !== "challenge") {
        detachSocket(1008);
        rejectAllPending("unavailable");
        scheduleReconnect();
        return;
      }
      const nextWorkersSupported = frame.capabilities.includes(PAVRA_FAMILY_WORKERS_CAPABILITY);
      if (workersSupported !== nextWorkersSupported) {
        workersSupported = nextWorkersSupported;
        emitCapabilitiesChange();
      }
      void handleChallenge(socket, gen, frame.hostId, frame.nonce, nextWorkersSupported);
      return;
    }

    if (socketPhase === "authenticating") {
      if (frame.type === "authOk") {
        if (frame.deviceId !== options.deviceId) {
          detachSocket(1008);
          rejectAllPending("unavailable");
          scheduleReconnect();
          return;
        }
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        socketPhase = "authenticated";
        everAuthenticated = true;
        chatSupported = true;
        emitState("connected");
        stableResetTimer = setTimeout(() => {
          stableResetTimer = null;
          if (
            socket === activeSocket &&
            gen === connectionGeneration &&
            socketPhase === "authenticated"
          ) {
            backoffAttempt = 0;
          }
        }, backoffStableResetMs);
        pingTimer = setInterval(() => sendPing(socket, gen), pingIntervalMs);
        return;
      }
      if (frame.type === "authError") {
        if (frame.error === "revoked") {
          enterRevoked();
          return;
        }
        detachSocket(1000);
        rejectAllPending(frame.error);
        emitState("offline");
        if (frame.error === "denied") {
          probeOfflineRevocation(gen);
        }
        return;
      }
      detachSocket(1008);
      rejectAllPending("unavailable");
      scheduleReconnect();
      return;
    }

    if (socketPhase !== "authenticated") {
      detachSocket(1008);
      return;
    }

    clearPongTimer();

    switch (frame.type) {
      case "pong":
        return;
      case "event":
        emitEvent(frame.event);
        return;
      case "res": {
        const pending = pendingRequests.get(frame.requestId);
        if (pending === undefined) return;
        pendingRequests.delete(frame.requestId);
        clearTimeout(pending.timer);
        pending.cleanupAbort();
        if (frame.ok) {
          if (frame.result.command !== pending.expectedCommand) {
            pending.reject(familyError("unavailable"));
            return;
          }
          pending.resolve(frame.result);
        } else {
          pending.reject(familyError(frame.error));
          if (frame.error === "revoked") {
            enterRevoked();
          }
        }
        return;
      }
      case "challenge":
      case "authOk":
      case "authError":
        detachSocket(1008);
        rejectAllPending("unavailable");
        scheduleReconnect();
        return;
    }
  }

  function openConnection(): void {
    if (!started || revoked || !chatSupported) return;
    if (!networkOnline || !appActive) {
      emitState("offline");
      return;
    }

    clearReconnectTimer();
    detachSocket(1000);
    connectionGeneration += 1;
    const gen = connectionGeneration;
    emitState(everAuthenticated ? "reconnecting" : "connecting");

    let socket: FamilyChatWebSocketLike;
    try {
      socket = createWebSocket(validatedEndpoints.wsDialUrl);
    } catch (error) {
      handleSocketDropped(gen, 1006, "", extractErrorMessage(error), false);
      return;
    }

    activeSocket = socket;
    socketPhase = "opening";
    authFrameSent = false;
    let opened = false;
    let lastErrorMessage = "";

    const onOpen = () => {
      if (socket !== activeSocket || gen !== connectionGeneration || revoked) return;
      opened = true;
      socketPhase = "awaiting-challenge";
    };

    const onMessage = (event: unknown) => {
      handleInboundFrame(socket, gen, extractMessageData(event));
    };

    const onError = (event: unknown) => {
      const msg = extractErrorMessage(event);
      if (msg.length > 0) lastErrorMessage = msg;
    };

    const onClose = (event: unknown) => {
      const info = extractCloseInfo(event);
      handleSocketDropped(gen, info.code, info.reason, lastErrorMessage, opened);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);

    activeCleanup = () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (socket !== activeSocket || gen !== connectionGeneration) return;
      detachSocket(1000);
      rejectAllPending("unavailable");
      scheduleReconnect();
    }, handshakeTimeoutMs);
  }

  return {
    role: "member",
    getState: () => state,
    isChatSupported: () => chatSupported,
    isWorkersSupported: () => chatSupported && workersSupported,
    start: () => {
      if (revoked) return;
      if (started) return;
      started = true;
      if (!chatSupported) {
        emitState("unsupported");
        return;
      }
      openConnection();
    },
    stop: () => {
      started = false;
      connectionGeneration += 1;
      clearReconnectTimer();
      detachSocket(1000);
      rejectAllPending("unavailable");
      if (!revoked) {
        emitState(chatSupported ? "offline" : "unsupported");
      }
    },
    reconnect: () => {
      if (revoked) return;
      started = true;
      chatSupported = true;
      backoffAttempt = 0;
      clearReconnectTimer();
      if (!networkOnline || !appActive) {
        emitState("offline");
        return;
      }
      openConnection();
    },
    setNetworkOnline: (online: boolean) => {
      networkOnline = online;
      if (revoked || !started || !chatSupported) return;
      if (!online) {
        clearReconnectTimer();
        if (socketPhase !== "authenticated") {
          detachSocket(1000);
          rejectAllPending("unavailable");
          emitState("offline");
        }
        return;
      }
      if (socketPhase === "authenticated" && activeSocket !== null) {
        sendPing(activeSocket, connectionGeneration);
      } else if (activeSocket === null) {
        backoffAttempt = 0;
        openConnection();
      }
    },
    setAppActive: (active: boolean) => {
      appActive = active;
      if (revoked || !started || !chatSupported) return;
      if (!active) {
        clearReconnectTimer();
        return;
      }
      if (socketPhase === "authenticated" && activeSocket !== null) {
        sendPing(activeSocket, connectionGeneration);
      } else if (activeSocket === null && networkOnline) {
        backoffAttempt = 0;
        openConnection();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: async <C extends PavraFamilyChatMemberCommand>(
      command: C,
      sendOptions?: { readonly signal?: AbortSignal | undefined },
    ): Promise<FamilyChatCommandResult<C>> => {
      if (revoked) throw familyError("revoked");
      try {
        if (utf8ByteLength(JSON.stringify(command)) > PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES) {
          throw familyError("invalid");
        }
      } catch (error) {
        if (isPavraFamilyError(error)) throw error;
        throw familyError("invalid");
      }
      const decodedCommand = decodeMemberCommandStrict(command);
      if (Option.isNone(decodedCommand)) {
        throw familyError("invalid");
      }
      if (sendOptions?.signal?.aborted) {
        throw familyError("unavailable");
      }
      if (socketPhase !== "authenticated" || activeSocket === null) {
        throw familyError("unavailable");
      }

      const socket = activeSocket;
      const gen = connectionGeneration;
      const requestId = await nextUuidV4(cryptoLayer);
      if (revoked) throw familyError("revoked");
      if (sendOptions?.signal?.aborted) throw familyError("unavailable");
      if (
        socket !== activeSocket ||
        gen !== connectionGeneration ||
        socketPhase !== "authenticated"
      ) {
        throw familyError("unavailable");
      }

      const frame: PavraFamilyWsRequestFrame = {
        type: "req",
        requestId,
        payload: decodedCommand.value,
      };
      const serialized = JSON.stringify(frame);
      if (utf8ByteLength(serialized) > PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES) {
        throw familyError("invalid");
      }

      return new Promise<FamilyChatCommandResult<C>>((resolve, reject) => {
        const externalSignal = sendOptions?.signal;
        const onAbort = () => {
          const entry = pendingRequests.get(requestId);
          if (entry === undefined) return;
          pendingRequests.delete(requestId);
          clearTimeout(entry.timer);
          entry.reject(familyError("unavailable"));
        };
        if (externalSignal !== undefined) {
          externalSignal.addEventListener("abort", onAbort, { once: true });
        }
        const timer = setTimeout(() => {
          const entry = pendingRequests.get(requestId);
          if (entry === undefined) return;
          pendingRequests.delete(requestId);
          entry.cleanupAbort();
          entry.reject(familyError("unavailable"));
        }, requestTimeoutMs);

        pendingRequests.set(requestId, {
          expectedCommand: decodedCommand.value.command,
          resolve: (result) => resolve(result as FamilyChatCommandResult<C>),
          reject,
          timer,
          cleanupAbort: () => externalSignal?.removeEventListener("abort", onAbort),
        });

        if (!sendTextFrame(socket, serialized)) {
          const entry = pendingRequests.get(requestId);
          if (entry !== undefined) {
            pendingRequests.delete(requestId);
            clearTimeout(entry.timer);
            entry.cleanupAbort();
          }
          reject(familyError("unavailable"));
        }
      });
    },
    downloadFile: async ({ roomId, fileId, expectedSha256, signal }) => {
      if (revoked) throw familyError("revoked");
      try {
        return await downloadPavraFamilyFile({
          origin: validatedEndpoints.origin,
          deviceId: options.deviceId,
          roomId,
          fileId,
          expectedSha256,
          loadKey: options.loadKey,
          cryptoLayer,
          fetch: options.fetch,
          timeoutMs: options.fileTimeoutMs,
          signal,
        });
      } catch (error) {
        if (familyErrorCode(error) === "revoked") {
          enterRevoked();
        }
        throw error;
      }
    },
  };
}

export function createOwnerFamilyChatTransport(
  options: OwnerFamilyChatTransportOptions,
): OwnerFamilyChatTransport {
  const cryptoLayer = options.cryptoLayer ?? DEFAULT_CRYPTO_LAYER;
  const listeners = new Set<FamilyChatTransportListeners>();
  const inFlightControllers = new Set<AbortController>();

  let chatSupported = options.chatSupported;
  let workersSupported = options.workersSupported ?? false;
  let state: FamilyChatConnectionState = chatSupported ? "offline" : "unsupported";
  let started = false;
  let unsubscribeStream: (() => void) | null = null;
  let streamGeneration = 0;

  function emitState(next: FamilyChatConnectionState): void {
    if (state === next) return;
    state = next;
    for (const listener of Array.from(listeners)) {
      listener.onStateChange?.(next);
    }
  }

  function emitCapabilitiesChange(): void {
    for (const listener of Array.from(listeners)) {
      listener.onCapabilitiesChange?.();
    }
  }

  function emitEvent(event: PavraFamilyChatEvent): void {
    for (const listener of Array.from(listeners)) {
      listener.onEvent?.(event);
    }
  }

  function abortInFlight(): void {
    for (const controller of Array.from(inFlightControllers)) {
      controller.abort();
    }
    inFlightControllers.clear();
  }

  function closeStream(): void {
    streamGeneration += 1;
    const stop = unsubscribeStream;
    unsubscribeStream = null;
    stop?.();
  }

  function openStream(): void {
    if (!started) return;
    if (!chatSupported) {
      closeStream();
      emitState("unsupported");
      return;
    }
    closeStream();
    const gen = streamGeneration;
    emitState("connecting");
    try {
      unsubscribeStream = options.subscribeEvents(
        {
          onConnected: () => {
            if (gen !== streamGeneration || !started || !chatSupported) return;
            emitState("connected");
          },
          onEvent: (event) => {
            if (gen !== streamGeneration || !started || !chatSupported) return;
            emitEvent(event);
          },
          onDisconnected: (error) => {
            if (gen !== streamGeneration || !started || !chatSupported) return;
            if (error !== undefined && isAuthorizationError(error)) {
              emitState("offline");
              return;
            }
            emitState("reconnecting");
          },
        },
        { supportsWorkers: workersSupported },
      );
    } catch {
      if (gen === streamGeneration && started && chatSupported) {
        emitState("offline");
      }
    }
  }

  async function sendCommand<C extends PavraFamilyChatOwnerCommand>(
    command: C,
    sendOptions?: { readonly signal?: AbortSignal | undefined },
  ): Promise<FamilyChatCommandResult<C>> {
    if (!chatSupported) {
      throw familyError("unavailable");
    }
    const decodedCommand = decodeOwnerCommandStrict(command);
    if (Option.isNone(decodedCommand)) {
      throw familyError("invalid");
    }
    if (sendOptions?.signal?.aborted) {
      throw familyError("unavailable");
    }

    const controller = new AbortController();
    inFlightControllers.add(controller);
    const externalSignal = sendOptions?.signal;
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      // Only send `supportsWorkers: true` when the server advertises `pavraFamilyWorkers`,
      // keeping requests strictly compatible with 2.12.0 coordinators that reject excess keys.
      const outgoingCommand: PavraFamilyChatOwnerCommand =
        workersSupported &&
        (decodedCommand.value.command === "sync" ||
          decodedCommand.value.command === "getMessages" ||
          decodedCommand.value.command === "setAssistantEnabled" ||
          decodedCommand.value.command === "updateGroupParticipants")
          ? { ...decodedCommand.value, supportsWorkers: true }
          : decodedCommand.value;
      const rawResult = await options.executeCommand(outgoingCommand, {
        signal: controller.signal,
      });
      const decodedResult = decodeOwnerResultStrict(rawResult);
      if (
        Option.isNone(decodedResult) ||
        decodedResult.value.command !== decodedCommand.value.command
      ) {
        throw familyError("unavailable");
      }
      return decodedResult.value as FamilyChatCommandResult<C>;
    } catch (error) {
      throw normalizeOwnerCommandError(error);
    } finally {
      inFlightControllers.delete(controller);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    role: "owner",
    getState: () => state,
    isChatSupported: () => chatSupported,
    isWorkersSupported: () => chatSupported && workersSupported,
    setChatSupported: (supported: boolean) => {
      if (chatSupported === supported) return;
      chatSupported = supported;
      if (!supported) {
        closeStream();
        abortInFlight();
        emitState("unsupported");
        return;
      }
      if (started) {
        openStream();
      } else {
        emitState("offline");
      }
    },
    setWorkersSupported: (supported: boolean) => {
      if (workersSupported === supported) return;
      workersSupported = supported;
      if (started && chatSupported) {
        openStream();
      }
      emitCapabilitiesChange();
    },
    start: () => {
      if (started) return;
      started = true;
      openStream();
    },
    stop: () => {
      started = false;
      closeStream();
      abortInFlight();
      emitState(chatSupported ? "offline" : "unsupported");
    },
    reconnect: () => {
      started = true;
      openStream();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: sendCommand,
    downloadFile: async ({ roomId, fileId, expectedSha256, signal }) => {
      const normalizedExpected =
        expectedSha256 === undefined ? undefined : expectedSha256.trim().toLowerCase();
      if (normalizedExpected !== undefined && !HEX64_PATTERN.test(normalizedExpected)) {
        throw familyError("invalid");
      }
      const result = await sendCommand({ command: "readFile", roomId, fileId }, { signal });
      const decodedBytes = Base64.decode(result.dataBase64);
      if (Result.isFailure(decodedBytes)) {
        throw familyError("unavailable");
      }
      const bytes = decodedBytes.success;
      if (
        bytes.byteLength < 1 ||
        bytes.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES ||
        bytes.byteLength !== result.file.sizeBytes
      ) {
        throw familyError("unavailable");
      }
      const sha256 = await computeSha256Hex(bytes, cryptoLayer);
      if (sha256 !== result.file.sha256.toLowerCase()) {
        throw familyError("unavailable");
      }
      if (normalizedExpected !== undefined && sha256 !== normalizedExpected) {
        throw familyError("unavailable");
      }
      return {
        bytes,
        mimeType: result.file.mimeType,
        sha256,
        filename: result.file.name,
      };
    },
  };
}
