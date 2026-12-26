import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  PavraFamilyGatewayWsClientFrame,
  PavraFamilyGatewayWsServerFrame,
  isAllowedPavraFamilyGatewayMethodPath,
} from "@t3tools/contracts/pavraFamilyGateway";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import {
  Agent as UndiciAgent,
  EnvHttpProxyAgent,
  ProxyAgent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
} from "undici";

import { requestUrl } from "../requestUrl.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamilyGateway from "./PavraFamilyGateway.ts";
import {
  defaultGatewayDnsLookup,
  type GatewayDnsLookup,
  type GatewayDnsRecord,
  isIpLiteralHostname,
  resolveAndValidateGatewayUpstream,
  resolveGatewayUpstreamRequestUrl,
  validateGatewayProxyUrl,
  validateGatewayUpstreamUrl,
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

const DISALLOWED_POST_TOP_LEVEL_FIELDS = [
  "previous_response_id",
  "conversation",
  "prompt",
  "background",
] as const;

const ALLOWED_SERVICE_TIERS = new Set(["auto", "default", "flex"]);

const ALLOWED_RESPONSES_TOOL_TYPES = new Set([
  "function",
  "namespace",
  "custom",
  "web_search",
  "web_search_preview",
  "web_search_preview_2025_03_11",
]);

const UPSTREAM_AUTH_ERROR_BODY = Buffer.from(
  JSON.stringify({
    error: {
      message: "Upstream provider authentication failed.",
      type: "gateway_error",
    },
  }),
  "utf8",
);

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function areAllowedTools(tools: unknown, depth = 0): boolean {
  if (!Array.isArray(tools) || depth > 4) return false;
  for (const entry of tools) {
    if (!isPlainRecord(entry)) return false;
    const type = entry.type;
    if (typeof type !== "string" || !ALLOWED_RESPONSES_TOOL_TYPES.has(type)) {
      return false;
    }
    if (type === "namespace" && entry.tools !== undefined && entry.tools !== null) {
      if (!areAllowedTools(entry.tools, depth + 1)) {
        return false;
      }
    }
  }
  return true;
}

export type SanitizedGatewayPostBodyResult =
  | { readonly ok: true; readonly model: string; readonly bodyBytes: Buffer }
  | {
      readonly ok: false;
      readonly code: PavraFamilyErrorCode;
      readonly status: number;
      readonly message: string;
    };

export function sanitizeGatewayPostBody(body: Uint8Array): SanitizedGatewayPostBodyResult {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return {
      ok: false,
      code: "invalid",
      status: 400,
      message: "Gateway request body must be valid UTF-8 JSON.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: "invalid",
      status: 400,
      message: "Gateway request body must be valid JSON.",
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: "invalid",
      status: 400,
      message: "Gateway request body must be a JSON object.",
    };
  }

  const rawModel = parsed.model;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0) {
    return {
      ok: false,
      code: "denied",
      status: 403,
      message: "Gateway request is not permitted.",
    };
  }
  const model = rawModel.trim();

  for (const field of DISALLOWED_POST_TOP_LEVEL_FIELDS) {
    if (Object.hasOwn(parsed, field) && parsed[field] !== undefined) {
      return {
        ok: false,
        code: "denied",
        status: 403,
        message: "Gateway request is not permitted.",
      };
    }
  }

  if (
    Object.hasOwn(parsed, "service_tier") &&
    parsed.service_tier !== undefined &&
    parsed.service_tier !== null
  ) {
    if (
      typeof parsed.service_tier !== "string" ||
      !ALLOWED_SERVICE_TIERS.has(parsed.service_tier)
    ) {
      return {
        ok: false,
        code: "denied",
        status: 403,
        message: "Gateway request is not permitted.",
      };
    }
  }

  if (Object.hasOwn(parsed, "tools") && parsed.tools !== undefined && parsed.tools !== null) {
    if (!areAllowedTools(parsed.tools)) {
      return {
        ok: false,
        code: "denied",
        status: 403,
        message: "Gateway request is not permitted.",
      };
    }
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (key === "service_tier" && value === null) continue;
    sanitized[key] = value;
  }
  sanitized.model = model;
  sanitized.store = false;

  return {
    ok: true,
    model,
    bodyBytes: Buffer.from(JSON.stringify(sanitized), "utf8"),
  };
}

function isHostnameBypassedByNoProxy(
  hostname: string,
  port: number,
  noProxyValue: string,
): boolean {
  const normalizedHost = hostname
    .replace(/^\[(.+)\]$/, "$1")
    .replace(/\.$/, "")
    .toLowerCase();
  const entries = noProxyValue.split(/[,\s]+/).filter((entry) => entry.length > 0);
  for (const rawEntry of entries) {
    let entryHost: string;
    let entryPort = 0;
    const ipv6WithPort = /^\[(.+)\]:(\d+)$/.exec(rawEntry);
    if (ipv6WithPort) {
      entryHost = ipv6WithPort[1]!;
      entryPort = Number.parseInt(ipv6WithPort[2]!, 10);
    } else {
      const unbracketed = rawEntry.replace(/^\[(.+)\]$/, "$1");
      const colonCount = (unbracketed.match(/:/g) ?? []).length;
      const hostWithPort = colonCount === 1 ? /^(.+):(\d+)$/.exec(unbracketed) : null;
      if (hostWithPort) {
        entryHost = hostWithPort[1]!;
        entryPort = Number.parseInt(hostWithPort[2]!, 10);
      } else {
        entryHost = unbracketed;
      }
    }
    const wildcard = entryHost.startsWith("*");
    const cleaned = entryHost
      .replace(/^\*?\./, "")
      .replace(/\.$/, "")
      .toLowerCase();

    if (entryPort !== 0 && entryPort !== port) continue;
    if (cleaned === "*") return true;
    if (!wildcard && normalizedHost === cleaned) return true;
    if (normalizedHost.endsWith(`.${cleaned}`)) return true;
  }
  return false;
}

export function shouldUseExplicitEnvProxy(
  targetUrl: URL,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (targetUrl.protocol !== "https:") return false;
  if (isIpLiteralHostname(targetUrl.hostname)) return false;
  const proxyUri = (
    env.https_proxy ??
    env.HTTPS_PROXY ??
    env.http_proxy ??
    env.HTTP_PROXY ??
    ""
  ).trim();
  if (proxyUri.length === 0) return false;
  const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
  return !isHostnameBypassedByNoProxy(targetUrl.hostname, port, noProxy);
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | ReadonlyArray<{ readonly address: string; readonly family: number }>,
  family?: number,
) => void;

export function createPinnedDnsLookup(resolvedAddresses: ReadonlyArray<GatewayDnsRecord>) {
  const pinned = resolvedAddresses.map((record) => ({
    address: record.address,
    family: record.family,
  }));
  return (
    _hostname: string,
    lookupOptions:
      | number
      | { readonly all?: boolean | undefined; readonly family?: number | string | undefined }
      | undefined,
    callback: PinnedLookupCallback,
  ): void => {
    const wantAll =
      typeof lookupOptions === "object" && lookupOptions !== null && lookupOptions.all === true;
    const rawFamily =
      typeof lookupOptions === "number"
        ? lookupOptions
        : typeof lookupOptions === "object" && lookupOptions !== null
          ? lookupOptions.family
          : 0;
    const requestedFamily =
      rawFamily === 4 || rawFamily === "IPv4" ? 4 : rawFamily === 6 || rawFamily === "IPv6" ? 6 : 0;
    const matching =
      requestedFamily === 0 ? pinned : pinned.filter((entry) => entry.family === requestedFamily);
    if (matching.length === 0) {
      const error = Object.assign(new Error("No pinned DNS address matched requested family."), {
        code: "ENOTFOUND",
      }) as NodeJS.ErrnoException;
      callback(error);
      return;
    }
    if (wantAll) {
      callback(null, matching);
      return;
    }
    const first = matching[0]!;
    callback(null, first.address, first.family);
  };
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function normalizeTlsCa(
  ca: string | Buffer | ReadonlyArray<string | Buffer>,
): string | Buffer | Array<string | Buffer> {
  return Array.isArray(ca) ? [...ca] : (ca as string | Buffer);
}

export function createPinnedHttpsDispatcher(
  resolvedAddresses: ReadonlyArray<GatewayDnsRecord>,
  tlsOptions?: { readonly ca?: string | Buffer | ReadonlyArray<string | Buffer> | undefined },
): UndiciAgent {
  const lookup = createPinnedDnsLookup(resolvedAddresses);
  return new UndiciAgent({
    connect: {
      lookup: lookup as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof UndiciAgent>[0]>["connect"]
      > extends { readonly lookup?: infer L }
        ? L
        : never,
      rejectUnauthorized: true,
      ...(tlsOptions?.ca !== undefined ? { ca: normalizeTlsCa(tlsOptions.ca) } : {}),
    },
  });
}

export interface FamilyGatewaySocketOptions {
  readonly hostId: string;
  readonly bodyTimeout?: Duration.Input | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly dnsLookup?: GatewayDnsLookup | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tlsCa?: string | Buffer | ReadonlyArray<string | Buffer> | undefined;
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

  const sendBufferedJsonResponse = Effect.fn("PavraFamilyGatewayWs.sendBufferedJsonResponse")(
    function* (status: number, bodyBytes: Buffer) {
      const headerSent = yield* sendFrame({
        type: "response",
        status,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
      if (!headerSent) return;
      for (
        let offset = 0;
        offset < bodyBytes.byteLength && !closed;
        offset += PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES
      ) {
        const slice = bodyBytes.subarray(
          offset,
          Math.min(bodyBytes.byteLength, offset + PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES),
        );
        const sent = yield* sendFrame({
          type: "chunk",
          data: slice.toString("base64"),
        });
        if (!sent) return;
      }
      if (!closed) {
        yield* sendFrame({ type: "end" });
        yield* closeSocket(1000, "Done");
      }
    },
  );

  const bodyTimeout = options.bodyTimeout ?? DEFAULT_BODY_TIMEOUT;

  // Step 1: Read and validate ONLY the open frame before accepting any body chunks.
  const timedOpen = yield* nextFrame().pipe(Effect.timeoutOption(bodyTimeout));
  if (Option.isNone(timedOpen)) {
    yield* failAndClose("invalid", 408, "Timed out reading gateway open frame.");
    return;
  }
  const firstOpt = timedOpen.value;
  if (Option.isNone(firstOpt)) return;
  const firstRaw = firstOpt.value;
  if (
    typeof firstRaw !== "string" ||
    Buffer.byteLength(firstRaw, "utf8") > PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES
  ) {
    yield* failAndClose("invalid", 400, "Invalid gateway open frame.");
    return;
  }
  const parsedOpen = decodeClientFrame(firstRaw);
  if (Option.isNone(parsedOpen) || parsedOpen.value.type !== "open") {
    const rawJsonOpt = decodeUnknownJson(firstRaw);
    if (
      Option.isSome(rawJsonOpt) &&
      isPlainRecord(rawJsonOpt.value) &&
      rawJsonOpt.value.type === "open" &&
      typeof rawJsonOpt.value.method === "string" &&
      typeof rawJsonOpt.value.path === "string" &&
      !isAllowedPavraFamilyGatewayMethodPath(rawJsonOpt.value.method, rawJsonOpt.value.path)
    ) {
      yield* failAndClose("denied", 403, "Gateway request is not permitted.");
      return;
    }
    yield* failAndClose("invalid", 400, "Gateway open frame is required.");
    return;
  }
  const open = parsedOpen.value;
  if (open.hostId !== options.hostId) {
    yield* failAndClose("denied", 403, "Gateway request host mismatch.");
    return;
  }
  if (!isAllowedPavraFamilyGatewayMethodPath(open.method, open.path)) {
    yield* failAndClose("denied", 403, "Gateway request is not permitted.");
    return;
  }
  if (open.method === "GET" && open.totalBytes > 0) {
    yield* failAndClose("invalid", 400, "GET requests cannot include a body.");
    return;
  }

  // Step 2: Authenticate caller, live device, and channel BEFORE reading any chunks or allocating buffers.
  const openAuthResult = yield* gateway
    .authenticateOpen({
      hostId: open.hostId,
      leaseToken: open.leaseToken,
      channelId: open.channelId,
      method: open.method,
      path: open.path,
    })
    .pipe(Effect.result);

  if (Result.isFailure(openAuthResult)) {
    const info = gatewayFailureResponse(openAuthResult.failure.code);
    yield* failAndClose(openAuthResult.failure.code, info.status, info.message);
    return;
  }
  const openAuth = openAuthResult.success;

  // Step 3: Register active stream slot + revocation abort handle BEFORE body buffering and upstream call.
  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Imperative AbortController bridges synchronous revocation and disconnect callbacks to undici fetch.
  const abortController = new AbortController();
  let revokedMidStream = false;

  const slot = gateway.acquireStreamSlot({
    memberId: openAuth.memberId,
    deviceId: openAuth.deviceId,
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

  // Step 4: Read body chunks and end frame.
  const readBody = Effect.gen(function* () {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    while (true) {
      if (revokedMidStream) {
        yield* failAndClose("revoked", 403, "Family access has been revoked.");
        return null;
      }
      const frameOpt = yield* nextFrame();
      if (Option.isNone(frameOpt)) return null;
      if (revokedMidStream) {
        yield* failAndClose("revoked", 403, "Family access has been revoked.");
        return null;
      }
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
    return Buffer.concat(chunks, receivedBytes);
  });

  const timedBody = yield* readBody.pipe(Effect.timeoutOption(bodyTimeout));
  if (Option.isNone(timedBody)) {
    yield* failAndClose("invalid", 408, "Timed out reading gateway request body.");
    return;
  }
  const body = timedBody.value;
  if (body === null) return;

  if (revokedMidStream || abortController.signal.aborted) {
    yield* failAndClose("revoked", 403, "Family access has been revoked.");
    return;
  }

  // Step 5: Synthesize GET /v1/models locally on the coordinator; NEVER forward upstream.
  if (open.method === "GET" && open.path === "/v1/models") {
    const committed = yield* gateway
      .commitAuthorizedRequest({
        hostId: open.hostId,
        leaseToken: open.leaseToken,
        channelId: open.channelId,
        method: open.method,
        path: open.path,
        model: null,
      })
      .pipe(Effect.result);

    if (Result.isFailure(committed)) {
      const info = gatewayFailureResponse(committed.failure.code);
      yield* failAndClose(committed.failure.code, info.status, info.message);
      return;
    }
    if (revokedMidStream || abortController.signal.aborted) {
      yield* failAndClose("revoked", 403, "Family access has been revoked.");
      return;
    }
    const payload = Buffer.from(
      encodeUnknownJson({
        object: "list",
        data: committed.success.models.map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: "pavra-family",
        })),
      }),
      "utf8",
    );
    yield* sendBufferedJsonResponse(200, payload);
    return;
  }

  // Step 6: Sanitize POST JSON body, enforce model allowlist, validate upstream/proxy, then commit quota & usage.
  const sanitized = sanitizeGatewayPostBody(body);
  if (!sanitized.ok) {
    yield* failAndClose(sanitized.code, sanitized.status, sanitized.message);
    return;
  }
  if (!openAuth.models.some((candidate) => candidate.id === sanitized.model)) {
    yield* failAndClose("denied", 403, "Gateway request is not permitted.");
    return;
  }

  const validatedUrl = validateGatewayUpstreamUrl(
    openAuth.upstreamBaseUrl,
    openAuth.allowLoopbackUpstream,
  );
  if (validatedUrl === null) {
    yield* failAndClose("denied", 403, "Upstream endpoint is not permitted.");
    return;
  }
  const targetUrl = resolveGatewayUpstreamRequestUrl(validatedUrl.normalizedUrl, open.path);
  let validatedChannelProxyUrl: string | null = null;
  if (openAuth.proxyUrl !== null) {
    validatedChannelProxyUrl = validateGatewayProxyUrl(openAuth.proxyUrl);
    if (validatedChannelProxyUrl === null) {
      yield* failAndClose("denied", 403, "Upstream proxy is not permitted.");
      return;
    }
  }
  const proxyEnv = options.env ?? process.env;
  const channelProxyUrl =
    options.fetch === undefined &&
    !validatedUrl.isLoopback &&
    targetUrl.protocol === "https:" &&
    !isIpLiteralHostname(targetUrl.hostname)
      ? validatedChannelProxyUrl
      : null;
  const useExplicitProxy =
    options.fetch === undefined &&
    !validatedUrl.isLoopback &&
    (channelProxyUrl !== null || shouldUseExplicitEnvProxy(targetUrl, proxyEnv));

  let pinnedAddresses: ReadonlyArray<GatewayDnsRecord> = [];
  if (!useExplicitProxy) {
    const upstreamCheck = yield* Effect.tryPromise({
      try: () =>
        resolveAndValidateGatewayUpstream(
          openAuth.upstreamBaseUrl,
          openAuth.allowLoopbackUpstream,
          options.dnsLookup ?? defaultGatewayDnsLookup,
        ),
      catch: () => ({ ok: false as const }),
    }).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));

    if (!upstreamCheck.ok) {
      yield* failAndClose("denied", 403, "Upstream endpoint is not permitted.");
      return;
    }
    pinnedAddresses = upstreamCheck.resolvedAddresses;
  }

  const committedResult = yield* gateway
    .commitAuthorizedRequest({
      hostId: open.hostId,
      leaseToken: open.leaseToken,
      channelId: open.channelId,
      method: open.method,
      path: open.path,
      model: sanitized.model,
    })
    .pipe(Effect.result);

  if (Result.isFailure(committedResult)) {
    const info = gatewayFailureResponse(committedResult.failure.code);
    yield* failAndClose(committedResult.failure.code, info.status, info.message);
    return;
  }
  const auth = committedResult.success;
  if (
    auth.upstreamBaseUrl !== openAuth.upstreamBaseUrl ||
    auth.allowLoopbackUpstream !== openAuth.allowLoopbackUpstream ||
    auth.proxyUrl !== openAuth.proxyUrl
  ) {
    yield* failAndClose("unavailable", 503, "Channel upstream changed during request.");
    return;
  }
  if (revokedMidStream || abortController.signal.aborted) {
    yield* failAndClose("revoked", 403, "Family access has been revoked.");
    return;
  }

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

  const upstreamHeaders = new Headers();
  if (auth.apiKey.length > 0) {
    upstreamHeaders.set("authorization", `Bearer ${auth.apiKey}`);
  }
  upstreamHeaders.set("content-type", "application/json");
  if (open.accept !== undefined) {
    upstreamHeaders.set("accept", open.accept);
  }

  let dispatcher: Dispatcher | undefined;
  if (options.fetch === undefined) {
    const dispatcherResult = yield* Effect.try({
      try: (): Dispatcher | undefined => {
        if (channelProxyUrl !== null) {
          return new ProxyAgent({
            uri: channelProxyUrl,
            requestTls: {
              rejectUnauthorized: true,
              ...(options.tlsCa !== undefined ? { ca: normalizeTlsCa(options.tlsCa) } : {}),
            },
          });
        }
        if (useExplicitProxy) {
          const httpProxy = proxyEnv.http_proxy?.trim() || proxyEnv.HTTP_PROXY?.trim();
          const httpsProxy = proxyEnv.https_proxy?.trim() || proxyEnv.HTTPS_PROXY?.trim();
          const noProxy = proxyEnv.no_proxy?.trim() || proxyEnv.NO_PROXY?.trim();
          return new EnvHttpProxyAgent({
            ...(httpProxy ? { httpProxy } : {}),
            ...(httpsProxy ? { httpsProxy } : {}),
            ...(noProxy ? { noProxy } : {}),
            requestTls: {
              rejectUnauthorized: true,
              ...(options.tlsCa !== undefined ? { ca: normalizeTlsCa(options.tlsCa) } : {}),
            },
          });
        }
        if (!validatedUrl.isLoopback && pinnedAddresses.length > 0) {
          return createPinnedHttpsDispatcher(
            pinnedAddresses,
            options.tlsCa !== undefined ? { ca: options.tlsCa } : undefined,
          );
        }
        if (validatedUrl.isLoopback && options.tlsCa !== undefined) {
          return new UndiciAgent({
            connect: {
              ca: normalizeTlsCa(options.tlsCa),
              rejectUnauthorized: true,
            },
          });
        }
        return undefined;
      },
      catch: () => "dispatcher-failed" as const,
    }).pipe(Effect.result);
    if (Result.isFailure(dispatcherResult)) {
      yield* failAndClose("unavailable", 502, "Upstream model service request failed.");
      yield* Fiber.interrupt(disconnectWatcher).pipe(Effect.ignore);
      return;
    }
    dispatcher = dispatcherResult.success;
  }

  const streamUpstream = Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: async () => {
        if (options.fetch !== undefined) {
          return await options.fetch(targetUrl.href, {
            method: "POST",
            headers: upstreamHeaders,
            body: sanitized.bodyBytes,
            redirect: "error",
            signal: abortController.signal,
          });
        }
        const undiciInit: UndiciRequestInit = {
          method: "POST",
          headers: Object.fromEntries(upstreamHeaders.entries()),
          body: sanitized.bodyBytes,
          redirect: "error",
          signal: abortController.signal,
          ...(dispatcher !== undefined ? { dispatcher } : {}),
        };
        return await undiciFetch(targetUrl.href, undiciInit);
      },
      catch: () => "upstream-failed" as const,
    });

    if (abortController.signal.aborted || closed) {
      yield* Effect.tryPromise({
        try: () => response.body?.cancel() ?? Promise.resolve(),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      return;
    }

    // Never forward raw upstream 401/403 bodies, which can echo masked owner API key prefixes.
    if (response.status === 401 || response.status === 403) {
      yield* Effect.tryPromise({
        try: () => response.body?.cancel() ?? Promise.resolve(),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      yield* sendBufferedJsonResponse(response.status, UPSTREAM_AUTH_ERROR_BODY);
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
          const value = step.value as Uint8Array | undefined;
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
