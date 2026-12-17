import { PAVRA_FAMILY_KEY_PREFIX } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilyMember,
} from "@t3tools/contracts";

export {
  describeFamilyHostOrigin as describeFamilyOrigin,
  type FamilyHostOriginDescriptor as FamilyOriginDescription,
} from "@t3tools/client-runtime/pavra/familyHosts";

const FORBIDDEN_TEXT_CHARS_PATTERN =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;

export type FamilyTextValidationReason = "empty" | "tooLong" | "invalidChars";

export type FamilyTextValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: FamilyTextValidationReason };

function validateTrimmedFamilyText(raw: string, maxLength: number): FamilyTextValidationResult {
  if (FORBIDDEN_TEXT_CHARS_PATTERN.test(raw)) return { ok: false, reason: "invalidChars" };
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (value.length > maxLength) return { ok: false, reason: "tooLong" };
  return { ok: true, value };
}

export function validateFamilyName(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_NAME_MAX);
}

export function validateFamilyDeviceLabel(raw: string): FamilyTextValidationResult {
  return validateTrimmedFamilyText(raw, PAVRA_FAMILY_DEVICE_LABEL_MAX);
}

export function isOrdinaryPairingInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(PAVRA_FAMILY_KEY_PREFIX)) return false;
  return (
    /^(https?:\/\/|wss?:\/\/|t3:\/\/|pavra-next(?:-dev)?:\/\/)/i.test(trimmed) ||
    /[?&#]token=/i.test(trimmed)
  );
}

export function formatFamilyConfirmationCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 8) return code;
  return `${digits.slice(0, 4)} ${digits.slice(4)}`;
}

// Keep device labels generic so private OS hostnames never leave this machine.
export function defaultFamilyDeviceLabel(input: {
  readonly isElectron: boolean;
  readonly platform: string;
  readonly userAgent: string;
}): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  if (!input.isElectron) return "Web";
  const source = `${input.platform} ${input.userAgent}`.toLowerCase();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  if (source.includes("mac")) return "Mac";
  if (source.includes("win")) return "Windows";
  if (source.includes("linux")) return "Linux";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- platform device label sent to the family server
  return "Desktop";
}

export function isRevealedInvitationStillActive(
  invitation: PavraFamilyInvitation | null,
  invites: readonly PavraFamilyInviteInfo[],
): boolean {
  if (invitation === null) return false;
  return invites.some(
    (invite) => invite.kind === invitation.kind && invite.expiresAt === invitation.expiresAt,
  );
}

export function isLastMemberDevice(member: PavraFamilyMember): boolean {
  return member.devices.length <= 1;
}

export function canRevokeMemberDevice(sessionDeviceId: string, targetDeviceId: string): boolean {
  return targetDeviceId !== sessionDeviceId;
}

export function isIsoExpired(isoDate: string, nowMs: number): boolean {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) || parsed <= nowMs;
}

export function familyLocationKey(
  location: { readonly origin: string | null; readonly deviceId: string } | null,
): string | null {
  if (location === null) return null;
  return `${location.origin ?? ""}\0${location.deviceId}`;
}
