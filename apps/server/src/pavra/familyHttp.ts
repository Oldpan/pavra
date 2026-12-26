import {
  PAVRA_FAMILY_DEVICE_PATH,
  PAVRA_FAMILY_MAX_BODY_BYTES,
  type PavraFamilyErrorCode,
  PavraFamilyRequest,
  PavraFamilySession,
  pavraFamilyProofInput,
} from "@t3tools/contracts/pavraFamily";
import { parsePavraRelayUrl } from "@t3tools/shared/pavra/relay";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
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

const MAX_DPOP_HEADER_BYTES = 4 * 1024;

const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
} as const;

const decodeFamilyRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(PavraFamilyRequest), {
  errors: "first",
  onExcessProperty: "error",
});
const encodeFamilySession = Schema.encodeEffect(Schema.toCodecJson(PavraFamilySession));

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

const expectedRelayUrl = (origin: string): URL | null => {
  const parsed = parsePavraRelayUrl(origin);
  if (parsed === null || parsed.origin !== origin) return null;
  try {
    const url = new URL(PAVRA_FAMILY_DEVICE_PATH, origin);
    return url.protocol === "https:" && url.origin === origin ? url : null;
  } catch {
    return null;
  }
};

export const layer = HttpRouter.add(
  "POST",
  PAVRA_FAMILY_DEVICE_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const assistant = yield* PavraAssistant;
    const network = assistant.network;
    if (network?.role !== "coordinator") {
      return errorResponse("denied", 403);
    }

    const expectedUrl = expectedRelayUrl(network.origin);
    if (expectedUrl === null) {
      return errorResponse("unavailable", 503);
    }

    if (request.method !== "POST") {
      return errorResponse("invalid", 405);
    }
    if (request.url !== PAVRA_FAMILY_DEVICE_PATH) {
      return errorResponse("invalid", 400);
    }

    const actualUrl = requestUrl(request);
    if (
      Option.isNone(actualUrl) ||
      actualUrl.value.protocol !== "https:" ||
      actualUrl.value.origin !== expectedUrl.origin ||
      actualUrl.value.pathname !== PAVRA_FAMILY_DEVICE_PATH ||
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
      if (contentLength > PAVRA_FAMILY_MAX_BODY_BYTES) {
        return errorResponse("invalid", 413);
      }
    }

    const bodyResult = yield* request.arrayBuffer.pipe(
      Effect.map((buffer) => new Uint8Array(buffer)),
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(PAVRA_FAMILY_MAX_BODY_BYTES),
      ),
      Effect.result,
    );
    if (Result.isFailure(bodyResult)) {
      return errorResponse("invalid", isBodyTooLarge(bodyResult.failure) ? 413 : 400);
    }
    if (bodyResult.success.byteLength === 0) {
      return errorResponse("invalid", 400);
    }
    if (bodyResult.success.byteLength > PAVRA_FAMILY_MAX_BODY_BYTES) {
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

    // Bind `ath` to the exact raw UTF-8 body before parsing untrusted JSON.
    const proofResult = yield* checkRequestDpopProof({
      request,
      proof: dpopHeader,
      expectedAccessToken: pavraFamilyProofInput(rawBody),
    }).pipe(Effect.result);
    if (Result.isFailure(proofResult)) {
      return errorResponse("denied", 401);
    }

    const decoded = yield* decodeFamilyRequest(rawBody).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      return errorResponse("invalid", 400);
    }
    if (decoded.value.hostId !== network.id) {
      return errorResponse("denied", 403);
    }

    let consumed = false;
    let replayRejected = false;
    const consume: Effect.Effect<void, PavraFamily.PavraFamilyFailure> =
      proofResult.success.consume.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            consumed = true;
          }),
        ),
        Effect.mapError((error) => {
          if (error._tag === "ServerAuthInvalidCredentialError") {
            replayRejected = true;
            return new PavraFamily.PavraFamilyFailure({ code: "denied" });
          }
          return new PavraFamily.PavraFamilyFailure({ code: "unavailable" });
        }),
      );

    const family = yield* PavraFamily.PavraFamily;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const runDevice = Effect.gen(function* () {
      const session = yield* family.device(decoded.value, proofResult.success.thumbprint, consume);
      // Returning authenticated session state without consuming the proof would permit replay.
      if (!consumed && session.state !== "signedOut") {
        yield* consume;
      }
      return session;
    });

    const outcome = yield* startup.enqueueCommand(runDevice).pipe(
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

    const encoded = yield* encodeFamilySession(outcome.success).pipe(Effect.option);
    if (Option.isNone(encoded)) {
      return errorResponse("unavailable", 503);
    }
    return HttpServerResponse.jsonUnsafe(encoded.value, {
      status: 200,
      headers: RESPONSE_HEADERS,
    });
  }),
);
