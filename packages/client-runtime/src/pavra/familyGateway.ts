// oxlint-disable effecttsgo/global-timers -- Imperative fetch timeout timers must arm and clear synchronously.
import { PavraFamilyErrorResponse, PavraFamilyInvitation } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  PavraFamilyGatewayCatalogRequest,
  PavraFamilyGatewayCatalogResponse,
  pavraFamilyGatewayProofInput,
} from "@t3tools/contracts/pavraFamilyGateway";
import { pavraHostId } from "@t3tools/shared/pavra/relay";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DpopProof from "../relay/dpopProof.ts";
import { PavraFamilyError, type PavraFamilyLocation } from "./family.ts";
import { resolvePavraRelayUrl } from "./url.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const STRICT_DECODE_OPTIONS = { onExcessProperty: "error" } as const;

const DEFAULT_CRYPTO_LAYER: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.mergeAll(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
);

export class PavraFamilyGatewayUnsupportedError extends Schema.TaggedError<PavraFamilyGatewayUnsupportedError>()(
  "PavraFamilyGatewayUnsupportedError",
  {},
) {
  override get message(): string {
    return "Coordinator does not support shared models yet.";
  }
}

export const isPavraFamilyGatewayUnsupportedError = Schema.is(PavraFamilyGatewayUnsupportedError);

const isPavraFamilyError = Schema.is(PavraFamilyError);
const isValidOriginSyntax = Schema.is(PavraFamilyInvitation.fields.origin);
const isValidUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const decodeCatalogResponseStrict = Schema.decodeUnknownOption(
  PavraFamilyGatewayCatalogResponse,
  STRICT_DECODE_OPTIONS,
);
const decodeErrorResponseStrict = Schema.decodeUnknownOption(
  PavraFamilyErrorResponse,
  STRICT_DECODE_OPTIONS,
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJsonObject<A>(
  raw: string,
  decode: (input: unknown) => Option.Option<A>,
): Option.Option<A> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? decode(parsed) : Option.none();
  } catch {
    return Option.none();
  }
}

export interface FetchPavraFamilyGatewayCatalogOptions<KeyError = unknown> {
  readonly location: PavraFamilyLocation;
  readonly loadKey: () => Effect.Effect<DpopProof.DpopProofKey, KeyError>;
  readonly cryptoLayer?: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PavraFamilyGatewayCatalogResult {
  readonly origin: string;
  readonly hostId: string;
  readonly deviceId: string;
  readonly catalog: PavraFamilyGatewayCatalogResponse;
}

export async function fetchPavraFamilyGatewayCatalog<KeyError = unknown>(
  options: FetchPavraFamilyGatewayCatalogOptions<KeyError>,
): Promise<PavraFamilyGatewayCatalogResult> {
  const { location } = options;
  if (!isValidOriginSyntax(location.origin) || !isValidUuid(location.deviceId)) {
    throw new PavraFamilyError({ code: "invalid" });
  }

  let hostId: string;
  try {
    const resolved = resolvePavraRelayUrl(location.origin, "http");
    if (
      resolved === null ||
      resolved.origin !== location.origin ||
      resolved.path !== "/" ||
      resolved.url !== `${location.origin}/`
    ) {
      throw new PavraFamilyError({ code: "invalid" });
    }
    hostId = pavraHostId(resolved.publicKey);
  } catch (error) {
    if (isPavraFamilyError(error)) throw error;
    throw new PavraFamilyError({ code: "invalid" });
  }

  const cryptoLayer = options.cryptoLayer ?? DEFAULT_CRYPTO_LAYER;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const url = `${location.origin}${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`;
  const body = JSON.stringify({
    hostId,
    deviceId: location.deviceId,
  } satisfies PavraFamilyGatewayCatalogRequest);

  let proof: string;
  try {
    const key = await Effect.runPromise(Effect.suspend(() => options.loadKey()));
    proof = await Effect.runPromise(
      DpopProof.createProof({
        method: "POST",
        url,
        accessToken: pavraFamilyGatewayProofInput(body),
        key,
      }).pipe(Effect.provide(cryptoLayer)),
    );
  } catch {
    throw new PavraFamilyError({ code: "unavailable" });
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      throw new PavraFamilyError({ code: "unavailable" });
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let text: string;
  try {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        dpop: proof,
      },
      body,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    text = await response.text();
  } catch {
    throw new PavraFamilyError({ code: "unavailable" });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }

  if (response.redirected) {
    throw new PavraFamilyError({ code: "unavailable" });
  }
  if (response.status === 200) {
    const decoded = decodeJsonObject(text, decodeCatalogResponseStrict);
    if (Option.isNone(decoded)) {
      throw new PavraFamilyError({ code: "unavailable" });
    }
    return {
      origin: location.origin,
      hostId,
      deviceId: location.deviceId,
      catalog: decoded.value,
    };
  }
  if (response.status >= 400 && response.status < 500) {
    const decodedError = decodeJsonObject(text, decodeErrorResponseStrict);
    if (Option.isSome(decodedError)) {
      throw new PavraFamilyError({ code: decodedError.value.error });
    }
    if (response.status === 404 || response.status === 405) {
      throw new PavraFamilyGatewayUnsupportedError();
    }
    if (response.status === 401 || response.status === 403) {
      throw new PavraFamilyError({ code: "denied" });
    }
  }
  if (response.status === 501) {
    throw new PavraFamilyGatewayUnsupportedError();
  }
  throw new PavraFamilyError({ code: "unavailable" });
}
