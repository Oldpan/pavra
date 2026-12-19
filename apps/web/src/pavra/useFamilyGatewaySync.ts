import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { familyErrorCode, type PavraFamilyLocation } from "@t3tools/client-runtime/pavra/family";
import { fetchPavraFamilyGatewayCatalog } from "@t3tools/client-runtime/pavra/familyGateway";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PavraFamilyErrorCode,
  PavraFamilyGatewayLocalResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";
import { useContext, useEffect, useSyncExternalStore } from "react";

import { layer as dpopLayer, loadOrCreateProofKey } from "../cloud/dpop";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { runPavraFamilyGatewayLocal } from "./familyClient";
import { readStoredFamilyLocation, subscribeFamilyLocationStore } from "./familyStorage";

const REFRESH_LEAD_MS = 3 * 60 * 1_000;
const MIN_REFRESH_DELAY_MS = 30 * 1_000;
const FOCUS_COOLDOWN_MS = 15 * 1_000;

export interface FamilyGatewaySyncSnapshot {
  readonly syncing: boolean;
  readonly status: PavraFamilyGatewayLocalResult | null;
  readonly errorCode: PavraFamilyErrorCode | null;
  readonly hasFamilyLocation: boolean;
  readonly localEnvironmentId: EnvironmentId | null;
}

const INITIAL_SNAPSHOT: FamilyGatewaySyncSnapshot = {
  syncing: false,
  status: null,
  errorCode: null,
  hasFamilyLocation: false,
  localEnvironmentId: null,
};

let currentSnapshot: FamilyGatewaySyncSnapshot = INITIAL_SNAPSHOT;
const snapshotListeners = new Set<() => void>();

let activeRegistry: AtomRegistry.AtomRegistry | null = null;
let activeEnvironmentId: EnvironmentId | null = null;
let syncInFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let syncGeneration = 0;
let lastSuccessAtMs = 0;
let autoSyncSuspendedForLocationKey: string | null = null;
let hasActiveLocalSync = false;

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

function locationKey(location: PavraFamilyLocation | null): string | null {
  return location === null ? null : `${location.origin}\0${location.deviceId}`;
}

function scheduleNextRefresh(expiresAtIso: string, generation: number): void {
  clearRefreshTimer();
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) return;
  const delayMs = Math.max(MIN_REFRESH_DELAY_MS, expiresMs - Date.now() - REFRESH_LEAD_MS);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (generation !== syncGeneration) return;
    void runFamilyGatewaySync({ manual: false });
  }, delayMs);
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
  clearRefreshTimer();
  if (result._tag === "Success") {
    patchSnapshot({
      syncing: false,
      status: result.value,
      errorCode,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
  } else {
    patchSnapshot({
      syncing: false,
      errorCode: errorCode ?? "unavailable",
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
  }
}

async function performSyncPass(manual: boolean): Promise<void> {
  const registry = activeRegistry;
  const environmentId = activeEnvironmentId;
  const location = readStoredFamilyLocation();
  const key = locationKey(location);

  if (registry === null || environmentId === null) {
    clearRefreshTimer();
    patchSnapshot({
      syncing: false,
      hasFamilyLocation: location !== null,
      localEnvironmentId: null,
    });
    return;
  }

  if (location === null) {
    autoSyncSuspendedForLocationKey = null;
    clearRefreshTimer();
    const generation = ++syncGeneration;
    if (hasActiveLocalSync || currentSnapshot.status?.active) {
      patchSnapshot({ syncing: true, hasFamilyLocation: false, localEnvironmentId: environmentId });
      await clearLocalBridge(registry, environmentId, generation, null);
    } else {
      patchSnapshot({
        syncing: false,
        status: currentSnapshot.status?.active ? null : currentSnapshot.status,
        errorCode: null,
        hasFamilyLocation: false,
        localEnvironmentId: environmentId,
      });
    }
    return;
  }

  if (!manual && autoSyncSuspendedForLocationKey === key) {
    return;
  }
  if (!manual && lastSuccessAtMs > 0 && Date.now() - lastSuccessAtMs < FOCUS_COOLDOWN_MS) {
    return;
  }

  const generation = ++syncGeneration;
  clearRefreshTimer();
  patchSnapshot({
    syncing: true,
    errorCode: null,
    hasFamilyLocation: true,
    localEnvironmentId: environmentId,
  });

  const catalogOutcome = await fetchPavraFamilyGatewayCatalog({
    location,
    loadKey: () => loadOrCreateProofKey().pipe(Effect.provide(dpopLayer)),
  }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: familyErrorCode(error) }),
  );

  if (generation !== syncGeneration) return;

  if (!catalogOutcome.ok) {
    if (catalogOutcome.code === "revoked" || catalogOutcome.code === "denied") {
      autoSyncSuspendedForLocationKey = key;
      await clearLocalBridge(registry, environmentId, generation, catalogOutcome.code);
      return;
    }
    patchSnapshot({
      syncing: false,
      errorCode: catalogOutcome.code,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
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
    lastSuccessAtMs = Date.now();
    hasActiveLocalSync = syncResult.value.active;
    patchSnapshot({
      syncing: false,
      status: syncResult.value,
      errorCode: null,
      hasFamilyLocation: readStoredFamilyLocation() !== null,
      localEnvironmentId: environmentId,
    });
    scheduleNextRefresh(catalog.lease.expiresAt, generation);
    return;
  }

  if (!isAtomCommandInterrupted(syncResult)) {
    patchSnapshot({
      syncing: false,
      errorCode: "unavailable",
      hasFamilyLocation: readStoredFamilyLocation() !== null,
    });
  }
}

function runFamilyGatewaySync(options?: { readonly manual?: boolean }): Promise<void> {
  const manual = options?.manual === true;
  if (syncInFlight !== null && !manual) {
    return syncInFlight;
  }
  const run = performSyncPass(manual).finally(() => {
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
    syncNow: () => runFamilyGatewaySync({ manual: true }),
  };
}

function useResolvedLocalGatewayEnvironmentId(): EnvironmentId | null {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const candidate =
    environments.find(
      (environment) =>
        environment.environmentId === primaryEnvironmentId &&
        environment.connection.phase === "connected" &&
        environment.connection.awaitingApproval !== true,
    ) ??
    environments.find(
      (environment) =>
        isDesktopLocalConnectionTarget(environment.entry.target) &&
        environment.connection.phase === "connected" &&
        environment.connection.awaitingApproval !== true,
    ) ??
    null;
  const candidateId = candidate?.environmentId ?? null;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the local gateway bridge, lease refresh timer, and window focus/online/location listeners in step with the connected local environment while mounted.
  useEffect(() => {
    activeRegistry = registry;
    activeEnvironmentId = localEnvironmentId;
    lastSuccessAtMs = 0;

    if (localEnvironmentId === null) {
      clearRefreshTimer();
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

    void runFamilyGatewaySync({ manual: true });

    const unsubscribeLocation = subscribeFamilyLocationStore(() => {
      autoSyncSuspendedForLocationKey = null;
      lastSuccessAtMs = 0;
      void runFamilyGatewaySync({ manual: true });
    });

    const handleWake = () => {
      if (readStoredFamilyLocation() !== null) {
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
