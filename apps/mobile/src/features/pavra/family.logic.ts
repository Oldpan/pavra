import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import {
  PAVRA_FAMILY_NAME_MAX,
  type EnvironmentId,
  type PavraFamilyDevice,
  type PavraFamilyErrorCode,
  type PavraFamilyMember,
  type ServerConfig,
} from "@t3tools/contracts";
import { parsePavraRelayUrl, pavraHostId } from "@t3tools/shared/pavra/relay";
import { QrCode } from "@t3tools/shared/qrCode";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const DISALLOWED_TEXT_CHARS =
  /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FamilyNameValidationReason = "empty" | "tooLong" | "invalidChars";

export type FamilyNameValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: FamilyNameValidationReason };

export function validateFamilyName(raw: string): FamilyNameValidation {
  if (DISALLOWED_TEXT_CHARS.test(raw)) {
    return { ok: false, reason: "invalidChars" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (trimmed.length > PAVRA_FAMILY_NAME_MAX) {
    return { ok: false, reason: "tooLong" };
  }
  return { ok: true, value: trimmed };
}

export function familyNameErrorMessage(
  reason: FamilyNameValidationReason,
  resolve: MessageResolver = mSource,
): string {
  switch (reason) {
    case "empty":
      return resolve(msg("Enter a nickname."));
    case "tooLong":
      return resolve(msg("Keep your nickname within 40 characters."));
    case "invalidChars":
      return resolve(msg("Remove control or formatting characters from your nickname."));
  }
}

export function parseStoredFamilyLocation(raw: string | null): PavraFamilyLocation | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).length !== 2) return null;
    const { origin, deviceId } = record;
    if (
      typeof origin !== "string" ||
      !origin.startsWith("https://") ||
      typeof deviceId !== "string" ||
      !UUID_PATTERN.test(deviceId)
    ) {
      return null;
    }
    const relay = parsePavraRelayUrl(origin);
    if (relay === null || relay.origin !== origin || relay.path !== "/") return null;
    return { origin: relay.origin, deviceId };
  } catch {
    return null;
  }
}

/** Generic platform label so private OS hostnames never leave the device. */
export function defaultMobileFamilyDeviceLabel(platform: string): string {
  if (platform === "android") return "Android";
  if (platform === "ios") return "iOS";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Platform device label stored on host, intentionally untranslated.
  return "Mobile";
}

export function formatFamilyCodeDisplay(code: string): string {
  const digits = code.replace(/\D/g, "");
  return digits.length === 8 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : code;
}

export interface FamilyTargetDescriptor {
  readonly origin: string;
  readonly relayHost: string;
  readonly hostId: string;
  readonly shortHostId: string;
}

export function describeFamilyTarget(origin: string): FamilyTargetDescriptor | null {
  try {
    const parsed = parsePavraRelayUrl(origin);
    if (parsed === null || parsed.origin !== origin || parsed.path !== "/") return null;
    const hostId = pavraHostId(parsed.publicKey);
    const relayHost = new URL(parsed.relayUrl).host;
    return {
      origin: parsed.origin,
      relayHost,
      hostId,
      shortHostId: `${hostId.slice(0, 8)}…${hostId.slice(-8)}`,
    };
  } catch {
    return null;
  }
}

export function shortIdentifier(id: string): string {
  const compact = id.replace(/-/g, "");
  return compact.length > 8 ? compact.slice(-6) : compact;
}

export function isIsoExpired(iso: string, nowMs: number): boolean {
  const parsed = Date.parse(iso);
  return !Number.isFinite(parsed) || parsed <= nowMs;
}

export function formatFamilyTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export type FamilyCoordinatorServerConfig = Pick<
  ServerConfig,
  "pavraHost" | "pavraMachine" | "pavraFamily"
>;

export interface FamilyCoordinatorCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: FamilyCoordinatorServerConfig | null;
  readonly canAdmin: boolean;
}

export interface EligibleFamilyCoordinator {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

function resolveCoordinatorLabel(config: FamilyCoordinatorServerConfig | null): string | null {
  if (!config) return null;
  if (config.pavraHost?.role === "coordinator") return config.pavraHost.name;
  if (config.pavraMachine?.role === "coordinator") return config.pavraMachine.name;
  return null;
}

export function resolveEligibleFamilyCoordinators(
  candidates: ReadonlyArray<FamilyCoordinatorCandidate>,
): ReadonlyArray<EligibleFamilyCoordinator> {
  const eligible: EligibleFamilyCoordinator[] = [];
  for (const candidate of candidates) {
    if (candidate.connection.phase !== "connected") continue;
    if (candidate.serverConfig?.pavraFamily !== true) continue;
    if (!candidate.canAdmin) continue;
    const coordinatorName = resolveCoordinatorLabel(candidate.serverConfig);
    if (coordinatorName === null) continue;
    eligible.push({
      environmentId: candidate.environmentId,
      label: coordinatorName || candidate.label,
    });
  }
  return eligible;
}

/** Never falls back to a different family when a selected host disappears or multiple hosts exist. */
export function pickSelectedFamilyCoordinator(
  eligible: ReadonlyArray<EligibleFamilyCoordinator>,
  selectedId: EnvironmentId | null,
): EligibleFamilyCoordinator | null {
  if (eligible.length === 0) return null;
  if (selectedId !== null) {
    return eligible.find((entry) => entry.environmentId === selectedId) ?? null;
  }
  return eligible.length === 1 ? (eligible[0] ?? null) : null;
}

export function isLastFamilyDevice(
  member: Pick<PavraFamilyMember, "devices">,
  deviceId: string,
): boolean {
  return member.devices.every((device) => device.id === deviceId);
}

export function otherFamilyDevices(
  member: Pick<PavraFamilyMember, "devices">,
  currentDeviceId: string,
): readonly PavraFamilyDevice[] {
  return member.devices.filter((device) => device.id !== currentDeviceId);
}

export function familyErrorMessage(
  code: PavraFamilyErrorCode,
  resolve: MessageResolver = mSource,
): string {
  switch (code) {
    case "invalid":
      return resolve(msg("The invitation or request is invalid."));
    case "expired":
      return resolve(msg("This invitation or confirmation code has expired."));
    case "revoked":
      return resolve(msg("Access was revoked. Ask the host for a new invitation."));
    case "used":
      return resolve(msg("This invitation has already been used."));
    case "conflict":
      return resolve(msg("This device or invitation conflicts with an existing family session."));
    case "denied":
      return resolve(msg("This device does not have permission for that family action."));
    case "limit":
      return resolve(msg("The limit for invitations, devices, or attempts was reached."));
    case "invalidCode":
      return resolve(
        msg("That 8-digit confirmation code did not match. Check the code and try again."),
      );
    case "unavailable":
      return resolve(msg("Could not reach the family host. Check your connection and try again."));
  }
}

export interface FamilyQrSvgModel {
  readonly viewBoxSize: number;
  readonly pathData: string;
}

export function buildFamilyQrSvgModel(value: string, marginSize = 4): FamilyQrSvgModel | null {
  if (!value) return null;
  try {
    const qrCode = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
    const commands: string[] = [];
    for (let y = 0; y < qrCode.size; y += 1) {
      let runStart = -1;
      for (let x = 0; x <= qrCode.size; x += 1) {
        const isDark = x < qrCode.size && qrCode.getModule(x, y);
        if (isDark) {
          if (runStart === -1) runStart = x;
          continue;
        }
        if (runStart === -1) continue;
        commands.push(
          `M${runStart + marginSize} ${y + marginSize}h${x - runStart}v1H${runStart + marginSize}z`,
        );
        runStart = -1;
      }
    }
    return {
      viewBoxSize: qrCode.size + marginSize * 2,
      pathData: commands.join(""),
    };
  } catch {
    return null;
  }
}

export type FamilyViewMode = "owner" | "member";

export function resolveFamilyViewMode(input: {
  readonly hasEligibleCoordinator: boolean;
  readonly chosenMode: FamilyViewMode | null;
}): FamilyViewMode {
  if (!input.hasEligibleCoordinator) return "member";
  return input.chosenMode ?? "owner";
}

export interface FamilyAsyncGuard {
  readonly current: () => number;
  readonly begin: () => number;
  readonly invalidate: () => number;
  readonly isCurrent: (token: number) => boolean;
}

/** Monotonic generation guard so late polls/rechecks cannot overwrite logout, revocation, or target switches. */
export function createFamilyAsyncGuard(): FamilyAsyncGuard {
  let epoch = 0;
  return {
    current: () => epoch,
    begin: () => ++epoch,
    invalidate: () => ++epoch,
    isCurrent: (token) => token === epoch,
  };
}
