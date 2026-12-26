import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PavraFamilyAdminResult,
  PavraFamilyErrorCode,
  type PavraFamilyInviteInfo,
  type PavraFamilyMember,
} from "@t3tools/contracts/pavraFamily";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { parsePavraRelayUrl, pavraHostId } from "@t3tools/shared/pavra/relay";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isFamilyCode = Schema.is(PavraFamilyErrorCode);

/** Scope denials can arrive before the command reaches the family service. */
export function familyAdminErrorCode(error: unknown): PavraFamilyErrorCode | null {
  if (isAuthorizationError(error)) return "denied";
  return typeof error === "object" && error !== null && "code" in error && isFamilyCode(error.code)
    ? error.code
    : null;
}

const HEX64_PATTERN = /^[a-f0-9]{64}$/;

export interface FamilyHostOriginDescriptor {
  readonly origin: string;
  readonly relayHost: string;
  readonly hostId: string;
  readonly hostFingerprint: string;
}

function formatFamilyHostFingerprint(hostId: string): string {
  const normalized = hostId.trim().toLowerCase();
  if (normalized.length <= 16) return normalized;
  return `${normalized.slice(0, 8)}…${normalized.slice(-8)}`;
}

function normalizeHex64(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return HEX64_PATTERN.test(normalized) ? normalized : null;
}

export function describeFamilyHostOrigin(origin: string): FamilyHostOriginDescriptor | null {
  try {
    const parsed = parsePavraRelayUrl(origin);
    if (parsed === null || parsed.origin !== origin || parsed.path !== "/") return null;
    const hostId = pavraHostId(parsed.publicKey);
    const relayHost = new URL(parsed.relayUrl).host;
    return {
      origin: parsed.origin,
      relayHost,
      hostId,
      hostFingerprint: formatFamilyHostFingerprint(hostId),
    };
  } catch {
    return null;
  }
}

export type FamilyCoordinatorServerConfig = Pick<
  ServerConfig,
  | "pavraHost"
  | "pavraMachine"
  | "pavraFamily"
  | "pavraFamilyChat"
  | "pavraFamilyWorkers"
  | "pavraFamilyGateway"
>;

export interface FamilyCoordinatorCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: {
    readonly phase: EnvironmentConnectionPhase;
    readonly awaitingApproval?: true | undefined;
  };
  readonly serverConfig: FamilyCoordinatorServerConfig | null;
  readonly canAdmin: boolean;
  readonly enabled?: boolean | undefined;
  readonly unsupportedReason?: string | undefined;
}

export type FamilyCoordinatorStatus = "eligible" | "offline" | "denied" | "unsupported";

export interface FamilyCoordinatorHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostName: string;
  readonly displayName: string;
  readonly hostId: string | null;
  readonly hostFingerprint: string | null;
  readonly relayHost: string | null;
  readonly status: FamilyCoordinatorStatus;
  readonly legacy: boolean;
  readonly chatSupported: boolean;
  readonly workersSupported: boolean;
  readonly gatewaySupported: boolean;
}

interface CandidateEnvironmentState {
  readonly connected: boolean;
  readonly hasServerConfig: boolean;
  readonly unsupported: boolean;
}

export interface ResolvedFamilyCoordinators {
  readonly all: readonly FamilyCoordinatorHost[];
  readonly eligible: readonly FamilyCoordinatorHost[];
  readonly chatEligible: readonly FamilyCoordinatorHost[];
  readonly offline: readonly FamilyCoordinatorHost[];
  readonly unsupported: readonly FamilyCoordinatorHost[];
  readonly denied: readonly FamilyCoordinatorHost[];
  readonly hasAnyCoordinator: boolean;
  readonly hasAnyChatCoordinator: boolean;
  readonly environmentStates: ReadonlyMap<EnvironmentId, CandidateEnvironmentState>;
}

type RawCoordinatorEntry = Omit<FamilyCoordinatorHost, "displayName">;

function readCoordinatorDescriptor(config: FamilyCoordinatorServerConfig | null) {
  const host = config?.pavraHost ?? config?.pavraMachine;
  if (host?.role !== "coordinator") return null;
  const legacy = config?.pavraHost === undefined;
  const relay = host.relayOrigin ? describeFamilyHostOrigin(host.relayOrigin) : null;
  const hostId = normalizeHex64(host.id);
  const consistent =
    hostId !== null &&
    !config?.pavraMachine &&
    (host.relayOrigin === undefined || relay?.hostId === hostId);
  return {
    name: host.name,
    hostId: hostId ?? relay?.hostId ?? null,
    legacy,
    consistent,
    relayHost: consistent ? (relay?.relayHost ?? null) : null,
  };
}

function normalizeHostNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function shortEnvironmentQualifier(environmentId: EnvironmentId): string {
  const trimmed = environmentId.trim();
  return trimmed.length <= 16 ? trimmed : `${trimmed.slice(0, 6)}…${trimmed.slice(-6)}`;
}

function assignCoordinatorDisplayNames(
  entries: readonly RawCoordinatorEntry[],
): readonly FamilyCoordinatorHost[] {
  const countsByName = new Map<string, number>();
  for (const entry of entries) {
    const key = normalizeHostNameKey(entry.hostName);
    countsByName.set(key, (countsByName.get(key) ?? 0) + 1);
  }

  const baseQualifiers = entries.map((entry) => {
    const key = normalizeHostNameKey(entry.hostName);
    if ((countsByName.get(key) ?? 0) <= 1) return null;
    if (entry.hostFingerprint !== null) return entry.hostFingerprint;
    if (entry.label.length > 0 && normalizeHostNameKey(entry.label) !== key) return entry.label;
    return shortEnvironmentQualifier(entry.environmentId);
  });

  const countsByNameAndQualifier = new Map<string, number>();
  entries.forEach((entry, index) => {
    const qualifier = baseQualifiers[index];
    if (qualifier === undefined || qualifier === null) return;
    const composite = `${normalizeHostNameKey(entry.hostName)}\0${qualifier.toLowerCase()}`;
    countsByNameAndQualifier.set(composite, (countsByNameAndQualifier.get(composite) ?? 0) + 1);
  });

  return entries.map((entry, index) => {
    const baseQualifier = baseQualifiers[index];
    if (baseQualifier === undefined || baseQualifier === null) {
      return { ...entry, displayName: entry.hostName };
    }
    const nameKey = normalizeHostNameKey(entry.hostName);
    const composite = `${nameKey}\0${baseQualifier.toLowerCase()}`;
    if ((countsByNameAndQualifier.get(composite) ?? 0) <= 1) {
      return { ...entry, displayName: `${entry.hostName} (${baseQualifier})` };
    }
    const extra =
      entry.label.length > 0 &&
      normalizeHostNameKey(entry.label) !== nameKey &&
      entry.label.toLowerCase() !== baseQualifier.toLowerCase()
        ? entry.label
        : shortEnvironmentQualifier(entry.environmentId);
    const qualifier =
      extra.toLowerCase() === baseQualifier.toLowerCase()
        ? `${baseQualifier} · ${entry.environmentId}`
        : `${baseQualifier} · ${extra}`;
    return { ...entry, displayName: `${entry.hostName} (${qualifier})` };
  });
}

export function resolveFamilyCoordinators(
  candidates: ReadonlyArray<FamilyCoordinatorCandidate>,
): ResolvedFamilyCoordinators {
  const rawEntries: Array<RawCoordinatorEntry> = [];
  const environmentStates = new Map<EnvironmentId, CandidateEnvironmentState>();

  for (const candidate of candidates) {
    const unsupportedEnvironment =
      candidate.connection.phase === "unsupported" || candidate.unsupportedReason !== undefined;
    const connected =
      candidate.enabled !== false &&
      !unsupportedEnvironment &&
      candidate.connection.phase === "connected" &&
      candidate.connection.awaitingApproval !== true;

    environmentStates.set(candidate.environmentId, {
      connected,
      hasServerConfig: candidate.serverConfig !== null,
      unsupported: unsupportedEnvironment,
    });

    const coordinator = readCoordinatorDescriptor(candidate.serverConfig);
    if (coordinator === null) continue;

    const label = candidate.label.trim();
    const hostName = coordinator.name.trim() || label || candidate.environmentId;
    const hostFingerprint =
      coordinator.hostId !== null ? formatFamilyHostFingerprint(coordinator.hostId) : null;

    let status: FamilyCoordinatorStatus;
    if (unsupportedEnvironment) {
      status = "unsupported";
    } else if (!connected) {
      status = "offline";
    } else if (!candidate.canAdmin) {
      // Check permission before config.pavraFamily because the server omits pavraFamily for unauthorized sessions.
      status = "denied";
    } else if (!coordinator.consistent || candidate.serverConfig?.pavraFamily !== true) {
      status = "unsupported";
    } else {
      status = "eligible";
    }

    const chatSupported =
      !unsupportedEnvironment &&
      candidate.canAdmin &&
      coordinator.consistent &&
      candidate.serverConfig?.pavraFamily === true &&
      candidate.serverConfig?.pavraFamilyChat === true;

    const workersSupported = chatSupported && candidate.serverConfig?.pavraFamilyWorkers === true;

    const gatewaySupported =
      !unsupportedEnvironment &&
      candidate.canAdmin &&
      coordinator.consistent &&
      candidate.serverConfig?.pavraFamily === true &&
      candidate.serverConfig?.pavraFamilyGateway === true;

    rawEntries.push({
      environmentId: candidate.environmentId,
      label: label || hostName,
      hostName,
      hostId: coordinator.hostId,
      hostFingerprint,
      relayHost: coordinator.relayHost,
      status,
      legacy: coordinator.legacy,
      chatSupported,
      workersSupported,
      gatewaySupported,
    });
  }

  const all = assignCoordinatorDisplayNames(rawEntries);
  const eligible = all.filter((host) => host.status === "eligible");
  const chatEligible = eligible.filter((host) => host.chatSupported);
  return {
    all,
    eligible,
    chatEligible,
    offline: all.filter((host) => host.status === "offline"),
    unsupported: all.filter((host) => host.status === "unsupported"),
    denied: all.filter((host) => host.status === "denied"),
    hasAnyCoordinator: all.length > 0,
    hasAnyChatCoordinator: all.some((host) => host.chatSupported),
    environmentStates,
  };
}

export interface FamilyCoordinatorSelectionSnapshot {
  readonly hostId: string | null;
  readonly environmentId: EnvironmentId;
  readonly hostName: string;
  readonly displayName: string;
  readonly hostFingerprint: string | null;
}

export interface FamilyCoordinatorSelectionState {
  readonly selected: FamilyCoordinatorSelectionSnapshot | null;
  readonly initialized: boolean;
}

export const INITIAL_FAMILY_COORDINATOR_SELECTION: FamilyCoordinatorSelectionState = {
  selected: null,
  initialized: false,
};

function toSelectionSnapshot(host: FamilyCoordinatorHost): FamilyCoordinatorSelectionSnapshot {
  return {
    environmentId: host.environmentId,
    hostId: host.hostId,
    hostName: host.hostName,
    displayName: host.displayName,
    hostFingerprint: host.hostFingerprint,
  };
}

function sameSelectionSnapshot(
  left: FamilyCoordinatorSelectionSnapshot,
  right: FamilyCoordinatorSelectionSnapshot,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.hostId === right.hostId &&
    left.hostName === right.hostName &&
    left.displayName === right.displayName &&
    left.hostFingerprint === right.hostFingerprint
  );
}

/**
 * Pins a lone initial eligible coordinator and preserves any previously selected coordinator
 * across disconnects, revocations, or downgrades so the UI never silently switches to another host.
 */
export function reconcileFamilyCoordinatorSelection(
  state: FamilyCoordinatorSelectionState,
  resolved: ResolvedFamilyCoordinators,
): FamilyCoordinatorSelectionState {
  if (state.selected !== null) {
    const live =
      resolved.all.find((host) => host.environmentId === state.selected?.environmentId) ?? null;
    // A re-paired environment can retain its T3 id while the coordinator key changes.
    if (live !== null && live.hostId === state.selected.hostId) {
      const nextSnapshot = toSelectionSnapshot(live);
      if (state.initialized && sameSelectionSnapshot(state.selected, nextSnapshot)) {
        return state;
      }
      return { selected: nextSnapshot, initialized: true };
    }
    if (
      !resolved.hasAnyCoordinator &&
      !resolved.environmentStates.has(state.selected.environmentId)
    ) {
      return INITIAL_FAMILY_COORDINATOR_SELECTION;
    }
    return state.initialized ? state : { selected: state.selected, initialized: true };
  }

  if (state.initialized) {
    return state;
  }

  if (resolved.eligible.length === 1) {
    const only = resolved.eligible[0]!;
    return { selected: toSelectionSnapshot(only), initialized: true };
  }

  if (resolved.eligible.length > 1) {
    return { selected: null, initialized: true };
  }

  return state;
}

export function selectFamilyCoordinator(
  resolved: ResolvedFamilyCoordinators,
  environmentId: EnvironmentId,
): FamilyCoordinatorSelectionState {
  const target = resolved.all.find((host) => host.environmentId === environmentId) ?? null;
  if (target === null) {
    return { selected: null, initialized: true };
  }
  return {
    selected: toSelectionSnapshot(target),
    initialized: true,
  };
}

export type FamilyCoordinatorUnavailableReason = "offline" | "denied" | "unsupported" | "removed";

export type FamilyCoordinatorSelectionView =
  | {
      readonly kind: "active";
      readonly coordinator: FamilyCoordinatorHost;
      readonly eligible: readonly FamilyCoordinatorHost[];
      readonly chatSupported: boolean;
    }
  | {
      readonly kind: "choose";
      readonly eligible: readonly FamilyCoordinatorHost[];
    }
  | {
      readonly kind: "unavailable";
      readonly reason: FamilyCoordinatorUnavailableReason;
      readonly selected: FamilyCoordinatorSelectionSnapshot;
      readonly alternatives: readonly FamilyCoordinatorHost[];
    }
  | {
      readonly kind: "none-eligible";
      readonly coordinators: ResolvedFamilyCoordinators;
    };

export function resolveFamilyCoordinatorSelection(
  state: FamilyCoordinatorSelectionState,
  resolved: ResolvedFamilyCoordinators,
): FamilyCoordinatorSelectionView {
  const reconciled = reconcileFamilyCoordinatorSelection(state, resolved);
  if (reconciled.selected !== null) {
    const selectedId = reconciled.selected.environmentId;
    const live = resolved.all.find((host) => host.environmentId === selectedId) ?? null;
    if (live !== null && live.hostId === reconciled.selected.hostId) {
      if (live.status === "eligible") {
        return {
          kind: "active",
          coordinator: live,
          eligible: resolved.eligible,
          chatSupported: live.chatSupported,
        };
      }
      return {
        kind: "unavailable",
        reason: live.status,
        selected: toSelectionSnapshot(live),
        alternatives: resolved.eligible,
      };
    }

    const envState = resolved.environmentStates.get(selectedId);
    const reason: FamilyCoordinatorUnavailableReason =
      envState === undefined || live !== null
        ? "removed"
        : envState.unsupported
          ? "unsupported"
          : !envState.connected || !envState.hasServerConfig
            ? "offline"
            : "unsupported";
    const selectedNameKey = normalizeHostNameKey(reconciled.selected.hostName);
    const previous = reconciled.selected;
    const sameName = resolved.eligible.some(
      (host) => normalizeHostNameKey(host.hostName) === selectedNameKey,
    );
    const selected =
      sameName && previous.hostFingerprint && previous.displayName === previous.hostName
        ? { ...previous, displayName: `${previous.hostName} (${previous.hostFingerprint})` }
        : previous;
    const alternatives = resolved.eligible.map((host) =>
      normalizeHostNameKey(host.hostName) === selectedNameKey &&
      host.displayName === host.hostName &&
      host.hostFingerprint !== null
        ? { ...host, displayName: `${host.hostName} (${host.hostFingerprint})` }
        : host,
    );
    return {
      kind: "unavailable",
      reason,
      selected,
      alternatives,
    };
  }

  if (resolved.eligible.length > 0) {
    return {
      kind: "choose",
      eligible: resolved.eligible,
    };
  }

  return {
    kind: "none-eligible",
    coordinators: resolved,
  };
}

export interface FamilyOwnerRosterState {
  readonly members: readonly PavraFamilyMember[];
  readonly invites: readonly PavraFamilyInviteInfo[];
}

/** Keeps only roster metadata so one-time invitation secrets never linger in roster state after dismissal. */
export function extractFamilyOwnerRoster(result: PavraFamilyAdminResult): FamilyOwnerRosterState {
  return {
    members: result.members,
    invites: result.invites,
  };
}
