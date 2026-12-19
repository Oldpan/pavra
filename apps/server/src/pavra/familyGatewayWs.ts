import {
  PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  type PavraFamilyErrorCode,
  PavraFamilyGatewayWsClientFrame,
  PavraFamilyGatewayWsServerFrame,
} from "@t3tools/contracts";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import { Agent as UndiciAgent } from "undici";

import { requestUrl } from "../requestUrl.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import {
  defaultGatewayDnsLookup,
  type GatewayDnsLookup,
  resolveAndValidateGatewayUpstream,
  resolveGatewayUpstreamRequestUrl,
} from "./PavraFamilyGatewayStore.ts";

const DEFAULT_BODY_TIMEOUT = Duration.seconds(30);

const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
} as const;

const ALLOWED_UPSTREAM_RESPONSE_HEADERS = new Set([
  "content-type",
  "cache-control",
  "x-request-id",
  "openai-request-id",
  "openai-processing-ms",
  "retry-after",
]);

const decodeClientFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(PavraFamilyGatewayWsClientFrame),
  { errors: "first", onExcessProperty: "error" },
);
const encodeServerFrame = Schema.encodeSync(Schema.fromJsonString(PavraFamilyGatewayWsServerFrame));

const errorResponse = (code: PavraFamilyErrorCode, status: number) =>
  HttpServerResponse.jsonUnsafe({ error: code }, { status, headers: RESPONSE_HEADERS });

const expectedRelayWsUrl = (origin: string): URL | null => {
  const parsed = parsePavraRelayUrl(origin);
  if (parsed === null || parsed.origin !== origin) return null;
  try {
    const url = new URL(PAVRA_FAMILY_GATEWAY_WS_PATH, origin);
    return url.protocol === "https:" && url.origin === origin ? url : null;
  } catch {
    return null;
  }
};

function gatewayFailureResponse(code: PavraFamilyErrorCode): {
  readonly status: number;
  readonly message: string;
} {
  switch (code) {
    case "invalid":
    case "invalidCode":
      return { status: 400, message: "Invalid gateway request." };
    case "expired":
      return { status: 401, message: "Family gateway lease has expired." };
    case "revoked":
      return { status: 403, message: "Family access has been revoked." };
    case "denied":
      return { status: 403, message: "Gateway request is not permitted." };
    case "limit":
      return { status: 429, message: "Gateway request limit reached." };
    case "conflict":
    case "used":
      return { status: 409, message: "Gateway request conflict." };
    case "unavailable":
      return { status: 503, message: "Family gateway service is currently unavailable." };
  }
}

function parseRequestedModelFromJson(body: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const model = (parsed as { readonly model?: unknown }).model;
  return typeof model === "string" && model.trim().length > 0 ? model.trim() : null;
}

export interface FamilyGatewaySocketOptions {
  readonly hostId: string;
  readonly bodyTimeout?: Duration.Input | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly dnsLookup?: GatewayDnsLookup | undefined;
}

export const runFamilyGatewaySocket = Effect.fn("PavraFamilyGatewayWs.runSocket")(function* (
  socket: Socket.Socket,
  options: FamilyGatewaySocketOptions,
) {
  const gateway = yield* PavraFamilyGateway.PavraFamilyGateway;
  const socketScope = yield* Scope.Scope;
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const writeSemaphore = yield* Semaphore.make(1);

  let closed = false;
  const bufferedFrames: Array<string | Uint8Array> = [];

  // Per-frame reader sharing the enclosing runSocket span.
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

  const sendFrame = (frame: PavraFamilyGatewayWsServerFrame): Effect.Effect<boolean> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (closed) return false;
        const serialized = encodeServerFrame(frame);
        if (Buffer.byteLength(serialized, "utf8") > PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES) {
          return false;
        }
        yield* writer.write(serialized).pipe(Effect.ignore);
        return true;
      }),
    );

  const closeSocket = (code: number, reason: string): Effect.Effect<void> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (closed) return;
        closed = true;
        yield* writer.write(new Socket.CloseEvent(code, reason)).pipe(Effect.ignore);
      }),
    );

  const failAndClose = (code: PavraFamilyErrorCode, status: number, message: string) =>
    sendFrame({ type: "error", code, status, message }).pipe(
      Effect.andThen(closeSocket(1008, code)),
    );

  const bodyTimeout = options.bodyTimeout ?? DEFAULT_BODY_TIMEOUT;

  const readRequest = Effect.gen(function* () {
    const firstOpt = yield* nextFrame();
    if (Option.isNone(firstOpt)) return null;
    const firstRaw = firstOpt.value;
    if (
      typeof firstRaw !== "string" ||
      Buffer.byteLength(firstRaw, "utf8") > PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES
    ) {
      yield* failAndClose("invalid", 400, "Invalid gateway open frame.");
      return null;
    }
    const parsedOpen = decodeClientFrame(firstRaw);
    if (Option.isNone(parsedOpen) || parsedOpen.value.type !== "open") {
      yield* failAndClose("invalid", 400, "Gateway open frame is required.");
      return null;
    }
    const open = parsedOpen.value;
    if (open.hostId !== options.hostId) {
      yield* failAndClose("denied", 403, "Gateway request host mismatch.");
      return null;
    }
    if (open.method === "GET" && open.totalBytes > 0) {
      yield* failAndClose("invalid", 400, "GET requests cannot include a body.");
      return null;
    }

    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    while (true) {
      const frameOpt = yield* nextFrame();
      if (Option.isNone(frameOpt)) return null;
      const raw = frameOpt.value;
      if (
        typeof raw !== "string" ||
        Buffer.byteLength(raw, "utf8") > PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES
      ) {
        yield* failAndClose("invalid", 400, "Invalid gateway request frame.");
        return null;
      }
      const parsed = decodeClientFrame(raw);
      if (Option.isNone(parsed)) {
        yield* failAndClose("invalid", 400, "Malformed gateway request frame.");
        return null;
      }
      const frame = parsed.value;
      if (frame.type === "open") {
        yield* failAndClose("invalid", 400, "Unexpected duplicate open frame.");
        return null;
      }
      if (frame.type === "end") {
        break;
      }
      const decodedChunk = Buffer.from(frame.data, "base64");
      if (
        decodedChunk.byteLength === 0 ||
        decodedChunk.byteLength > PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES
      ) {
        yield* failAndClose("invalid", 400, "Invalid request chunk size.");
        return null;
      }
      receivedBytes += decodedChunk.byteLength;
      if (
        receivedBytes > open.totalBytes ||
        receivedBytes > PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES
      ) {
        yield* failAndClose("invalid", 413, "Gateway request body exceeded limit.");
        return null;
      }
      chunks.push(decodedChunk);
    }

    if (receivedBytes !== open.totalBytes) {
      yield* failAndClose("invalid", 400, "Gateway request body length mismatch.");
      return null;
    }
    return { open, body: Buffer.concat(chunks, receivedBytes) };
  });

  const timedRequest = yield* readRequest.pipe(Effect.timeoutOption(bodyTimeout));
  if (Option.isNone(timedRequest)) {
    yield* failAndClose("invalid", 408, "Timed out reading gateway request body.");
    return;
  }
  const request = timedRequest.value;
  if (request === null) return;

  const { open, body } = request;
  const requestedModel = open.method === "POST" ? parseRequestedModelFromJson(body) : null;

  const authorized = yield* gateway
    .authorizeRequest({
      hostId: open.hostId,
      leaseToken: open.leaseToken,
      channelId: open.channelId,
      method: open.method,
      path: open.path,
      model: requestedModel,
    })
    .pipe(Effect.result);

  if (Result.isFailure(authorized)) {
    const info = gatewayFailureResponse(authorized.failure.code);
    yield* failAndClose(authorized.failure.code, info.status, info.message);
    return;
  }

  const auth = authorized.success;
  const upstreamCheck = yield* Effect.tryPromise({
    try: () =>
      resolveAndValidateGatewayUpstream(
        auth.upstreamBaseUrl,
        auth.allowLoopbackUpstream,
        options.dnsLookup ?? defaultGatewayDnsLookup,
      ),
    catch: () => ({ ok: false as const }),
  }).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));

  if (!upstreamCheck.ok) {
    yield* failAndClose("denied", 403, "Upstream endpoint is not permitted.");
    return;
  }

  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Imperative AbortController bridges synchronous revocation and disconnect callbacks to global fetch.
  const abortController = new AbortController();
  let revokedMidStream = false;

  const slot = gateway.acquireStreamSlot({
    memberId: auth.memberId,
    deviceId: auth.deviceId,
    onRevoked: () => {
      revokedMidStream = true;
      abortController.abort();
    },
  });
  if (slot === null) {
    yield* failAndClose("limit", 429, "Too many concurrent gateway requests.");
    return;
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      abortController.abort();
      gateway.releaseStreamSlot(slot);
    }),
  );

  // Abort upstream immediately if the family Mac bridge closes the WebSocket mid-stream.
  const disconnectWatcher = yield* Effect.gen(function* () {
    while (!closed) {
      const next = yield* nextFrame();
      if (Option.isNone(next)) {
        closed = true;
        abortController.abort();
        return;
      }
    }
  }).pipe(Effect.forkIn(socketScope));

  const targetUrl = resolveGatewayUpstreamRequestUrl(
    upstreamCheck.validated.normalizedUrl,
    open.path,
  );
  const upstreamHeaders = new Headers();
  if (auth.apiKey.length > 0) {
    upstreamHeaders.set("authorization", `Bearer ${auth.apiKey}`);
  }
  if (open.method === "POST") {
    upstreamHeaders.set("content-type", open.contentType ?? "application/json");
  }
  if (open.accept !== undefined) {
    upstreamHeaders.set("accept", open.accept);
  }

  const pinnedAddress = upstreamCheck.resolvedAddress;
  const dispatcher =
    options.fetch === undefined &&
    !upstreamCheck.validated.isLoopback &&
    pinnedAddress !== undefined
      ? new UndiciAgent({
          connect: {
            lookup: (_hostname, _lookupOptions, callback) => {
              callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }]);
            },
          },
        })
      : undefined;

  const fetchImpl = options.fetch ?? globalThis.fetch;

  const streamUpstream = Effect.gen(function* () {
    const init: Record<string, unknown> = {
      method: open.method,
      headers: upstreamHeaders,
      redirect: "error",
      signal: abortController.signal,
      ...(open.method === "POST" ? { body } : {}),
      ...(dispatcher !== undefined ? { dispatcher } : {}),
    };
    const response = yield* Effect.tryPromise({
      try: () => fetchImpl(targetUrl.href, init as RequestInit),
      catch: () => "upstream-failed" as const,
    });

    if (abortController.signal.aborted || closed) {
      yield* Effect.tryPromise({
        try: () => response.body?.cancel() ?? Promise.resolve(),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return;
    }

    const filteredHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) {
        filteredHeaders[lower] = value;
      }
    });

    const headerSent = yield* sendFrame({
      type: "response",
      status: response.status,
      headers: filteredHeaders,
    });
    if (!headerSent) {
      abortController.abort();
      return;
    }

    if (response.body) {
      const streamReader = response.body.getReader();
      yield* Effect.gen(function* () {
        while (!abortController.signal.aborted && !closed) {
          const step = yield* Effect.tryPromise({
            try: () => streamReader.read(),
            catch: () => "upstream-failed" as const,
          });
          if (step.done) break;
          const value = step.value;
          if (!value || value.byteLength === 0) continue;
          for (
            let offset = 0;
            offset < value.byteLength && !abortController.signal.aborted && !closed;
            offset += PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES
          ) {
            const slice = value.subarray(
              offset,
              Math.min(value.byteLength, offset + PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES),
            );
            const sent = yield* sendFrame({
              type: "chunk",
              data: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString(
                "base64",
              ),
            });
            if (!sent) {
              abortController.abort();
              return;
            }
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.tryPromise({
            try: () => streamReader.cancel(),
            catch: () => undefined,
          }).pipe(Effect.ignore),
        ),
      );
    }

    if (revokedMidStream) {
      yield* failAndClose("revoked", 403, "Family access has been revoked.");
    } else if (!abortController.signal.aborted && !closed) {
      yield* sendFrame({ type: "end" });
      yield* closeSocket(1000, "Done");
    }
  }).pipe(
    Effect.ensuring(
      dispatcher !== undefined
        ? Effect.tryPromise({
            try: () => dispatcher.close(),
            catch: () => undefined,
          }).pipe(Effect.ignore)
        : Effect.void,
    ),
    Effect.catch(() =>
      revokedMidStream
        ? failAndClose("revoked", 403, "Family access has been revoked.")
        : closed || abortController.signal.aborted
          ? Effect.void
          : failAndClose("unavailable", 502, "Upstream model service request failed."),
    ),
  );

  yield* streamUpstream;
  yield* Fiber.interrupt(disconnectWatcher).pipe(Effect.ignore);
});

export const layer = HttpRouter.add(
  "GET",
  PAVRA_FAMILY_GATEWAY_WS_PATH,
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
    if (request.method !== "GET" || request.url !== PAVRA_FAMILY_GATEWAY_WS_PATH) {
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
      actualUrl.value.pathname !== PAVRA_FAMILY_GATEWAY_WS_PATH ||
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

    const upgraded = yield* request.upgrade.pipe(Effect.result);
    if (Result.isFailure(upgraded)) {
      return errorResponse("invalid", 400);
    }

    yield* runFamilyGatewaySocket(upgraded.success, {
      hostId: network.id,
    }).pipe(Effect.scoped);

    return HttpServerResponse.empty();
  }),
);
