// oxlint-disable effecttsgo/global-timers -- Imperative fetch timeout and retry abort timers must arm and clear synchronously.
import {
  PAVRA_FAMILY_DEVICE_PATH,
  PavraFamilyAction,
  PavraFamilyErrorCode,
  PavraFamilyErrorResponse,
  PavraFamilyInvitation,
  type PavraFamilyAvatar,
  type PavraFamilyRequest,
  PavraFamilySession,
  pavraFamilyProofInput,
} from "@t3tools/contracts/pavraFamily";
import { pavraHostId } from "@t3tools/shared/pavra/relay";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as DpopProof from "../relay/dpopProof.ts";
import { resolvePavraRelayUrl } from "./url.ts";

export const PAVRA_FAMILY_KEY_PREFIX = "PAVRA-FAMILY-1.";
export const PAVRA_FAMILY_CODE_PREFIX = "PAVRA-FAMILY-CODE-1.";

const MAX_ENCODED_KEY_LENGTH = 2_048;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const STRICT_CODE_PATTERN = /^[0-9]{8}$/;
const MANUAL_CODE_PATTERN = /^[0-9](?:[ -]?[0-9]){7}$/;
const STRICT_DECODE_OPTIONS = { onExcessProperty: "error" } as const;
const RETRYABLE_ACTIONS = new Set<PavraFamilyAction["action"]>([
  "join",
  "claim",
  "status",
  "profile",
  "logout",
]);

const DEFAULT_CRYPTO_LAYER: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.mergeAll(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
);

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface PavraFamilyLocation {
  readonly origin: string;
  readonly deviceId: string;
}

const PavraFamilyLocationSchema = Schema.Struct({
  origin: PavraFamilyInvitation.fields.origin,
  deviceId: Schema.String.check(Schema.isUUID()),
});

const decodeInvitationStrict = Schema.decodeUnknownOption(
  PavraFamilyInvitation,
  STRICT_DECODE_OPTIONS,
);
const decodeActionStrict = Schema.decodeUnknownOption(PavraFamilyAction, STRICT_DECODE_OPTIONS);
const decodeSessionStrict = Schema.decodeUnknownOption(PavraFamilySession, STRICT_DECODE_OPTIONS);
const decodeErrorResponseStrict = Schema.decodeUnknownOption(
  PavraFamilyErrorResponse,
  STRICT_DECODE_OPTIONS,
);
const decodeLocationStrict = Schema.decodeUnknownOption(
  PavraFamilyLocationSchema,
  STRICT_DECODE_OPTIONS,
);
const isFamilyErrorCode = Schema.is(PavraFamilyErrorCode);
const isValidOriginSyntax = Schema.is(PavraFamilyInvitation.fields.origin);

// Carries only a safe error code so raw keys, confirmation codes, DPoP proofs, and payloads never leak.
export class PavraFamilyError extends Schema.TaggedError<PavraFamilyError>()("PavraFamilyError", {
  code: PavraFamilyErrorCode,
}) {
  override get message(): string {
    return `Pavra family request failed (${this.code}).`;
  }
}

const familyError = (code: PavraFamilyErrorCode): PavraFamilyError =>
  new PavraFamilyError({ code });

export function familyErrorCode(error: unknown): PavraFamilyErrorCode {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (Cause.isCause(current)) {
      const failure = Option.getOrNull(Cause.findErrorOption(current));
      if (failure === null) break;
      current = failure;
      continue;
    }
    if (typeof current === "object") {
      const record = current as {
        readonly code?: unknown;
        readonly error?: unknown;
        readonly cause?: unknown;
      };
      if (isFamilyErrorCode(record.code)) return record.code;
      if (isFamilyErrorCode(record.error)) return record.error;
      if ("cause" in record && record.cause !== undefined) {
        current = record.cause;
        continue;
      }
    }
    break;
  }
  return "unavailable";
}

interface ValidatedFamilyOrigin {
  readonly origin: string;
  readonly hostId: string;
}

interface StoredLocation {
  readonly origin: ValidatedFamilyOrigin;
  readonly deviceId: string;
}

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

function parseFamilyOrigin(origin: string): ValidatedFamilyOrigin | null {
  if (!isValidOriginSyntax(origin)) return null;
  try {
    const resolved = resolvePavraRelayUrl(origin, "http");
    if (
      resolved === null ||
      resolved.origin !== origin ||
      resolved.path !== "/" ||
      resolved.url !== `${origin}/`
    ) {
      return null;
    }
    return { origin: resolved.origin, hostId: pavraHostId(resolved.publicKey) };
  } catch {
    return null;
  }
}

function toPublicLocation(location: StoredLocation): PavraFamilyLocation {
  return { origin: location.origin.origin, deviceId: location.deviceId };
}

function sameLocation(a: PavraFamilyLocation | null, b: PavraFamilyLocation | null): boolean {
  if (a === null || b === null) return a === b;
  return a.origin === b.origin && a.deviceId === b.deviceId;
}

function parseStoredLocation(raw: string): StoredLocation | null {
  const decoded = decodeJsonObject(raw, decodeLocationStrict);
  if (Option.isNone(decoded)) return null;
  const origin = parseFamilyOrigin(decoded.value.origin);
  return origin === null ? null : { origin, deviceId: decoded.value.deviceId };
}

export function encodeFamilyKey(invitation: PavraFamilyInvitation): string {
  const decoded = decodeInvitationStrict(invitation);
  if (Option.isNone(decoded) || parseFamilyOrigin(decoded.value.origin) === null) {
    throw familyError("invalid");
  }
  const { origin, key, kind, expiresAt } = decoded.value;
  return `${PAVRA_FAMILY_KEY_PREFIX}${Base64Url.encode(utf8Encoder.encode(JSON.stringify({ origin, key, kind, expiresAt })))}`;
}

export function parseFamilyKey(raw: string): PavraFamilyInvitation | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length <= PAVRA_FAMILY_KEY_PREFIX.length ||
    trimmed.length > MAX_ENCODED_KEY_LENGTH ||
    !trimmed.startsWith(PAVRA_FAMILY_KEY_PREFIX)
  ) {
    return null;
  }
  const encoded = trimmed.slice(PAVRA_FAMILY_KEY_PREFIX.length);
  if (!BASE64URL_PATTERN.test(encoded)) return null;
  const decodedBytes = Base64Url.decode(encoded);
  if (Result.isFailure(decodedBytes) || Base64Url.encode(decodedBytes.success) !== encoded) {
    return null;
  }
  let utf8: string;
  try {
    utf8 = utf8Decoder.decode(decodedBytes.success);
  } catch {
    return null;
  }
  const invitation = decodeJsonObject(utf8, decodeInvitationStrict);
  if (Option.isNone(invitation) || parseFamilyOrigin(invitation.value.origin) === null) {
    return null;
  }
  return invitation.value;
}

export function encodeFamilyCode(code: string): string {
  if (typeof code !== "string" || !STRICT_CODE_PATTERN.test(code)) {
    throw familyError("invalid");
  }
  return `${PAVRA_FAMILY_CODE_PREFIX}${code}`;
}

export function parseFamilyCode(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith(PAVRA_FAMILY_CODE_PREFIX)) {
    const digits = trimmed.slice(PAVRA_FAMILY_CODE_PREFIX.length);
    return STRICT_CODE_PATTERN.test(digits) ? digits : null;
  }
  return MANUAL_CODE_PATTERN.test(trimmed) ? trimmed.replace(/[ -]/g, "") : null;
}

type FamilyMemberCommand = Exclude<PavraFamilyAction, { readonly action: "join" | "claim" }>;

export interface PavraFamilyClientOptions<KeyError = unknown> {
  readonly loadKey: () => Effect.Effect<DpopProof.DpopProofKey, KeyError>;
  readonly read: () => Promise<string | null>;
  readonly write: (value: string | null) => Promise<void>;
  readonly cryptoLayer?: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

export interface PavraFamilyClient {
  readonly restore: () => Promise<PavraFamilySession>;
  readonly join: (
    invitation: PavraFamilyInvitation,
    profile: {
      readonly name: string;
      readonly avatar: PavraFamilyAvatar;
      readonly label: string;
    },
  ) => Promise<PavraFamilySession>;
  readonly claim: (invitation: PavraFamilyInvitation, label: string) => Promise<PavraFamilySession>;
  readonly send: (command: FamilyMemberCommand) => Promise<PavraFamilySession>;
  readonly forgetLocal: () => Promise<void>;
}

type RequestMode = "read" | "logout" | "mutate";

type LatestOutcome =
  | { readonly kind: "revoked" }
  | { readonly kind: "signedOut" }
  | { readonly kind: "session"; readonly session: PavraFamilySession };

type HttpReplyOutcome =
  | { readonly kind: "ok"; readonly session: PavraFamilySession }
  | { readonly kind: "retry" }
  | { readonly kind: "fail"; readonly code: PavraFamilyErrorCode };

function stripSessionInvitation(session: PavraFamilySession): PavraFamilySession {
  if (session.state !== "active" || session.invitation === undefined) return session;
  const { invitation: _omitted, ...rest } = session;
  return rest;
}

function validateSessionResponse(
  session: PavraFamilySession,
  action: PavraFamilyAction,
  expectedOrigin: string,
): boolean {
  if (session.state === "active") {
    const hasSelf = session.member.devices.some((device) => device.id === session.deviceId);
    const ownDeviceInvites = session.invites.every(
      (invite) => invite.kind === "device" && invite.memberId === session.member.id,
    );
    const invitationValid =
      action.action === "inviteDevice"
        ? session.invitation !== undefined &&
          session.invitation.kind === "device" &&
          session.invitation.origin === expectedOrigin
        : session.invitation === undefined;
    if (!hasSelf || !ownDeviceInvites || !invitationValid) return false;
  }
  switch (action.action) {
    case "join":
      return session.state === "active";
    case "claim":
      return session.state === "pending" || session.state === "active";
    case "logout":
      return session.state === "signedOut";
    case "status":
      return session.state === "signedOut" || session.deviceId === action.deviceId;
    case "revokeDevice":
      return (
        session.state === "signedOut" ||
        (session.state === "active" && session.deviceId === action.deviceId)
      );
    case "profile":
    case "inviteDevice":
    case "confirm":
    case "revokeInvite":
      return session.state === "active" && session.deviceId === action.deviceId;
  }
}

function decodeHttpReply(
  reply: { readonly status: number; readonly text: string; readonly redirected: boolean },
  command: PavraFamilyAction,
  expectedOrigin: string,
): HttpReplyOutcome {
  if (reply.redirected) {
    return { kind: "fail", code: "unavailable" };
  }
  if (reply.status === 200) {
    const decoded = decodeJsonObject(reply.text, decodeSessionStrict);
    return Option.isSome(decoded) && validateSessionResponse(decoded.value, command, expectedOrigin)
      ? { kind: "ok", session: decoded.value }
      : { kind: "fail", code: "unavailable" };
  }
  if (reply.status >= 400 && reply.status < 500) {
    const decodedError = decodeJsonObject(reply.text, decodeErrorResponseStrict);
    if (Option.isSome(decodedError) && decodedError.value.error !== "unavailable") {
      return { kind: "fail", code: decodedError.value.error };
    }
  }
  return { kind: "retry" };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createPavraFamilyClient<KeyError = unknown>(
  options: PavraFamilyClientOptions<KeyError>,
): PavraFamilyClient {
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
  const retryDelayMs =
    options.retryDelayMs !== undefined &&
    Number.isFinite(options.retryDelayMs) &&
    options.retryDelayMs >= 0
      ? options.retryDelayMs
      : DEFAULT_RETRY_DELAY_MS;
  const cryptoLayer = options.cryptoLayer ?? DEFAULT_CRYPTO_LAYER;

  let cachedKey: DpopProof.DpopProofKey | null = null;
  let loadingKey: Promise<DpopProof.DpopProofKey> | null = null;
  let epoch = 0;
  let mutationSequence = 0;
  let activeRedeem: object | null = null;
  let forgetInFlight: Promise<void> | null = null;
  let latestOutcome: LatestOutcome | null = null;
  // undefined = storage not yet observed; null = observed signed out; object = last observed or written location.
  let trackedLocation: PavraFamilyLocation | null | undefined = undefined;
  let storageChain: Promise<void> = Promise.resolve();
  const inFlight = new Set<{ readonly epoch: number; readonly controller: AbortController }>();

  async function resolveProofKey(): Promise<DpopProof.DpopProofKey> {
    if (cachedKey !== null) return cachedKey;
    if (loadingKey !== null) return loadingKey;
    const keyEpoch = epoch;
    const pending = Effect.runPromise(Effect.suspend(() => options.loadKey()))
      .then(
        (key) => {
          if (epoch === keyEpoch) cachedKey = key;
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

  async function createProofHeader(url: string, body: string): Promise<string> {
    const key = await resolveProofKey();
    try {
      return await Effect.runPromise(
        DpopProof.createProof({
          method: "POST",
          url,
          accessToken: pavraFamilyProofInput(body),
          key,
        }).pipe(Effect.provide(cryptoLayer)),
      );
    } catch {
      throw familyError("unavailable");
    }
  }

  function abortEpochAtMost(maxEpoch: number): void {
    for (const entry of inFlight) {
      if (entry.epoch <= maxEpoch) entry.controller.abort();
    }
  }

  async function withTrackedAbort<T>(
    startEpoch: number,
    run: (controller: AbortController) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    if (epoch !== startEpoch) controller.abort();
    const entry = { epoch: startEpoch, controller };
    inFlight.add(entry);
    try {
      return await run(controller);
    } finally {
      inFlight.delete(entry);
    }
  }

  async function waitForStorageChain(): Promise<void> {
    let current = storageChain;
    while (true) {
      await current;
      if (storageChain === current) return;
      current = storageChain;
    }
  }

  function persistLocationIfCurrent(
    expectedEpoch: number,
    location: PavraFamilyLocation,
  ): Promise<boolean> {
    const operation = storageChain.then(async () => {
      if (expectedEpoch !== epoch) return false;
      let currentRaw: string | null;
      try {
        currentRaw = await options.read();
      } catch {
        throw familyError("unavailable");
      }
      if (expectedEpoch !== epoch) return false;
      if (currentRaw !== null) {
        const currentLocation = parseStoredLocation(currentRaw);
        if (
          currentLocation !== null &&
          !sameLocation(toPublicLocation(currentLocation), location)
        ) {
          return false;
        }
      }
      const serialized = JSON.stringify({ origin: location.origin, deviceId: location.deviceId });
      try {
        await options.write(serialized);
      } catch {
        throw familyError("unavailable");
      }
      trackedLocation = { origin: location.origin, deviceId: location.deviceId };
      return expectedEpoch === epoch;
    });
    storageChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function clearCorruptIfCurrent(expectedEpoch: number): Promise<boolean> {
    const operation = storageChain.then(async () => {
      if (expectedEpoch !== epoch) return false;
      let currentRaw: string | null;
      try {
        currentRaw = await options.read();
      } catch {
        throw familyError("unavailable");
      }
      if (expectedEpoch !== epoch) return false;
      if (currentRaw !== null) {
        if (parseStoredLocation(currentRaw) !== null) return false;
        try {
          await options.write(null);
        } catch {
          throw familyError("unavailable");
        }
      }
      trackedLocation = null;
      return expectedEpoch === epoch;
    });
    storageChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async function readSnapshot(adoptExternal: boolean) {
    await waitForStorageChain();
    const startEpoch = epoch;
    const startMutation = mutationSequence;
    let raw: string | null;
    try {
      raw = await options.read();
    } catch {
      throw familyError("unavailable");
    }
    const location = raw === null ? null : parseStoredLocation(raw);
    const superseded = epoch !== startEpoch;
    if (!superseded) {
      const publicLocation = location === null ? null : toPublicLocation(location);
      const changed =
        trackedLocation !== undefined && !sameLocation(trackedLocation, publicLocation);
      if (adoptExternal) {
        if (changed) {
          epoch += 1;
          abortEpochAtMost(startEpoch);
          latestOutcome = null;
          trackedLocation = publicLocation;
          return {
            raw,
            location,
            startEpoch: epoch,
            startMutation: mutationSequence,
            superseded: false,
          };
        }
        trackedLocation = publicLocation;
      } else if (publicLocation === null && changed) {
        epoch += 1;
        abortEpochAtMost(startEpoch);
        latestOutcome = null;
        trackedLocation = null;
        return {
          raw,
          location,
          startEpoch: epoch,
          startMutation: mutationSequence,
          superseded: false,
        };
      }
    }
    return {
      raw,
      location,
      startEpoch,
      startMutation,
      superseded,
    };
  }

  function reconcileSuperseded(mode: RequestMode): PavraFamilySession {
    if (latestOutcome?.kind === "revoked") {
      if (mode === "logout") return { state: "signedOut" };
      throw familyError("revoked");
    }
    if (latestOutcome?.kind === "signedOut") {
      return { state: "signedOut" };
    }
    if (latestOutcome?.kind === "session" && mode === "read") {
      return latestOutcome.session;
    }
    throw familyError("conflict");
  }

  async function commitTerminal(
    startEpoch: number,
    kind: "revoked" | "signedOut",
    expectedLocation: PavraFamilyLocation,
  ): Promise<"committed" | "superseded" | "conflict"> {
    if (startEpoch !== epoch) return "superseded";
    epoch += 1;
    const commitEpoch = epoch;
    latestOutcome = null;
    abortEpochAtMost(startEpoch);

    const operation = storageChain.then(
      async (): Promise<"committed" | "superseded" | "conflict"> => {
        if (commitEpoch !== epoch) return "superseded";
        let currentRaw: string | null;
        try {
          currentRaw = await options.read();
        } catch {
          throw familyError("unavailable");
        }
        if (commitEpoch !== epoch) return "superseded";
        if (currentRaw !== null) {
          const currentLocation = parseStoredLocation(currentRaw);
          if (
            currentLocation !== null &&
            !sameLocation(toPublicLocation(currentLocation), expectedLocation)
          ) {
            return "conflict";
          }
          try {
            await options.write(null);
          } catch {
            throw familyError("unavailable");
          }
        }
        trackedLocation = null;
        if (commitEpoch !== epoch) return "superseded";
        latestOutcome = { kind };
        return "committed";
      },
    );
    storageChain = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await operation;
    } catch (error) {
      if (kind === "revoked") throw familyError("revoked");
      throw error;
    }
  }

  async function postFamilyCommand(
    origin: ValidatedFamilyOrigin,
    command: PavraFamilyAction,
    startEpoch: number,
  ): Promise<PavraFamilySession> {
    const url = `${origin.origin}${PAVRA_FAMILY_DEVICE_PATH}`;
    const body = JSON.stringify({ hostId: origin.hostId, command } satisfies PavraFamilyRequest);
    const maxAttempts = RETRYABLE_ACTIONS.has(command.action) ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (epoch !== startEpoch) throw familyError("conflict");
      const proof = await createProofHeader(url, body);
      if (epoch !== startEpoch) throw familyError("conflict");

      const outcome = await withTrackedAbort(startEpoch, async (controller) => {
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const fetchImpl = options.fetch ?? globalThis.fetch;
          const response = await fetchImpl(url, {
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
          const redirected = response.redirected || (response.url !== "" && response.url !== url);
          const text = redirected ? "" : await response.text();
          return decodeHttpReply(
            { status: response.status, text, redirected },
            command,
            origin.origin,
          );
        } catch {
          return epoch !== startEpoch
            ? ({ kind: "fail", code: "conflict" } as const)
            : ({ kind: "retry" } as const);
        } finally {
          clearTimeout(timer);
        }
      });

      if (outcome.kind === "ok") return outcome.session;
      if (outcome.kind === "fail") throw familyError(outcome.code);
      if (attempt + 1 < maxAttempts) {
        if (retryDelayMs > 0) {
          await withTrackedAbort(startEpoch, (controller) =>
            sleepAbortable(retryDelayMs, controller.signal),
          );
        }
        continue;
      }
      throw familyError("unavailable");
    }

    throw familyError("unavailable");
  }

  async function runMemberCommand(
    origin: ValidatedFamilyOrigin,
    command: FamilyMemberCommand,
    startEpoch: number,
    startMutation: number,
    mode: RequestMode,
  ): Promise<PavraFamilySession> {
    const expectedLocation: PavraFamilyLocation = {
      origin: origin.origin,
      deviceId: command.deviceId,
    };
    let session: PavraFamilySession;
    try {
      session = await postFamilyCommand(origin, command, startEpoch);
    } catch (error) {
      if (epoch !== startEpoch) {
        await waitForStorageChain();
        return reconcileSuperseded(mode);
      }
      if (familyErrorCode(error) === "revoked") {
        if (mode === "logout") {
          const status = await commitTerminal(startEpoch, "signedOut", expectedLocation);
          if (status === "committed") return { state: "signedOut" };
          if (status === "conflict") throw familyError("conflict");
          await waitForStorageChain();
          return reconcileSuperseded("logout");
        }
        const status = await commitTerminal(startEpoch, "revoked", expectedLocation);
        if (status === "conflict") throw familyError("conflict");
        throw familyError("revoked");
      }
      throw error;
    }

    if (epoch !== startEpoch) {
      await waitForStorageChain();
      return reconcileSuperseded(mode);
    }

    if (session.state === "signedOut") {
      const status = await commitTerminal(startEpoch, "signedOut", expectedLocation);
      if (status === "committed") return { state: "signedOut" };
      if (status === "conflict") throw familyError("conflict");
      await waitForStorageChain();
      return reconcileSuperseded(mode === "logout" ? "logout" : "read");
    }

    if (
      mode === "read" &&
      mutationSequence !== startMutation &&
      latestOutcome?.kind === "session"
    ) {
      return latestOutcome.session;
    }

    if (mode === "mutate") mutationSequence += 1;
    latestOutcome = { kind: "session", session: stripSessionInvitation(session) };
    return session;
  }

  async function redeemInvitation(
    invitation: PavraFamilyInvitation,
    expectedKind: "join" | "device",
    buildCommand: (validInvitation: PavraFamilyInvitation) => unknown,
  ): Promise<PavraFamilySession> {
    const validInvitation = decodeInvitationStrict(invitation);
    if (Option.isNone(validInvitation) || validInvitation.value.kind !== expectedKind) {
      throw familyError("invalid");
    }
    const validOrigin = parseFamilyOrigin(validInvitation.value.origin);
    const decodedCommand = decodeActionStrict(buildCommand(validInvitation.value));
    if (validOrigin === null || Option.isNone(decodedCommand)) {
      throw familyError("invalid");
    }

    if (activeRedeem !== null) throw familyError("conflict");
    const redeem = {};
    activeRedeem = redeem;
    try {
      const snapshot = await readSnapshot(false);
      if (snapshot.superseded || activeRedeem !== redeem || snapshot.location !== null) {
        throw familyError("conflict");
      }

      let session: PavraFamilySession;
      try {
        session = await postFamilyCommand(validOrigin, decodedCommand.value, snapshot.startEpoch);
      } catch (error) {
        if (epoch !== snapshot.startEpoch || activeRedeem !== redeem) {
          throw familyError("conflict");
        }
        throw error;
      }

      if (session.state === "signedOut") throw familyError("unavailable");
      if (epoch !== snapshot.startEpoch || activeRedeem !== redeem) {
        throw familyError("conflict");
      }

      epoch += 1;
      const commitEpoch = epoch;
      abortEpochAtMost(snapshot.startEpoch);

      const persisted = await persistLocationIfCurrent(commitEpoch, {
        origin: validOrigin.origin,
        deviceId: session.deviceId,
      });
      if (!persisted || epoch !== commitEpoch) throw familyError("conflict");
      latestOutcome = { kind: "session", session: stripSessionInvitation(session) };
      return session;
    } finally {
      if (activeRedeem === redeem) activeRedeem = null;
    }
  }

  return {
    async restore(): Promise<PavraFamilySession> {
      const snapshot = await readSnapshot(true);
      if (snapshot.superseded) {
        await waitForStorageChain();
        return reconcileSuperseded("read");
      }
      if (snapshot.raw === null) return { state: "signedOut" };
      if (snapshot.location === null) {
        const persisted = await clearCorruptIfCurrent(snapshot.startEpoch);
        if (persisted) return { state: "signedOut" };
        await waitForStorageChain();
        return reconcileSuperseded("read");
      }
      return runMemberCommand(
        snapshot.location.origin,
        { action: "status", deviceId: snapshot.location.deviceId },
        snapshot.startEpoch,
        snapshot.startMutation,
        "read",
      );
    },

    async join(invitation, profile): Promise<PavraFamilySession> {
      if (!isPlainObject(profile)) throw familyError("invalid");
      return redeemInvitation(invitation, "join", (validInvitation) => ({
        action: "join",
        key: validInvitation.key,
        name: profile.name,
        avatar: profile.avatar,
        label: profile.label,
      }));
    },

    async claim(invitation, label): Promise<PavraFamilySession> {
      return redeemInvitation(invitation, "device", (validInvitation) => ({
        action: "claim",
        key: validInvitation.key,
        label,
      }));
    },

    async send(commandInput): Promise<PavraFamilySession> {
      if (!isPlainObject(commandInput)) throw familyError("invalid");
      const decodedCommand = decodeActionStrict(commandInput);
      if (
        Option.isNone(decodedCommand) ||
        decodedCommand.value.action === "join" ||
        decodedCommand.value.action === "claim" ||
        (decodedCommand.value.action === "revokeDevice" &&
          decodedCommand.value.targetId === decodedCommand.value.deviceId)
      ) {
        throw familyError("invalid");
      }
      const command = decodedCommand.value;
      const mode: RequestMode =
        command.action === "logout" ? "logout" : command.action === "status" ? "read" : "mutate";

      const snapshot = await readSnapshot(false);
      if (snapshot.superseded) {
        await waitForStorageChain();
        return reconcileSuperseded(mode);
      }
      if (snapshot.raw === null) {
        if (command.action === "logout") return { state: "signedOut" };
        throw familyError("invalid");
      }
      if (snapshot.location === null || snapshot.location.deviceId !== command.deviceId) {
        throw familyError("invalid");
      }
      const publicLocation = toPublicLocation(snapshot.location);
      if (trackedLocation === undefined) {
        trackedLocation = publicLocation;
      } else if (!sameLocation(trackedLocation, publicLocation)) {
        throw familyError("conflict");
      }
      return runMemberCommand(
        snapshot.location.origin,
        command,
        snapshot.startEpoch,
        snapshot.startMutation,
        mode,
      );
    },

    async forgetLocal(): Promise<void> {
      activeRedeem = null;
      if (forgetInFlight !== null) return forgetInFlight;

      const prevEpoch = epoch;
      epoch += 1;
      const commitEpoch = epoch;
      latestOutcome = null;
      abortEpochAtMost(prevEpoch);

      const operation = storageChain.then(async () => {
        if (commitEpoch !== epoch) {
          throw familyError("conflict");
        }
        let currentRaw: string | null;
        try {
          currentRaw = await options.read();
        } catch {
          throw familyError("unavailable");
        }
        if (commitEpoch !== epoch) {
          throw familyError("conflict");
        }
        if (currentRaw !== null) {
          const currentLocation = parseStoredLocation(currentRaw);
          if (currentLocation !== null) {
            const publicCurrent = toPublicLocation(currentLocation);
            if (trackedLocation === undefined) {
              trackedLocation = publicCurrent;
            } else if (!sameLocation(trackedLocation, publicCurrent)) {
              throw familyError("conflict");
            }
          }
          try {
            await options.write(null);
          } catch {
            throw familyError("unavailable");
          }
        }
        trackedLocation = null;
        cachedKey = null;
        if (commitEpoch === epoch) {
          latestOutcome = { kind: "signedOut" };
        }
      });

      const trackedOperation = operation.finally(() => {
        if (forgetInFlight === trackedOperation) {
          forgetInFlight = null;
        }
      });
      forgetInFlight = trackedOperation;
      storageChain = operation.then(
        () => undefined,
        () => undefined,
      );
      return trackedOperation;
    },
  };
}
