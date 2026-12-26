import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type PavraFleetIssuePairingInput,
  type PavraFleetIssuePairingResult,
  type PavraFleetListResult,
  type PavraFleetFailure,
  pavraFleetFailure,
} from "@t3tools/contracts/pavraFleet";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import type { PavraNetwork } from "./network.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { isPavraPeerRejectedError, sendPeer } from "./peer.ts";

const MINT_CLIENT_PAIRING_ACTION = "mintClientPairing" as const;
const DESCRIBE_FLEET_MEMBER_ACTION = "describeFleetMember" as const;
const MEMBER_PAIRING_TTL = Duration.minutes(2);
const MEMBER_PAIRING_RATE_LIMIT_MAX = 10;
const MEMBER_PAIRING_RATE_LIMIT_WINDOW_MS = 60_000;
const CLIENT_LABEL_MAX_CHARS = 64;
const UNSAFE_LABEL_CHARS =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+/gu;

const MemberPeerMintRequest = Schema.Struct({
  action: Schema.Literal(MINT_CLIENT_PAIRING_ACTION),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
});

const MemberPeerDescribeRequest = Schema.Struct({
  action: Schema.Literal(DESCRIBE_FLEET_MEMBER_ACTION),
});

const MemberPeerRequest = Schema.Union([MemberPeerMintRequest, MemberPeerDescribeRequest]);

const MemberPeerPairingErrorCode = Schema.Literals(["disabled", "denied", "rate_limited"]);

const MemberPeerPairingReply = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    environmentId: EnvironmentId,
    label: Schema.String,
    token: TrimmedNonEmptyString,
    expiresAt: IsoDateTime,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: MemberPeerPairingErrorCode,
  }),
]);
type MemberPeerPairingReply = typeof MemberPeerPairingReply.Type;

const MemberPeerDescribeReply = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    environmentId: EnvironmentId,
    label: Schema.String,
    allowClientPairing: Schema.Boolean,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: MemberPeerPairingErrorCode,
  }),
]);
type MemberPeerDescribeReply = typeof MemberPeerDescribeReply.Type;

const decodeMemberPeerRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MemberPeerRequest),
  { errors: "first", onExcessProperty: "error" },
);
const encodeMemberPeerMintRequest = Schema.encodeSync(Schema.fromJsonString(MemberPeerMintRequest));
const encodeMemberPeerDescribeRequest = Schema.encodeSync(
  Schema.fromJsonString(MemberPeerDescribeRequest),
);
const decodeMemberPeerPairingReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MemberPeerPairingReply),
  { errors: "first", onExcessProperty: "error" },
);
const encodeMemberPeerPairingReply = Schema.encodeSync(
  Schema.fromJsonString(MemberPeerPairingReply),
);
const decodeMemberPeerDescribeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MemberPeerDescribeReply),
  { errors: "first", onExcessProperty: "error" },
);
const encodeMemberPeerDescribeReply = Schema.encodeSync(
  Schema.fromJsonString(MemberPeerDescribeReply),
);

function managedPolicyAllowsFleetPairing(
  managedPolicy: ManagedPolicy.ManagedPolicy["Service"],
): boolean {
  if (!ManagedLimits.allowsRemoteClients(managedPolicy)) return false;
  if (managedPolicy.document?.limits?.linkedEnvironments === false) {
    return false;
  }
  const maxRuntimeMode = managedPolicy.document?.limits?.maxRuntimeMode;
  if (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access") {
    return false;
  }
  return true;
}

export function sanitizeFleetClientLabel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNSAFE_LABEL_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  const capped = Array.from(cleaned).slice(0, CLIENT_LABEL_MAX_CHARS).join("").trim();
  return capped.length > 0 ? capped : undefined;
}

/**
 * Cheap discriminant used by the relay peer dispatcher to route fleet client-pairing
 * requests without touching ordinary PavraTaskEngine task or delivery payloads.
 */
export function isMemberPeerPairingRequest(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const action = (parsed as { readonly action?: unknown }).action;
    return action === MINT_CLIENT_PAIRING_ACTION || action === DESCRIBE_FLEET_MEMBER_ACTION;
  } catch {
    return false;
  }
}

export type PavraFleetPeerSendError =
  | { readonly _tag: "Unreachable" }
  | { readonly _tag: "Rejected" };

export type PavraFleetPeerSender = (
  peer: PavraNetwork["members"][number],
  body: string,
) => Effect.Effect<string, PavraFleetPeerSendError>;

export const PavraFleetPeerSender = Context.Reference<PavraFleetPeerSender>(
  "t3/pavra/PavraFleetPeerSender",
  {
    defaultValue: () => (peer, body) =>
      Effect.tryPromise({
        try: (signal) => sendPeer(peer, body, signal),
        catch: (cause): PavraFleetPeerSendError =>
          isPavraPeerRejectedError(cause) ? { _tag: "Rejected" } : { _tag: "Unreachable" },
      }),
  },
);

/**
 * Builds the member-side handler for coordinator-brokered client pairing requests arriving
 * over the Noise NK peer channel (where `relayHost` already authenticated `coordinatorDigest`).
 *
 * Always resolves with a structured JSON reply (even on internal defects) so wire-level
 * `{ type: "error" }` rejections from `relayHost` strictly indicate legacy members.
 */
export const makeMemberPeerPairingHandler = Effect.fn("PavraFleet.makeMemberPeerPairingHandler")(
  function* (network: PavraNetwork) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const gate = yield* Semaphore.make(1);
    let mintTimestamps: Array<number> = [];

    const replyError = (code: typeof MemberPeerPairingErrorCode.Type) =>
      encodeMemberPeerPairingReply({ ok: false, code });

    return Effect.fn("PavraFleet.handleMemberPeerPairing")(function* (body: string) {
      return yield* gate
        .withPermits(1)(
          Effect.gen(function* () {
            if (network.role !== "member" || network.coordinatorDigest === undefined) {
              return replyError("denied");
            }
            const decoded = yield* Effect.result(decodeMemberPeerRequest(body));
            if (Result.isFailure(decoded)) {
              return replyError("denied");
            }
            if (!managedPolicyAllowsFleetPairing(managedPolicy)) {
              return replyError("denied");
            }

            if (decoded.success.action === DESCRIBE_FLEET_MEMBER_ACTION) {
              const descriptor = yield* serverEnvironment.getDescriptor;
              return encodeMemberPeerDescribeReply({
                ok: true,
                environmentId: descriptor.environmentId,
                label: descriptor.label,
                allowClientPairing: network.allowClientPairing,
              });
            }

            if (!network.allowClientPairing) {
              return replyError("disabled");
            }
            const nowMs = yield* Clock.currentTimeMillis;
            mintTimestamps = mintTimestamps.filter(
              (timestamp) => nowMs - timestamp < MEMBER_PAIRING_RATE_LIMIT_WINDOW_MS,
            );
            if (mintTimestamps.length >= MEMBER_PAIRING_RATE_LIMIT_MAX) {
              return replyError("rate_limited");
            }
            const sanitizedLabel = sanitizeFleetClientLabel(decoded.success.label);
            const pairingLabel =
              sanitizedLabel !== undefined
                ? `Pavra coordinator: ${sanitizedLabel}`
                : "Pavra coordinator client";
            const issued = yield* Effect.result(
              auth.createPairingLink({
                scopes: AuthStandardClientScopes,
                subject: "one-time-token",
                label: pairingLabel,
                ttl: MEMBER_PAIRING_TTL,
              }),
            );
            if (Result.isFailure(issued)) {
              return replyError("denied");
            }
            mintTimestamps.push(nowMs);
            const descriptor = yield* serverEnvironment.getDescriptor;
            return encodeMemberPeerPairingReply({
              ok: true,
              environmentId: descriptor.environmentId,
              label: descriptor.label,
              token: issued.success.credential,
              expiresAt: DateTime.formatIso(issued.success.expiresAt),
            });
          }),
        )
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed(replyError("denied")),
          ),
        );
    });
  },
);

export class PavraFleet extends Context.Service<
  PavraFleet,
  {
    readonly list: Effect.Effect<PavraFleetListResult, PavraFleetFailure>;
    readonly issueMemberPairing: (
      input: PavraFleetIssuePairingInput,
    ) => Effect.Effect<PavraFleetIssuePairingResult, PavraFleetFailure>;
  }
>()("t3/pavra/PavraFleet") {}

interface CachedMemberMetadata {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly lastContactAt: string;
}

const make = Effect.gen(function* () {
  const { network } = yield* PavraAssistant;
  const peerSender = yield* PavraFleetPeerSender;
  // In-memory metadata cache only; one-time pairing tokens are never cached, logged, or persisted.
  const memberCache = new Map<string, CachedMemberMetadata>();

  const list: PavraFleet["Service"]["list"] = Effect.sync((): PavraFleetListResult => {
    if (!network) {
      return { role: "standalone", members: [] };
    }
    if (network.role === "member") {
      return {
        role: "member",
        selfMachineId: network.id,
        selfOrigin: network.origin,
        allowClientPairing: network.allowClientPairing,
        members: [],
      };
    }
    return {
      role: "coordinator",
      selfMachineId: network.id,
      selfOrigin: network.origin,
      members: network.members
        .filter((member) => member.id !== network.id)
        .map((member) => {
          const cached = memberCache.get(member.id);
          return {
            machineId: member.id,
            name: member.name,
            origin: member.origin,
            ...(cached !== undefined ? { environmentId: cached.environmentId } : {}),
            lastContactAt: cached?.lastContactAt ?? null,
          };
        }),
    };
  });

  const issueMemberPairing: PavraFleet["Service"]["issueMemberPairing"] = Effect.fn(
    "PavraFleet.issueMemberPairing",
  )(function* (input) {
    if (network?.role !== "coordinator") {
      return yield* pavraFleetFailure("not_coordinator");
    }
    const member = network.members.find(
      (candidate) => candidate.id === input.machineId && candidate.id !== network.id,
    );
    if (!member) {
      return yield* pavraFleetFailure("unknown_machine");
    }

    const knownSet =
      input.knownEnvironmentIds !== undefined && input.knownEnvironmentIds.length > 0
        ? new Set(input.knownEnvironmentIds)
        : null;

    // When the caller supplies already-known environment IDs (registered via LAN/loopback or
    // explicitly removed), resolve the member's environmentId without minting a token first.
    if (knownSet !== null) {
      const cached = memberCache.get(member.id);
      if (cached !== undefined && knownSet.has(cached.environmentId)) {
        return {
          machineId: member.id,
          name: member.name,
          origin: member.origin,
          environmentId: cached.environmentId,
          label: cached.label,
        };
      }
      if (cached === undefined) {
        const describeBody = encodeMemberPeerDescribeRequest({
          action: DESCRIBE_FLEET_MEMBER_ACTION,
        });
        const rawDescribe = yield* peerSender(member, describeBody).pipe(
          Effect.mapError((error) =>
            pavraFleetFailure(error._tag === "Rejected" ? "unsupported" : "unreachable"),
          ),
        );
        const decodedDescribe = yield* Effect.result(decodeMemberPeerDescribeReply(rawDescribe));
        if (Result.isFailure(decodedDescribe)) {
          return yield* pavraFleetFailure("unsupported");
        }
        const described = decodedDescribe.success;
        if (!described.ok) {
          return yield* pavraFleetFailure(described.code);
        }
        const lastContactAt = DateTime.formatIso(yield* DateTime.now);
        memberCache.set(member.id, {
          environmentId: described.environmentId,
          label: described.label,
          lastContactAt,
        });
        if (knownSet.has(described.environmentId)) {
          return {
            machineId: member.id,
            name: member.name,
            origin: member.origin,
            environmentId: described.environmentId,
            label: described.label,
          };
        }
        if (!described.allowClientPairing) {
          return yield* pavraFleetFailure("disabled");
        }
      }
    }

    const sanitizedLabel = sanitizeFleetClientLabel(input.clientLabel);
    const requestBody = encodeMemberPeerMintRequest({
      action: MINT_CLIENT_PAIRING_ACTION,
      ...(sanitizedLabel !== undefined ? { label: sanitizedLabel } : {}),
    });
    const rawReply = yield* peerSender(member, requestBody).pipe(
      Effect.mapError((error) =>
        pavraFleetFailure(error._tag === "Rejected" ? "unsupported" : "unreachable"),
      ),
    );
    const decoded = yield* Effect.result(decodeMemberPeerPairingReply(rawReply));
    if (Result.isFailure(decoded)) {
      return yield* pavraFleetFailure("unsupported");
    }
    const reply = decoded.success;
    if (!reply.ok) {
      return yield* pavraFleetFailure(reply.code);
    }
    const lastContactAt = DateTime.formatIso(yield* DateTime.now);
    memberCache.set(member.id, {
      environmentId: reply.environmentId,
      label: reply.label,
      lastContactAt,
    });
    return {
      machineId: member.id,
      name: member.name,
      origin: member.origin,
      environmentId: reply.environmentId,
      label: reply.label,
      token: reply.token,
      expiresAt: reply.expiresAt,
    };
  });

  return PavraFleet.of({ list, issueMemberPairing });
});

export const layer = Layer.effect(PavraFleet, make);
