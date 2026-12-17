import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PAVRA_FAMILY_DEVICE_PATH = "/api/pavra/family/device";
export const PAVRA_FAMILY_MAX_BODY_BYTES = 8 * 1024;
const PAVRA_FAMILY_PROOF_PREFIX = "pavra-family-v1:";

export const PAVRA_FAMILY_NAME_MAX = 40;
export const PAVRA_FAMILY_DEVICE_LABEL_MAX = 64;
export const PAVRA_FAMILY_AVATARS = ["🐱", "🐶", "🐼", "🐻", "🦊", "🐰", "🐧", "🌻"] as const;

export function pavraFamilyProofInput(body: string): string {
  return `${PAVRA_FAMILY_PROOF_PREFIX}${body}`;
}

const SAFE_RAW_TEXT = /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]*$/u;
const SAFE_TEXT = /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+$/u;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const CODE_PATTERN = /^[0-9]{8}$/;
// Pinned virtual relay origin: https://<key32>.<key32>.<hex-endpoint-labels>.pavra.invalid (max 253-char host).
const FAMILY_ORIGIN_PATTERN =
  /^https:\/\/[a-f0-9]{32}\.[a-f0-9]{32}(?:\.(?:[a-f0-9]{2}){1,30})+\.pavra\.invalid$/;

const isIsoUtcDateTime = Schema.makeFilter(
  (value: string) => {
    if (!ISO_UTC_PATTERN.test(value)) return false;
    const parsed = DateTime.make(value);
    return (
      Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 19) === value.slice(0, 19)
    );
  },
  { expected: "an ISO UTC date-time string" },
);

const familyUtcTime = Schema.String.check(isIsoUtcDateTime);
const familyUuid = Schema.String.check(Schema.isUUID());
const familyHex64 = Schema.String.check(Schema.isPattern(HEX64_PATTERN));
const familyCode = Schema.String.check(Schema.isPattern(CODE_PATTERN));
const familyOrigin = Schema.String.check(
  Schema.isMaxLength(261),
  Schema.isPattern(FAMILY_ORIGIN_PATTERN),
);

const boundedSafeText = (maxLength: number) =>
  Schema.String.check(Schema.isPattern(SAFE_RAW_TEXT)).pipe(
    Schema.decodeTo(
      TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength), Schema.isPattern(SAFE_TEXT)),
    ),
  );

const familyName = boundedSafeText(PAVRA_FAMILY_NAME_MAX);
const familyDeviceLabel = boundedSafeText(PAVRA_FAMILY_DEVICE_LABEL_MAX);

export const PavraFamilyAvatar = Schema.NullOr(Schema.Literals(PAVRA_FAMILY_AVATARS));
export type PavraFamilyAvatar = typeof PavraFamilyAvatar.Type;

export const PavraFamilyInviteKind = Schema.Literals(["join", "device"]);
export type PavraFamilyInviteKind = typeof PavraFamilyInviteKind.Type;

export const PavraFamilyDevice = Schema.Struct({
  id: familyUuid,
  label: familyDeviceLabel,
  addedAt: familyUtcTime,
});
export type PavraFamilyDevice = typeof PavraFamilyDevice.Type;

export const PavraFamilyMember = Schema.Struct({
  id: familyUuid,
  name: familyName,
  avatar: PavraFamilyAvatar,
  joinedAt: familyUtcTime,
  devices: Schema.Array(PavraFamilyDevice),
});
export type PavraFamilyMember = typeof PavraFamilyMember.Type;

export const PavraFamilyInviteInfo = Schema.Struct({
  id: familyUuid,
  kind: PavraFamilyInviteKind,
  memberId: Schema.NullOr(familyUuid),
  expiresAt: familyUtcTime,
});
export type PavraFamilyInviteInfo = typeof PavraFamilyInviteInfo.Type;

export const PavraFamilyInvitation = Schema.Struct({
  origin: familyOrigin,
  key: familyHex64,
  kind: PavraFamilyInviteKind,
  expiresAt: familyUtcTime,
});
export type PavraFamilyInvitation = typeof PavraFamilyInvitation.Type;

export const PavraFamilyAdminInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("invite") }),
  Schema.Struct({ action: Schema.Literal("revokeInvite"), inviteId: familyUuid }),
  Schema.Struct({ action: Schema.Literal("revokeMember"), memberId: familyUuid }),
  Schema.Struct({
    action: Schema.Literal("revokeDevice"),
    memberId: familyUuid,
    deviceId: familyUuid,
  }),
]);
export type PavraFamilyAdminInput = typeof PavraFamilyAdminInput.Type;

export const PavraFamilyAdminResult = Schema.Struct({
  members: Schema.Array(PavraFamilyMember),
  invites: Schema.Array(PavraFamilyInviteInfo),
  invitation: Schema.optionalKey(PavraFamilyInvitation),
});
export type PavraFamilyAdminResult = typeof PavraFamilyAdminResult.Type;

export const PavraFamilyAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("join"),
    key: familyHex64,
    name: familyName,
    avatar: PavraFamilyAvatar,
    label: familyDeviceLabel,
  }),
  Schema.Struct({
    action: Schema.Literal("claim"),
    key: familyHex64,
    label: familyDeviceLabel,
  }),
  Schema.Struct({
    action: Schema.Literal("status"),
    deviceId: familyUuid,
  }),
  Schema.Struct({
    action: Schema.Literal("profile"),
    deviceId: familyUuid,
    name: familyName,
    avatar: PavraFamilyAvatar,
  }),
  Schema.Struct({
    action: Schema.Literal("inviteDevice"),
    deviceId: familyUuid,
  }),
  Schema.Struct({
    action: Schema.Literal("confirm"),
    deviceId: familyUuid,
    code: familyCode,
  }),
  Schema.Struct({
    action: Schema.Literal("revokeInvite"),
    deviceId: familyUuid,
    inviteId: familyUuid,
  }),
  Schema.Struct({
    action: Schema.Literal("revokeDevice"),
    deviceId: familyUuid,
    targetId: familyUuid,
  }),
  Schema.Struct({
    action: Schema.Literal("logout"),
    deviceId: familyUuid,
  }),
]);
export type PavraFamilyAction = typeof PavraFamilyAction.Type;

export const PavraFamilyRequest = Schema.Struct({
  hostId: familyHex64,
  command: PavraFamilyAction,
});
export type PavraFamilyRequest = typeof PavraFamilyRequest.Type;

export const PavraFamilySession = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("active"),
    deviceId: familyUuid,
    member: PavraFamilyMember,
    invites: Schema.Array(PavraFamilyInviteInfo),
    invitation: Schema.optionalKey(PavraFamilyInvitation),
  }),
  Schema.Struct({
    state: Schema.Literal("pending"),
    deviceId: familyUuid,
    code: familyCode,
    expiresAt: familyUtcTime,
  }),
  Schema.Struct({
    state: Schema.Literal("signedOut"),
  }),
]);
export type PavraFamilySession = typeof PavraFamilySession.Type;

export const PavraFamilyErrorCode = Schema.Literals([
  "invalid",
  "expired",
  "revoked",
  "used",
  "conflict",
  "denied",
  "limit",
  "invalidCode",
  "unavailable",
]);
export type PavraFamilyErrorCode = typeof PavraFamilyErrorCode.Type;

export const PavraFamilyErrorResponse = Schema.Struct({
  error: PavraFamilyErrorCode,
});
export type PavraFamilyErrorResponse = typeof PavraFamilyErrorResponse.Type;

/** Family administration failures retain the reason for localized clients. */
export class PavraFamilyFailure extends Schema.TaggedError<PavraFamilyFailure>()(
  "PavraFamilyFailure",
  { code: PavraFamilyErrorCode },
) {
  override get message(): string {
    switch (this.code) {
      case "denied":
        return "Family management is only available on the coordinator.";
      case "limit":
        return "Family invite or member limit reached.";
      case "conflict":
        return "Family state conflict.";
      case "expired":
        return "Family invitation has expired.";
      case "revoked":
        return "Family access has been revoked.";
      case "used":
        return "Family invitation was already used.";
      case "invalid":
      case "invalidCode":
        return "Invalid family management request.";
      case "unavailable":
        return "Family service is currently unavailable.";
    }
  }
}
