import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PavraFamilyFileRequest,
  pavraFamilyFileProofInput,
} from "@t3tools/contracts/pavraFamilyChat";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { checkRequestDpopProof } from "../auth/dpop.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import * as PavraFamily from "./PavraFamily.ts";
import * as PavraFamilyChat from "./PavraFamilyChat.ts";
import { sanitizeContentDispositionFilename } from "./familyChatLogic.ts";

const MAX_DPOP_HEADER_BYTES = 4 * 1024;
const FILE_DOWNLOAD_RATE_LIMIT_PER_MIN = 20;
const FILE_DOWNLOAD_RATE_WINDOW_MS = 60_000;

const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
} as const;

const decodeFileRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PavraFamilyFileRequest),
  {
    errors: "first",
    onExcessProperty: "error",
  },
);

const errorStatus = (code: PavraFamilyErrorCode): number => {
  switch (code) {
    case "invalid":
      return 400;
    case "denied":
    case "revoked":
    case "invalidCode":
      return 403;
    case "conflict":
    case "used":
      return 409;
    case "expired":
      return 410;
    case "limit":
      return 429;
    case "unavailable":
      return 503;
  }
};

const errorResponse = (code: PavraFamilyErrorCode, status = errorStatus(code)) =>
  HttpServerResponse.jsonUnsafe({ error: code }, { status, headers: RESPONSE_HEADERS });

const isJsonContentType = (header: string | undefined): boolean => {
  if (header === undefined) return false;
  const [mediaType, ...params] = header.split(";").map((part) => part.trim().toLowerCase());
  if (mediaType !== "application/json") return false;
  return params.every((param) => param === "" || param === "charset=utf-8");
};

const isBodyTooLarge = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  typeof error.reason === "object" &&
  error.reason !== null &&
  "_tag" in error.reason &&
  error.reason._tag === "RequestParseError" &&
  "reason" in error.reason &&
  error.reason.reason === "BodyTooLarge";

const decodeUtf8 = (bytes: Uint8Array): string | null => {
  try {
    // Preserve leading UTF-8 BOM so DPoP `ath` binds strictly to raw request bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

const expectedRelayFileUrl = (origin: string): URL | null => {
  const parsed = parsePavraRelayUrl(origin);
  if (parsed === null || parsed.origin !== origin) return null;
  try {
    const url = new URL(PAVRA_FAMILY_FILE_PATH, origin);
    return url.protocol === "https:" && url.origin === origin ? url : null;
  } catch {
    return null;
  }
};

export const layer = Layer.unwrap(
  Effect.sync(() => {
    const downloadBuckets = new Map<string, number[]>();

    const consumeRateLimit = (key: string, nowMs: number): boolean => {
      const cutoff = nowMs - FILE_DOWNLOAD_RATE_WINDOW_MS;
      const existing = downloadBuckets.get(key);
      const active = existing ? existing.filter((ts) => ts > cutoff) : [];
      if (active.length >= FILE_DOWNLOAD_RATE_LIMIT_PER_MIN) {
        downloadBuckets.set(key, active);
        return false;
      }
      active.push(nowMs);
      downloadBuckets.set(key, active);
      if (downloadBuckets.size > 512) {
        for (const [bucketKey, timestamps] of downloadBuckets) {
          if (timestamps.every((ts) => ts <= cutoff)) {
            downloadBuckets.delete(bucketKey);
          }
        }
      }
      return true;
    };

    return HttpRouter.add(
      "POST",
      PAVRA_FAMILY_FILE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const assistant = yield* PavraAssistant;
        const network = assistant.network;
        if (network?.role !== "coordinator") {
          return errorResponse("denied", 403);
        }
        const expectedUrl = expectedRelayFileUrl(network.origin);
        if (expectedUrl === null) {
          return errorResponse("unavailable", 503);
        }
        if (request.method !== "POST") {
          return errorResponse("invalid", 405);
        }
        if (request.url !== PAVRA_FAMILY_FILE_PATH) {
          return errorResponse("invalid", 400);
        }

        const actualUrl = requestUrl(request);
        if (
          Option.isNone(actualUrl) ||
          actualUrl.value.protocol !== "https:" ||
          actualUrl.value.origin !== expectedUrl.origin ||
          actualUrl.value.pathname !== PAVRA_FAMILY_FILE_PATH ||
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
        if (request.headers["content-encoding"] !== undefined) {
          return errorResponse("invalid", 400);
        }
        if (!isJsonContentType(request.headers["content-type"])) {
          return errorResponse("invalid", 400);
        }

        const rawContentLength = request.headers["content-length"];
        if (rawContentLength !== undefined) {
          const trimmedLength = rawContentLength.trim();
          if (!/^\d+$/.test(trimmedLength)) {
            return errorResponse("invalid", 400);
          }
          const contentLength = Number(trimmedLength);
          if (!Number.isSafeInteger(contentLength) || contentLength === 0) {
            return errorResponse("invalid", 400);
          }
          if (contentLength > PAVRA_FAMILY_FILE_REQ_MAX_BYTES) {
            return errorResponse("invalid", 413);
          }
        }

        const bodyResult = yield* request.arrayBuffer.pipe(
          Effect.map((buffer) => new Uint8Array(buffer)),
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(PAVRA_FAMILY_FILE_REQ_MAX_BYTES),
          ),
          Effect.result,
        );
        if (Result.isFailure(bodyResult)) {
          return errorResponse("invalid", isBodyTooLarge(bodyResult.failure) ? 413 : 400);
        }
        if (bodyResult.success.byteLength === 0) {
          return errorResponse("invalid", 400);
        }
        if (bodyResult.success.byteLength > PAVRA_FAMILY_FILE_REQ_MAX_BYTES) {
          return errorResponse("invalid", 413);
        }

        const rawBody = decodeUtf8(bodyResult.success);
        if (rawBody === null) {
          return errorResponse("invalid", 400);
        }

        const dpopHeader = request.headers.dpop;
        if (
          typeof dpopHeader !== "string" ||
          dpopHeader.trim().length === 0 ||
          dpopHeader.length > MAX_DPOP_HEADER_BYTES
        ) {
          return errorResponse("denied", 401);
        }

        // Verify DPoP signature & `ath` before rate-limiting and before consuming replay marker.
        const proofResult = yield* checkRequestDpopProof({
          request,
          proof: dpopHeader,
          expectedAccessToken: pavraFamilyFileProofInput(rawBody),
        }).pipe(Effect.result);
        if (Result.isFailure(proofResult)) {
          return errorResponse("denied", 401);
        }

        // Enforce per-device 20/min download rate limit BEFORE DPoP `consume` so bursts cannot spam secretsDir.
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (!consumeRateLimit(proofResult.success.thumbprint, nowMs)) {
          return errorResponse("limit", 429);
        }

        const decoded = yield* decodeFileRequest(rawBody).pipe(Effect.option);
        if (Option.isNone(decoded)) {
          return errorResponse("invalid", 400);
        }
        if (decoded.value.hostId !== network.id) {
          return errorResponse("denied", 403);
        }

        const pavraFamily = yield* PavraFamily.PavraFamily;
        const familyChat = yield* PavraFamilyChat.PavraFamilyChat;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;

        let replayRejected = false;
        const consumeProof: Effect.Effect<void, PavraFamily.PavraFamilyFailure> =
          proofResult.success.consume.pipe(
            Effect.mapError((error) => {
              if (error._tag === "ServerAuthInvalidCredentialError") {
                replayRejected = true;
                return new PavraFamily.PavraFamilyFailure({ code: "denied" });
              }
              return new PavraFamily.PavraFamilyFailure({ code: "unavailable" });
            }),
          );

        const outcome = yield* startup
          .enqueueCommand(
            Effect.gen(function* () {
              const verified = yield* pavraFamily.verifyActiveDevice(
                decoded.value.deviceId,
                proofResult.success.thumbprint,
              );
              // Burn replay marker before serving authenticated file bytes.
              yield* consumeProof;
              return yield* familyChat.readRoomFile(
                verified.member.id,
                decoded.value.roomId,
                decoded.value.fileId,
              );
            }),
          )
          .pipe(
            Effect.catchTags({
              ServerRuntimeStartupError: () =>
                Effect.fail(new PavraFamily.PavraFamilyFailure({ code: "unavailable" })),
            }),
            Effect.result,
          );

        if (Result.isFailure(outcome)) {
          const code = outcome.failure.code;
          return errorResponse(code, replayRejected && code === "denied" ? 401 : errorStatus(code));
        }

        const { file, bytes } = outcome.success;
        if (bytes.byteLength > PAVRA_FAMILY_SHARED_FILE_MAX_BYTES) {
          return errorResponse("unavailable", 503);
        }

        return HttpServerResponse.uint8Array(bytes, {
          status: 200,
          headers: {
            ...RESPONSE_HEADERS,
            "content-type": file.mimeType,
            "content-disposition": sanitizeContentDispositionFilename(file.name),
          },
        });
      }),
    );
  }),
);
