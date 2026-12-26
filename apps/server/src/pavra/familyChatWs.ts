import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_CHAT_CAPABILITY,
  PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_WORKERS_CAPABILITY,
  PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED,
  PAVRA_FAMILY_WS_CLOSE_REVOKED,
  PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES,
  PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES,
  PAVRA_FAMILY_WS_PROOF_MAX_CHARS,
  type PavraFamilyChatEvent,
  PavraFamilyWsClientFrame,
  type PavraFamilyWsServerFrame,
  pavraFamilyWsProofInput,
} from "@t3tools/contracts/pavraFamilyChat";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { requestUrl } from "../requestUrl.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";

const DEFAULT_AUTH_TIMEOUT = Duration.seconds(10);
const DEFAULT_IDLE_TIMEOUT = Duration.seconds(60);
const MAX_CONCURRENT_REQUESTS_PER_SOCKET = 8;
const OUTBOUND_EVENT_QUEUE_CAPACITY = 256;
const REVOKED_EVENT_FRAME = '{"type":"event","event":{"type":"revoked"}}';

const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
} as const;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeClientFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(PavraFamilyWsClientFrame),
  { errors: "first", onExcessProperty: "error" },
);

const errorResponse = (code: PavraFamilyErrorCode, status: number) =>
  HttpServerResponse.jsonUnsafe({ error: code }, { status, headers: RESPONSE_HEADERS });

const expectedRelayWsUrl = (origin: string): URL | null => {
  const parsed = parsePavraRelayUrl(origin);
  if (parsed === null || parsed.origin !== origin) return null;
  try {
    const url = new URL(PAVRA_FAMILY_CHAT_WS_PATH, origin);
    return url.protocol === "https:" && url.origin === origin ? url : null;
  } catch {
    return null;
  }
};

export interface FamilyChatSocketOptions {
  readonly hostId: string;
  readonly expectedWsUrl: URL;
  readonly reservation: PavraFamilyChat.PendingWsReservation;
  readonly authTimeout?: Duration.Input;
  readonly idleTimeout?: Duration.Input;
}

export const runFamilyChatSocket = Effect.fn("PavraFamilyWs.runSocket")(function* (
  socket: Socket.Socket,
  options: FamilyChatSocketOptions,
) {
  const pavraFamily = yield* PavraFamily.PavraFamily;
  const familyChat = yield* PavraFamilyChat.PavraFamilyChat;
  const random = yield* SecureRandom.SecureRandom;
  const socketScope = yield* Scope.Scope;

  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const writeSemaphore = yield* Semaphore.make(1);
  const outboundEvents = yield* Queue.sliding<PavraFamilyChatEvent>(OUTBOUND_EVENT_QUEUE_CAPACITY);
  const terminated = yield* Deferred.make<void>();
  const inFlightRequests = new Set<Fiber.Fiber<void, never>>();

  let authenticated = false;
  let closed = false;
  let closeRequested = false;
  let inFlightCount = 0;

  const bufferedFrames: Array<string | Uint8Array> = [];
  // Hot path: called per WebSocket frame inside the active PavraFamilyWs.runSocket span.
  const nextFrame = Effect.fnUntraced(function* (): Effect.fn.Return<
    Option.Option<string | Uint8Array>
  > {
    const cached = bufferedFrames.shift();
    if (cached !== undefined) return Option.some(cached);
    const pulled = yield* reader.pull.pipe(Effect.result);
    if (Result.isFailure(pulled) || pulled.success.length === 0) {
      return Option.none();
    }
    const [first, ...rest] = pulled.success;
    for (const item of rest) bufferedFrames.push(item);
    return first === undefined ? Option.none() : Option.some(first);
  });

  const writeSerialized = (serialized: string): Effect.Effect<boolean> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (closed) return false;
        if (Buffer.byteLength(serialized, "utf8") > PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES) {
          return false;
        }
        yield* writer.write(serialized).pipe(Effect.ignore);
        return true;
      }),
    );

  const sendFrame = (frame: PavraFamilyWsServerFrame): Effect.Effect<boolean> =>
    writeSerialized(JSON.stringify(frame));

  const closeSocket = (code: number, reason: string): Effect.Effect<void> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (closeRequested) return;
        closeRequested = true;
        closed = true;
        yield* Queue.shutdown(outboundEvents);
        yield* writer.write(new Socket.CloseEvent(code, reason)).pipe(Effect.ignore);
        yield* Deferred.succeed(terminated, undefined).pipe(Effect.ignore);
      }),
    );

  const runInScope = Effect.runForkWith(yield* Effect.context<never>());

  const interruptInFlight = Effect.gen(function* () {
    const fibers = [...inFlightRequests];
    inFlightRequests.clear();
    if (fibers.length > 0) {
      yield* Effect.forEach(fibers, Fiber.interrupt, { concurrency: "unbounded", discard: true });
    }
  });

  // Always release hub reservation, drain queue, and interrupt any in-flight work on exit.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      familyChat.releaseWsSession(options.reservation);
      yield* Queue.shutdown(outboundEvents);
      yield* interruptInFlight;
    }),
  );

  // Step 1: Issue fresh 256-bit random challenge nonce in RAM only (never persisted or logged).
  const nonceBytes = yield* random.randomBytes(32).pipe(Effect.orElseSucceed(() => null));
  if (!nonceBytes) {
    yield* closeSocket(1011, "Unavailable");
    return;
  }
  let activeNonce: string | null = Hex.encode(nonceBytes).toLowerCase();

  const challengeSent = yield* sendFrame({
    type: "challenge",
    protocolVersion: PAVRA_FAMILY_CHAT_PROTOCOL_VERSION,
    capabilities: [PAVRA_FAMILY_CHAT_CAPABILITY, PAVRA_FAMILY_WORKERS_CAPABILITY],
    hostId: options.hostId,
    nonce: activeNonce,
  });
  if (!challengeSent) return;

  // Step 2: Require strictly 1 `auth` frame within authTimeout (default 10s).
  const authTimeout = options.authTimeout ?? DEFAULT_AUTH_TIMEOUT;
  const idleTimeout = options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT;
  const firstFrameTimed = yield* nextFrame().pipe(Effect.timeoutOption(authTimeout));
  if (Option.isNone(firstFrameTimed)) {
    yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "Authentication timed out");
    return;
  }
  const firstFrameOpt = firstFrameTimed.value;
  if (Option.isNone(firstFrameOpt)) return;

  const firstRaw = firstFrameOpt.value;
  if (typeof firstRaw !== "string") {
    yield* closeSocket(1003, "Binary frames are not supported");
    return;
  }
  if (Buffer.byteLength(firstRaw, "utf8") > PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES) {
    yield* closeSocket(1009, "Message too big");
    return;
  }
  const parsedFirst = decodeClientFrame(firstRaw);
  if (Option.isNone(parsedFirst) || parsedFirst.value.type !== "auth") {
    yield* closeSocket(1008, "Authentication required");
    return;
  }
  const authFrame = parsedFirst.value;
  const supportsWorkers =
    authFrame.capabilities?.includes(PAVRA_FAMILY_WORKERS_CAPABILITY) === true;

  // Burn nonce synchronously BEFORE any async verification so a single challenge can never be retried.
  const burnedNonce = activeNonce;
  activeNonce = null;

  if (
    burnedNonce === null ||
    authFrame.hostId !== options.hostId ||
    authFrame.proof.length > PAVRA_FAMILY_WS_PROOF_MAX_CHARS
  ) {
    yield* sendFrame({ type: "authError", error: "denied" });
    yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "Authentication failed");
    return;
  }

  const now = yield* DateTime.now;
  const dpopCheck = verifyDpopProof({
    proof: authFrame.proof,
    method: "GET",
    // Canonical https://<host>.pavra.invalid/ws/pavra-family htu (never wss://).
    url: options.expectedWsUrl.href,
    nowEpochSeconds: Math.floor(DateTime.toEpochMillis(now) / 1_000),
    expectedAccessToken: pavraFamilyWsProofInput(options.hostId, authFrame.deviceId, burnedNonce),
  });
  if (!dpopCheck.ok) {
    yield* sendFrame({ type: "authError", error: "denied" });
    yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "Authentication failed");
    return;
  }

  // Register pending device handle BEFORE verifyActiveDevice so concurrent revocations cannot race.
  familyChat.registerPendingWsDevice(options.reservation, authFrame.deviceId);

  const sendEventCallback = (event: PavraFamilyChatEvent): void => {
    if (!authenticated || closed || closeRequested) return;
    Queue.offerUnsafe(outboundEvents, event);
  };

  const closeCallback = (code: number, reason: string): void => {
    if (closeRequested) return;
    closed = true;
    runInScope(
      Effect.gen(function* () {
        yield* interruptInFlight;
        yield* closeSocket(code, reason);
      }),
    );
  };

  const onRevokedCallback = (): void => {
    if (closeRequested) return;
    closeRequested = true;
    closed = true;
    runInScope(
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* Queue.shutdown(outboundEvents);
          yield* interruptInFlight;
          yield* writer.write(REVOKED_EVENT_FRAME).pipe(Effect.ignore);
          yield* writer
            .write(new Socket.CloseEvent(PAVRA_FAMILY_WS_CLOSE_REVOKED, "Device revoked"))
            .pipe(Effect.ignore);
          yield* Deferred.succeed(terminated, undefined).pipe(Effect.ignore);
        }),
      ),
    );
  };

  let verifiedDevice: PavraFamily.PavraFamilyActiveDevice | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const activeResult = yield* pavraFamily
      .verifyActiveDevice(authFrame.deviceId, dpopCheck.thumbprint)
      .pipe(Effect.result);
    if (Result.isFailure(activeResult)) {
      if (attempt === 0) {
        yield* sendFrame({ type: "authError", error: "denied" });
        yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "Authentication failed");
      } else {
        yield* sendFrame({ type: "event", event: { type: "revoked" } });
        yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_REVOKED, "Device revoked");
      }
      return;
    }
    const promoted = familyChat.promoteWsSession(options.reservation, {
      deviceId: activeResult.success.device.id,
      memberId: activeResult.success.member.id,
      revocationVersion: activeResult.success.revocationVersion,
      supportsWorkers,
      sendEvent: sendEventCallback,
      close: closeCallback,
      onRevoked: onRevokedCallback,
    });
    if (promoted.ok) {
      verifiedDevice = activeResult.success;
      break;
    }
    if (promoted.reason === "revoked") {
      yield* sendFrame({ type: "event", event: { type: "revoked" } });
      yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_REVOKED, "Device revoked");
      return;
    }
    if (promoted.reason === "limit") {
      yield* sendFrame({ type: "authError", error: "limit" });
      yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_AUTH_FAILED, "Connection limit reached");
      return;
    }
    // `version_changed`: another revocation landed while verifying; loop once to re-verify active status.
  }

  if (!verifiedDevice) {
    yield* sendFrame({ type: "event", event: { type: "revoked" } });
    yield* closeSocket(PAVRA_FAMILY_WS_CLOSE_REVOKED, "Device revoked");
    return;
  }

  const okSent = yield* sendFrame({
    type: "authOk",
    deviceId: verifiedDevice.device.id,
    memberId: verifiedDevice.member.id,
  });
  if (!okSent) return;

  // Enable ordered outbound event delivery strictly after authOk has been written.
  authenticated = true;
  const eventDrainLoop = Effect.gen(function* () {
    while (!closed) {
      const next = yield* Queue.take(outboundEvents).pipe(Effect.result);
      if (Result.isFailure(next) || closed) return;
      yield* sendFrame({ type: "event", event: next.success });
    }
  });
  yield* eventDrainLoop.pipe(Effect.forkIn(socketScope));

  // Step 3: Post-auth frame loop (race against external revocation/replacement termination).
  const readLoop = Effect.gen(function* () {
    while (!closed) {
      const timed = yield* nextFrame().pipe(Effect.timeoutOption(idleTimeout));
      if (Option.isNone(timed)) {
        yield* closeSocket(1000, "Idle timeout");
        return;
      }
      if (Option.isNone(timed.value)) {
        return;
      }
      const raw = timed.value.value;
      if (typeof raw !== "string") {
        yield* closeSocket(1003, "Binary frames are not supported");
        return;
      }
      if (Buffer.byteLength(raw, "utf8") > PAVRA_FAMILY_WS_MAX_CLIENT_FRAME_BYTES) {
        yield* closeSocket(1009, "Message too big");
        return;
      }
      const parsed = decodeClientFrame(raw);
      if (Option.isNone(parsed)) {
        yield* closeSocket(1008, "Invalid frame");
        return;
      }
      const frame = parsed.value;
      if (frame.type === "auth") {
        // Strictly reject any second auth frame post-auth.
        yield* closeSocket(1008, "Already authenticated");
        return;
      }
      if (frame.type === "ping") {
        yield* sendFrame({
          type: "pong",
          ...(frame.ts !== undefined ? { ts: frame.ts } : {}),
        });
        continue;
      }
      if (inFlightCount >= MAX_CONCURRENT_REQUESTS_PER_SOCKET) {
        yield* sendFrame({
          type: "res",
          requestId: frame.requestId,
          ok: false,
          error: "limit",
        });
        continue;
      }
      inFlightCount += 1;
      let settled = false;
      let fiberRef: Fiber.Fiber<void, never> | null = null;
      const reqEffect = Effect.gen(function* () {
        if (closed) return;
        const responseEnvelopeOverheadBytes =
          Buffer.byteLength(
            encodeJson({
              type: "res",
              requestId: frame.requestId,
              ok: true,
              result: null,
            }),
            "utf8",
          ) - 4;
        const result = yield* familyChat
          .memberCommand(verifiedDevice.member.id, verifiedDevice.device.id, frame.payload, {
            supportsWorkers,
            responseEnvelopeOverheadBytes,
          })
          .pipe(Effect.result);
        if (closed) return;
        if (Result.isFailure(result)) {
          yield* sendFrame({
            type: "res",
            requestId: frame.requestId,
            ok: false,
            error: result.failure.code,
          });
          if (result.failure.code === "revoked") {
            onRevokedCallback();
          }
          return;
        }
        const sent = yield* sendFrame({
          type: "res",
          requestId: frame.requestId,
          ok: true,
          result: result.success,
        });
        if (!sent && !closed) {
          yield* sendFrame({
            type: "res",
            requestId: frame.requestId,
            ok: false,
            error: "limit",
          });
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            settled = true;
            inFlightCount = Math.max(0, inFlightCount - 1);
            if (fiberRef !== null) {
              inFlightRequests.delete(fiberRef);
            }
          }),
        ),
      );
      const fiber = yield* reqEffect.pipe(Effect.forkIn(socketScope));
      fiberRef = fiber;
      if (!settled) {
        inFlightRequests.add(fiber);
      }
    }
  });

  yield* Effect.race(readLoop, Deferred.await(terminated));
});

export const layer = HttpRouter.add(
  "GET",
  PAVRA_FAMILY_CHAT_WS_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const assistant = yield* PavraAssistant;
    const network = assistant.network;
    if (network?.role !== "coordinator") {
      return errorResponse("denied", 403);
    }
    const expectedUrl = expectedRelayWsUrl(network.origin);
    if (expectedUrl === null) {
      return errorResponse("unavailable", 503);
    }
    if (request.method !== "GET" || request.url !== PAVRA_FAMILY_CHAT_WS_PATH) {
      return errorResponse("invalid", 400);
    }
    if (
      request.headers.upgrade?.toLowerCase() !== "websocket" ||
      request.headers["sec-websocket-protocol"] !== undefined
    ) {
      return errorResponse("invalid", 400);
    }

    const actualUrl = requestUrl(request);
    if (
      Option.isNone(actualUrl) ||
      actualUrl.value.protocol !== "https:" ||
      actualUrl.value.origin !== expectedUrl.origin ||
      actualUrl.value.pathname !== PAVRA_FAMILY_CHAT_WS_PATH ||
      actualUrl.value.search !== "" ||
      actualUrl.value.href !== expectedUrl.href ||
      request.headers.host !== expectedUrl.host ||
      request.headers.origin !== undefined ||
      request.headers["x-forwarded-host"] !== undefined ||
      request.headers.forwarded !== undefined
    ) {
      return errorResponse("denied", 403);
    }
    if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) {
      return errorResponse("denied", 401);
    }

    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const ready = yield* startup.awaitCommandReady.pipe(Effect.result);
    if (Result.isFailure(ready)) {
      return errorResponse("unavailable", 503);
    }

    const familyChat = yield* PavraFamilyChat.PavraFamilyChat;
    const reservation = familyChat.acquirePendingWs();
    if (!reservation) {
      return errorResponse("limit", 503);
    }

    const upgraded = yield* request.upgrade.pipe(Effect.result);
    if (Result.isFailure(upgraded)) {
      familyChat.releaseWsSession(reservation);
      return errorResponse("invalid", 400);
    }
    yield* runFamilyChatSocket(upgraded.success, {
      hostId: network.id,
      expectedWsUrl: expectedUrl,
      reservation,
    }).pipe(
      Effect.scoped,
      Effect.ensuring(
        Effect.sync(() => {
          familyChat.releaseWsSession(reservation);
        }),
      ),
    );
    return HttpServerResponse.empty();
  }),
);
