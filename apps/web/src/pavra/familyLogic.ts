import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { PAVRA_FAMILY_KEY_PREFIX } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_DEVICE_LABEL_MAX,
  PAVRA_FAMILY_NAME_MAX,
  type EnvironmentId,
  type PavraFamilyInvitation,
  type PavraFamilyInviteInfo,
  type PavraFamilyMember,
  type ServerConfig,
} from "@t3tools/contracts";
import { parsePavraRelayUrl, pavraHostId } from "@t3tools/shared/pavra/relay";

const FORBIDDEN_TEXT_CHARS_PATTERN =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;

export type FamilyTextValidationReason = "empty" | "tooLong" | "invalidChars";

export type FamilyTextValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: FamilyTextValidationReason };

function validateTrimmedFamilyText(raw: string, maxLength: number): FamilyTextValidationResult {
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (value.length > maxLength) return { ok: false, reason: "tooLong" };
  if (FORBIDDEN_TEXT_CHARS_PATTERN.test(value)) return { ok: false, reason: "invalidChars" };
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

export interface FamilyOriginDescription {
  readonly origin: string;
  readonly relayHost: string;
  readonly hostId: string;
  readonly hostFingerprint: string;
}

export function formatHostFingerprint(hostId: string): string {
  const short = hostId.slice(0, 16).toUpperCase();
  return short.match(/.{1,4}/g)?.join(" ") ?? short;
}

export function describeFamilyOrigin(origin: string): FamilyOriginDescription | null {
  try {
    const parsed = parsePavraRelayUrl(origin);
    if (parsed === null || parsed.origin !== origin || parsed.path !== "/") return null;
    const hostId = pavraHostId(parsed.publicKey);
    const relayHost = new URL(parsed.relayUrl).host;
    return {
      origin: parsed.origin,
      relayHost,
      hostId,
      hostFingerprint: formatHostFingerprint(hostId),
    };
  } catch {
    return null;
  }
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

export type FamilyCapableServerConfig = Pick<
  ServerConfig,
  "pavraHost" | "pavraMachine" | "pavraFamily"
>;

export interface FamilyCoordinatorCandidateInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: FamilyCapableServerConfig | null;
}

export interface FamilyCoordinatorTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostName: string;
}

export interface ResolvedFamilyCoordinators {
  readonly eligible: readonly FamilyCoordinatorTarget[];
  readonly offline: readonly FamilyCoordinatorTarget[];
  readonly unsupported: readonly FamilyCoordinatorTarget[];
  readonly denied: readonly FamilyCoordinatorTarget[];
  readonly hasAnyCoordinator: boolean;
}

function readCoordinatorHostName(config: FamilyCapableServerConfig | null): string | null {
  if (!config) return null;
  if (config.pavraHost?.role === "coordinator") return config.pavraHost.name;
  if (config.pavraMachine?.role === "coordinator") return config.pavraMachine.name;
  return null;
}

export function resolveFamilyCoordinators(
  environments: readonly FamilyCoordinatorCandidateInput[],
  authorizedEnvironmentIds: ReadonlySet<EnvironmentId>,
): ResolvedFamilyCoordinators {
  const eligible: Array<FamilyCoordinatorTarget> = [];
  const offline: Array<FamilyCoordinatorTarget> = [];
  const unsupported: Array<FamilyCoordinatorTarget> = [];
  const denied: Array<FamilyCoordinatorTarget> = [];

  for (const environment of environments) {
    const hostName = readCoordinatorHostName(environment.serverConfig);
    if (hostName === null) continue;
    const target: FamilyCoordinatorTarget = {
      environmentId: environment.environmentId,
      label: environment.label,
      hostName,
    };
    if (environment.connection.phase !== "connected") {
      offline.push(target);
      continue;
    }
    // Check permission before config.pavraFamily because the server omits pavraFamily for unauthorized sessions.
    if (!authorizedEnvironmentIds.has(environment.environmentId)) {
      denied.push(target);
      continue;
    }
    if (environment.serverConfig?.pavraFamily !== true) {
      unsupported.push(target);
      continue;
    }
    eligible.push(target);
  }

  return {
    eligible,
    offline,
    unsupported,
    denied,
    hasAnyCoordinator:
      eligible.length > 0 || offline.length > 0 || unsupported.length > 0 || denied.length > 0,
  };
}

export function selectFamilyCoordinatorId(
  eligible: readonly FamilyCoordinatorTarget[],
  preferredEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  if (eligible.length === 0) return null;
  if (
    preferredEnvironmentId !== null &&
    eligible.some((target) => target.environmentId === preferredEnvironmentId)
  ) {
    return preferredEnvironmentId;
  }
  return eligible[0]?.environmentId ?? null;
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
