import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { familyErrorCode, type PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import {
  fetchPavraFamilyGatewayCatalog,
  isPavraFamilyGatewayUnsupportedError,
} from "@t3tools/client-runtime/pavra/familyGateway";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PavraFamilyErrorCode } from "@t3tools/contracts/pavraFamily";
import type { PavraFamilyGatewayLocalResult } from "@t3tools/contracts/pavraFamilyGateway";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext, useEffect, useSyncExternalStore } from "react";

import { layer as dpopLayer, loadOrCreateProofKey } from "../cloud/dpop";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { runPavraFamilyGatewayLocal } from "./familyClient";
import { readStoredFamilyLocation, subscribeFamilyLocationStore } from "./familyStorage";

const REFRESH_LEAD_MS = 3 * 60 * 1_000;
const MIN_REFRESH_DELAY_MS = 30 * 1_000;
const FOCUS_COOLDOWN_MS = 15 * 1_000;
const UNSUPPORTED_RETRY_COOLDOWN_MS = 15 * 60 * 1_000;
const STATUS_POLL_INTERVAL_MS = 8 * 1_000;
export const FAMILY_GATEWAY_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 5 * 60_000] as const;

export interface FamilyGatewaySyncSnapshot {
  readonly syncing: boolean;
  readonly status: PavraFamilyGatewayLocalResult | null;
  readonly errorCode: PavraFamilyErrorCode | null;
  readonly unsupported: boolean;
  readonly hasFamilyLocation: boolean;
  readonly localEnvironmentId: EnvironmentId | null;
}

const INITIAL_SNAPSHOT: FamilyGatewaySyncSnapshot = {
  syncing: false,
  status: null,
  errorCode: null,
  unsupported: false,
  hasFamilyLocation: false,
  localEnvironmentId: null,
};

let currentSnapshot: FamilyGatewaySyncSnapshot = INITIAL_SNAPSHOT;
const snapshotListeners = new Set<() => void>();

let activeRegistry: AtomRegistry.AtomRegistry | null = null;
let activeEnvironmentId: EnvironmentId | null = null;
let syncInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let statusPollTimer: ReturnType<typeof setInterval> | null = null;
let statusPollInFlight = false;
let syncGeneration = 0;
let lastSuccessAtMs = 0;
let autoSyncSuspendedForLocationKey: string | null = null;
let unsupportedForLocationKey: string | null = null;
let unsupportedCheckedAtMs = 0;
let consecutiveTransientFailures = 0;
let hasActiveLocalSync = false;
let lastObservedResyncNonce = 0;
let bootStatusCheckedEnvironmentId: EnvironmentId | null = null;

function emitSnapshot(next: FamilyGatewaySyncSnapshot): void {
  currentSnapshot = next;
  for (const listener of snapshotListeners) listener();
}

function patchSnapshot(partial: Partial<FamilyGatewaySyncSnapshot>): void {
  emitSnapshot({ ...currentSnapshot, ...partial });
}

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function clearStatusPollTimer(): void {
  if (statusPollTimer !== null) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
}

function locationKey(location: PavraFamilyLocation | null): string | null {
  return location === null ? null : `${location.origin}\0${location.deviceId}`;
}

export function nextFamilyGatewayRetryDelayMs(failureCount: number): number {
  if (failureCount <= 0) return FAMILY_GATEWAY_RETRY_BACKOFF_MS[0];
  const index = Math.min(failureCount - 1, FAMILY_GATEWAY_RETRY_BACKOFF_MS.length - 1);
  return FAMILY_GATEWAY_RETRY_BACKOFF_MS[index]!;
}

export interface LocalGatewayEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly entry: Pick<EnvironmentPresentation["entry"], "target">;
  readonly connection: Pick<EnvironmentPresentation["connection"], "phase" | "awaitingApproval">;
  readonly relayManaged: boolean;
}

export function isLocalLoopbackGatewayEnvironment(
  environment: Pick<LocalGatewayEnvironmentCandidate, "entry" | "connection" | "relayManaged">,
): boolean {
  if (
    environment.connection.phase !== "connected" ||
    environment.connection.awaitingApproval === true ||
    environment.relayManaged
  ) {
    return false;
  }
  const { target } = environment.entry;
  if (isDesktopLocalConnectionTarget(target)) {
    return true;
  }
  if (target._tag === "PrimaryConnectionTarget") {
    try {
      return isLocalLoopbackHost(new URL(target.httpBaseUrl).hostname);
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveLocalGatewayEnvironmentId(
  environments: ReadonlyArray<LocalGatewayEnvironmentCandidate>,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  const primaryCandidate =
    primaryEnvironmentId !== null
      ? environments.find(
          (environment) =>
            environment.environmentId === primaryEnvironmentId &&
            isLocalLoopbackGatewayEnvironment(environment),
        )
      : undefined;
  if (primaryCandidate !== undefined) {
    return primaryCandidate.environmentId;
  }
  const localCandidate = environments.find((environment) =>
    isLocalLoopbackGatewayEnvironment(environment),
  );
  return localCandidate?.environmentId ?? null;
}

function scheduleNextRefresh(expiresAtIso: string, generation: number): void {
  clearRefreshTimer();
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) return;
  const delayMs = Math.max(MIN_REFRESH_DELAY_MS, expiresMs - Date.now() - REFRESH_LEAD_MS);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (generation !== syncGeneration) return;
    void runFamilyGatewaySync({ manual: false, bypassCooldown: true });
  }, delayMs);
}

function scheduleTransientRetry(generation: number): void {
  clearRefreshTimer();
  consecutiveTransientFailures += 1;
  const delayMs = nextFamilyGatewayRetryDelayMs(consecutiveTransientFailures);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (generation !== syncGeneration) return;
    void runFamilyGatewaySync({ manual: false, bypassCooldown: true });
  }, delayMs);
}

function ensureStatusPolling(): void {
  if (statusPollTimer !== null) return;
  statusPollTimer = setInterval(() => {
    void checkLocalStatusForResync();
  }, STATUS_POLL_INTERVAL_MS);
}

async function checkLocalStatusForResync(): Promise<void> {
  if (statusPollInFlight || syncInFlight !== null || !hasActiveLocalSync) return;
  const registry = activeRegistry;
  const environmentId = activeEnvironmentId;
  const location = readStoredFamilyLocation();
  if (registry === null || environmentId === null || location === null) return;

  statusPollInFlight = true;
  try {
    const result = await runPavraFamilyGatewayLocal(registry, environmentId, { action: "status" });
    if (
      activeRegistry !== registry ||
      activeEnvironmentId !== environmentId ||
      result._tag !== "Success"
    ) {
      return;
    }
    const status = result.value;
    const nonce = status.resyncNonce ?? 0;
    const needsResync = status.needsResync === true || nonce > lastObservedResyncNonce;
    if (needsResync) {
      lastObservedResyncNonce = Math.max(lastObservedResyncNonce, nonce);
      void runFamilyGatewaySync({ manual: true, bypassCooldown: true });
    }
  } finally {
    statusPollInFlight = false;
  }
}

async function clearLocalBridge(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  generation: number,
  errorCode: PavraFamilyErrorCode | null,
): Promise<void> {
  const result = await runPavraFamilyGatewayLocal(registry, environmentId, { action: "clear" });
  if (generation !== syncGeneration) return;
  hasActiveLocalSync = false;
  consecutiveTransientFailures = 0;
  clearRefreshTimer();
  clearStatusPollTimer();
  if (result._tag === "Success") {
    lastObservedResyncNonce = Math.max(lastObservedResyncNonce, result.value.resyncNonce ?? 0);
    patchSnapshot({
      syncing: false,
      status: result.value,
      errorCode,
      unsupported: false,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
  } else {
    patchSnapshot({
      syncing: false,
      errorCode: errorCode ?? "unavailable",
      unsupported: false,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
  }
}

async function performSyncPass(options: {
  readonly manual: boolean;
  readonly bypassCooldown: boolean;
}): Promise<void> {
  const { manual, bypassCooldown } = options;
  const registry = activeRegistry;
  const environmentId = activeEnvironmentId;
  const location = readStoredFamilyLocation();
  const key = locationKey(location);

  if (registry === null || environmentId === null) {
    clearRefreshTimer();
    clearStatusPollTimer();
    patchSnapshot({
      syncing: false,
      hasFamilyLocation: location !== null,
      localEnvironmentId: null,
    });
    return;
  }

  if (location === null) {
    autoSyncSuspendedForLocationKey = null;
    unsupportedForLocationKey = null;
    unsupportedCheckedAtMs = 0;
    consecutiveTransientFailures = 0;
    clearRefreshTimer();
    clearStatusPollTimer();
    const generation = ++syncGeneration;

    let shouldClear = hasActiveLocalSync || currentSnapshot.status?.active === true;
    if (!shouldClear && bootStatusCheckedEnvironmentId !== environmentId) {
      bootStatusCheckedEnvironmentId = environmentId;
      const statusResult = await runPavraFamilyGatewayLocal(registry, environmentId, {
        action: "status",
      });
      if (generation !== syncGeneration) return;
      if (statusResult._tag === "Success") {
        lastObservedResyncNonce = Math.max(
          lastObservedResyncNonce,
          statusResult.value.resyncNonce ?? 0,
        );
        if (statusResult.value.active) {
          shouldClear = true;
        } else {
          patchSnapshot({
            syncing: false,
            status: statusResult.value,
            errorCode: null,
            unsupported: false,
            hasFamilyLocation: false,
            localEnvironmentId: environmentId,
          });
          return;
        }
      }
    }

    if (shouldClear) {
      patchSnapshot({
        syncing: true,
        unsupported: false,
        hasFamilyLocation: false,
        localEnvironmentId: environmentId,
      });
      await clearLocalBridge(registry, environmentId, generation, null);
    } else {
      patchSnapshot({
        syncing: false,
        status: currentSnapshot.status?.active ? null : currentSnapshot.status,
        errorCode: null,
        unsupported: false,
        hasFamilyLocation: false,
        localEnvironmentId: environmentId,
      });
    }
    return;
  }

  bootStatusCheckedEnvironmentId = environmentId;

  if (!manual && autoSyncSuspendedForLocationKey === key) {
    return;
  }
  if (
    !manual &&
    unsupportedForLocationKey === key &&
    Date.now() - unsupportedCheckedAtMs < UNSUPPORTED_RETRY_COOLDOWN_MS
  ) {
    return;
  }
  if (
    !manual &&
    !bypassCooldown &&
    lastSuccessAtMs > 0 &&
    Date.now() - lastSuccessAtMs < FOCUS_COOLDOWN_MS
  ) {
    return;
  }

  const generation = ++syncGeneration;
  clearRefreshTimer();
  if (manual) {
    consecutiveTransientFailures = 0;
  }
  patchSnapshot({
    syncing: true,
    errorCode: null,
    unsupported: false,
    hasFamilyLocation: true,
    localEnvironmentId: environmentId,
  });

  const catalogOutcome = await fetchPavraFamilyGatewayCatalog({
    location,
    loadKey: () => loadOrCreateProofKey().pipe(Effect.provide(dpopLayer)),
  }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) =>
      isPavraFamilyGatewayUnsupportedError(error)
        ? ({ ok: false as const, unsupported: true as const } as const)
        : ({
            ok: false as const,
            unsupported: false as const,
            code: familyErrorCode(error),
          } as const),
  );

  if (generation !== syncGeneration) return;

  if (!catalogOutcome.ok) {
    if (catalogOutcome.unsupported) {
      unsupportedForLocationKey = key;
      unsupportedCheckedAtMs = Date.now();
      consecutiveTransientFailures = 0;
      clearStatusPollTimer();
      if (hasActiveLocalSync || currentSnapshot.status?.active) {
        await clearLocalBridge(registry, environmentId, generation, null);
        if (generation !== syncGeneration) return;
      }
      patchSnapshot({
        syncing: false,
        errorCode: null,
        unsupported: true,
        hasFamilyLocation: readStoredFamilyLocation() !== null,
      });
      return;
    }
    if (catalogOutcome.code === "revoked" || catalogOutcome.code === "denied") {
      autoSyncSuspendedForLocationKey = key;
      unsupportedForLocationKey = null;
      await clearLocalBridge(registry, environmentId, generation, catalogOutcome.code);
      return;
    }
    patchSnapshot({
      syncing: false,
      errorCode: catalogOutcome.code,
      unsupported: false,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
    scheduleTransientRetry(generation);
    return;
  }

  const { hostId, origin, deviceId, catalog } = catalogOutcome.value;
  const syncResult = await runPavraFamilyGatewayLocal(registry, environmentId, {
    action: "sync",
    origin,
    hostId,
    ...(catalog.coordinatorName !== undefined ? { coordinatorName: catalog.coordinatorName } : {}),
    deviceId,
    leaseToken: catalog.lease.token,
    expiresAt: catalog.lease.expiresAt,
    channels: catalog.channels,
  });

  if (generation !== syncGeneration) return;

  if (syncResult._tag === "Success") {
    autoSyncSuspendedForLocationKey = null;
    unsupportedForLocationKey = null;
    unsupportedCheckedAtMs = 0;
    consecutiveTransientFailures = 0;
    lastSuccessAtMs = Date.now();
    hasActiveLocalSync = syncResult.value.active;
    lastObservedResyncNonce = Math.max(lastObservedResyncNonce, syncResult.value.resyncNonce ?? 0);
    patchSnapshot({
      syncing: false,
      status: syncResult.value,
      errorCode: null,
      unsupported: false,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
      localEnvironmentId: environmentId,
    });
    scheduleNextRefresh(catalog.lease.expiresAt, generation);
    if (hasActiveLocalSync) {
      ensureStatusPolling();
    } else {
      clearStatusPollTimer();
    }
    return;
  }

  if (!isAtomCommandInterrupted(syncResult)) {
    patchSnapshot({
      syncing: false,
      errorCode: "unavailable",
      unsupported: false,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
    scheduleTransientRetry(generation);
  }
}

function runFamilyGatewaySync(options?: {
  readonly manual?: boolean;
  readonly bypassCooldown?: boolean;
}): Promise<void> {
  const manual = options?.manual === true;
  const bypassCooldown = options?.bypassCooldown === true;
  if (syncInFlight !== null && !manual) {
    return syncInFlight;
  }
  const run = performSyncPass({ manual, bypassCooldown }).finally(() => {
    if (syncInFlight === run) {
      syncInFlight = null;
    }
  });
  syncInFlight = run;
  return run;
}

function subscribeSyncSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function getSyncSnapshot(): FamilyGatewaySyncSnapshot {
  return currentSnapshot;
}

export function useFamilyGatewaySyncState(): {
  readonly snapshot: FamilyGatewaySyncSnapshot;
  readonly syncNow: () => Promise<void>;
} {
  const snapshot = useSyncExternalStore(
    subscribeSyncSnapshot,
    getSyncSnapshot,
    () => INITIAL_SNAPSHOT,
  );
  return {
    snapshot,
    syncNow: () => runFamilyGatewaySync({ manual: true, bypassCooldown: true }),
  };
}

function useResolvedLocalGatewayEnvironmentId(): EnvironmentId | null {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const candidateId = resolveLocalGatewayEnvironmentId(environments, primaryEnvironmentId);
  const canManageLocal = useAtomValue(
    projectEnvironment.pavraFamilyGatewayLocal.permissionAtom(candidateId ?? ("" as EnvironmentId)),
  );
  return candidateId !== null && canManageLocal ? candidateId : null;
}

function useFamilyGatewaySync(): {
  readonly snapshot: FamilyGatewaySyncSnapshot;
  readonly syncNow: () => Promise<void>;
} {
  const registry = useContext(RegistryContext);
  const localEnvironmentId = useResolvedLocalGatewayEnvironmentId();
  const { snapshot, syncNow } = useFamilyGatewaySyncState();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the local gateway bridge, lease refresh timer, resync poll, and window focus/online/location listeners in step with the connected local environment while mounted.
  useEffect(() => {
    activeRegistry = registry;
    activeEnvironmentId = localEnvironmentId;
    lastSuccessAtMs = 0;

    if (localEnvironmentId === null) {
      clearRefreshTimer();
      clearStatusPollTimer();
      patchSnapshot({
        localEnvironmentId: null,
        hasFamilyLocation: readStoredFamilyLocation() !== null,
      });
      return;
    }

    patchSnapshot({
      localEnvironmentId,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });

    void runFamilyGatewaySync({ manual: true, bypassCooldown: true });

    const unsubscribeLocation = subscribeFamilyLocationStore(() => {
      autoSyncSuspendedForLocationKey = null;
      unsupportedForLocationKey = null;
      unsupportedCheckedAtMs = 0;
      consecutiveTransientFailures = 0;
      lastSuccessAtMs = 0;
      void runFamilyGatewaySync({ manual: true, bypassCooldown: true });
    });

    const handleWake = () => {
      if (readStoredFamilyLocation() !== null) {
        void checkLocalStatusForResync();
        void runFamilyGatewaySync({ manual: false });
      }
    };

    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleWake);
      window.addEventListener("online", handleWake);
    }

    return () => {
      unsubscribeLocation();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleWake);
        window.removeEventListener("online", handleWake);
      }
      if (activeEnvironmentId === localEnvironmentId) {
        clearRefreshTimer();
        clearStatusPollTimer();
      }
    };
  }, [registry, localEnvironmentId]);

  return { snapshot, syncNow };
}

/** Mounted in the authenticated desktop/web root shell to keep shared family channels synced. */
export function FamilyGatewaySyncCoordinator() {
  useFamilyGatewaySync();
  return null;
}

/** Internal test helper to reset module-level sync state between isolated browser tests. */
export function resetFamilyGatewaySyncForTests(): void {
  clearRefreshTimer();
  clearStatusPollTimer();
  activeRegistry = null;
  activeEnvironmentId = null;
  syncInFlight = null;
  statusPollInFlight = false;
  syncGeneration += 1;
  lastSuccessAtMs = 0;
  autoSyncSuspendedForLocationKey = null;
  unsupportedForLocationKey = null;
  unsupportedCheckedAtMs = 0;
  consecutiveTransientFailures = 0;
  hasActiveLocalSync = false;
  lastObservedResyncNonce = 0;
  bootStatusCheckedEnvironmentId = null;
  emitSnapshot(INITIAL_SNAPSHOT);
}
