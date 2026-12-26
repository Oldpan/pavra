import { useAtomValue } from "@effect/atom-react";
import { createPavraFetch, getDefaultPavraRandomBytes } from "@t3tools/client-runtime/pavra";
import { familyErrorCode, PavraFamilyError } from "@t3tools/client-runtime/pavra/family";
import {
  createFamilyChatController,
  type FamilyChatController,
  type FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import {
  createMemberFamilyChatTransport,
  createOwnerFamilyChatTransport,
  type OwnerFamilyChatTransport,
} from "@t3tools/client-runtime/pavra/familyChatTransport";
import {
  resolveFamilyCoordinators,
  type FamilyCoordinatorHost,
  type ResolvedFamilyCoordinators,
} from "@t3tools/client-runtime/pavra/familyHosts";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { buildMobileFamilyChatWebSocketFactory } from "./familyChat.logic";
import {
  getMobileFamilyClient,
  loadMobileDpopProofKey,
  markMobileFamilyRevoked,
  mobileDpopCryptoLayer,
  setMobileFamilySessionState,
  useFamilyLocation,
  useFamilySessionState,
} from "./familySessionStore";

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;

interface ManagedMemberRuntime {
  readonly key: string;
  readonly controller: FamilyChatController;
  readonly cleanupListeners: () => void;
  refCount: number;
}

interface ManagedOwnerRuntime {
  readonly environmentId: EnvironmentId;
  readonly transport: OwnerFamilyChatTransport;
  readonly controller: FamilyChatController;
  readonly cleanupListeners: () => void;
  refCount: number;
}

let activeMemberRuntime: ManagedMemberRuntime | null = null;
const activeOwnerRuntimes = new Map<EnvironmentId, ManagedOwnerRuntime>();
const memberRuntimeListeners = new Set<() => void>();
const ownerRuntimeListeners = new Set<() => void>();

function notifyMemberRuntimeListeners(): void {
  for (const listener of Array.from(memberRuntimeListeners)) {
    listener();
  }
}

function notifyOwnerRuntimeListeners(): void {
  for (const listener of Array.from(ownerRuntimeListeners)) {
    listener();
  }
}

function attachAppAndNetworkListeners(controller: FamilyChatController): () => void {
  const initialNetwork = appAtomRegistry.get(environmentCatalog.networkStatusValueAtom);
  controller.setNetworkOnline(initialNetwork !== "offline");
  controller.setAppActive((AppState.currentState ?? "active") === "active");

  const appStateSub = AppState.addEventListener("change", (nextState) => {
    controller.setAppActive(nextState === "active");
  });
  const unsubNetwork = appAtomRegistry.subscribe(
    environmentCatalog.networkStatusValueAtom,
    (status) => {
      controller.setNetworkOnline(status !== "offline");
    },
  );

  return () => {
    appStateSub.remove();
    unsubNetwork();
  };
}

async function probeMobileFamilyHostReachable(): Promise<"active" | "revoked" | "unreachable"> {
  try {
    const session = await getMobileFamilyClient().restore();
    if (session.state === "active") {
      setMobileFamilySessionState("active");
      return "active";
    }
    if (session.state === "pending") {
      setMobileFamilySessionState("pending");
      return "unreachable";
    }
    if (session.state === "signedOut") return "revoked";
    return "unreachable";
  } catch (error) {
    return familyErrorCode(error) === "revoked" ? "revoked" : "unreachable";
  }
}

function disposeMemberRuntime(target: ManagedMemberRuntime): void {
  if (activeMemberRuntime === target) {
    activeMemberRuntime = null;
  }
  target.cleanupListeners();
  target.controller.dispose();
  notifyMemberRuntimeListeners();
}

export function resetMemberFamilyChatRuntime(): void {
  if (activeMemberRuntime === null) return;
  disposeMemberRuntime(activeMemberRuntime);
}

function acquireMemberRuntime(origin: string, deviceId: string): ManagedMemberRuntime {
  const key = `${origin}:${deviceId}`;
  if (activeMemberRuntime !== null && activeMemberRuntime.key === key) {
    activeMemberRuntime.refCount += 1;
    return activeMemberRuntime;
  }
  if (activeMemberRuntime !== null) {
    disposeMemberRuntime(activeMemberRuntime);
  }

  const randomBytes = getDefaultPavraRandomBytes() ?? undefined;
  const createWebSocket = buildMobileFamilyChatWebSocketFactory({ randomBytes });
  const relayFetch = createPavraFetch({ randomBytes });

  const transport = createMemberFamilyChatTransport({
    origin,
    deviceId,
    loadKey: loadMobileDpopProofKey,
    cryptoLayer: mobileDpopCryptoLayer,
    createWebSocket,
    fetch: relayFetch,
    probeHostReachable: probeMobileFamilyHostReachable,
  });

  const controller = createFamilyChatController({
    transport,
    onRevoked: () => {
      markMobileFamilyRevoked();
    },
  });

  const cleanupListeners = attachAppAndNetworkListeners(controller);
  const managed: ManagedMemberRuntime = {
    key,
    controller,
    cleanupListeners,
    refCount: 1,
  };
  activeMemberRuntime = managed;
  controller.start();
  notifyMemberRuntimeListeners();
  return managed;
}

function releaseMemberRuntime(managed: ManagedMemberRuntime): void {
  managed.refCount -= 1;
  if (managed.refCount <= 0 && activeMemberRuntime === managed) {
    disposeMemberRuntime(managed);
  }
}

function disposeOwnerRuntime(managed: ManagedOwnerRuntime): void {
  if (activeOwnerRuntimes.get(managed.environmentId) === managed) {
    activeOwnerRuntimes.delete(managed.environmentId);
  }
  managed.cleanupListeners();
  managed.controller.dispose();
  notifyOwnerRuntimeListeners();
}

export function resetOwnerFamilyChatRuntime(environmentId?: EnvironmentId): void {
  if (environmentId !== undefined) {
    const existing = activeOwnerRuntimes.get(environmentId);
    if (existing !== undefined) disposeOwnerRuntime(existing);
    return;
  }
  for (const managed of Array.from(activeOwnerRuntimes.values())) {
    disposeOwnerRuntime(managed);
  }
}

function acquireOwnerRuntime(
  environmentId: EnvironmentId,
  chatSupported: boolean,
  workersSupported: boolean,
): ManagedOwnerRuntime {
  const existing = activeOwnerRuntimes.get(environmentId);
  if (existing !== undefined) {
    existing.refCount += 1;
    existing.transport.setChatSupported(chatSupported);
    existing.transport.setWorkersSupported(workersSupported);
    return existing;
  }

  const transport = createOwnerFamilyChatTransport({
    chatSupported,
    workersSupported,
    cryptoLayer: mobileDpopCryptoLayer,
    executeCommand: async (command, options) => {
      const outcome = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.pavraFamilyChatCommand,
        { environmentId, input: command },
        {
          reportFailure: false,
          reportDefect: false,
          signal: options?.signal,
        },
      );
      if (outcome._tag === "Success") return outcome.value;
      if (isAtomCommandInterrupted(outcome)) {
        throw new PavraFamilyError({ code: "unavailable" });
      }
      throw squashAtomCommandFailure(outcome);
    },
    subscribeEvents: (handlers, streamOptions) =>
      projectEnvironment.pavraFamilyChatSubscribe.subscribe(
        appAtomRegistry,
        environmentId,
        streamOptions?.supportsWorkers ? { supportsWorkers: true } : {},
        handlers,
      ),
  });

  const controller = createFamilyChatController({ transport });
  const cleanupListeners = attachAppAndNetworkListeners(controller);
  const managed: ManagedOwnerRuntime = {
    environmentId,
    transport,
    controller,
    cleanupListeners,
    refCount: 1,
  };
  activeOwnerRuntimes.set(environmentId, managed);
  controller.start();
  notifyOwnerRuntimeListeners();
  return managed;
}

function releaseOwnerRuntime(managed: ManagedOwnerRuntime): void {
  managed.refCount -= 1;
  if (managed.refCount <= 0 && activeOwnerRuntimes.get(managed.environmentId) === managed) {
    disposeOwnerRuntime(managed);
  }
}

function subscribeMemberRuntimeHandle(listener: () => void): () => void {
  memberRuntimeListeners.add(listener);
  return () => {
    memberRuntimeListeners.delete(listener);
  };
}

function subscribeOwnerRuntimeHandle(listener: () => void): () => void {
  ownerRuntimeListeners.add(listener);
  return () => {
    ownerRuntimeListeners.delete(listener);
  };
}

export function useFamilyChatSnapshot(
  controller: FamilyChatController | null,
): FamilyChatSnapshot | null {
  return useSyncExternalStore(
    controller ? controller.subscribe : NOOP_SUBSCRIBE,
    controller ? controller.getSnapshot : NULL_SNAPSHOT,
    controller ? controller.getSnapshot : NULL_SNAPSHOT,
  );
}

export function useMemberFamilyChat(enabled = true): {
  readonly controller: FamilyChatController | null;
  readonly snapshot: FamilyChatSnapshot | null;
} {
  const location = useFamilyLocation();
  const sessionState = useFamilySessionState();
  const active = enabled && sessionState === "active";
  const origin = active ? (location?.origin ?? null) : null;
  const deviceId = active ? (location?.deviceId ?? null) : null;
  const expectedKey = origin !== null && deviceId !== null ? `${origin}:${deviceId}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize external WebSocket chat runtime with verified active family session lifecycle.
  useEffect(() => {
    if (!active) return;
    if (origin === null || deviceId === null) {
      resetMemberFamilyChatRuntime();
      return;
    }
    const managed = acquireMemberRuntime(origin, deviceId);
    return () => {
      releaseMemberRuntime(managed);
    };
  }, [active, origin, deviceId]);

  const controller = useSyncExternalStore(
    subscribeMemberRuntimeHandle,
    () =>
      expectedKey !== null && activeMemberRuntime?.key === expectedKey
        ? activeMemberRuntime.controller
        : null,
    NULL_SNAPSHOT,
  );
  const snapshot = useFamilyChatSnapshot(controller);
  return { controller, snapshot };
}

const familyChatOwnerPermissionsAtomFamily = Atom.family((environmentIdsKey: string) => {
  const ids = environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get) => {
    const permitted = new Set<EnvironmentId>();
    for (const environmentId of ids) {
      const canCommand = get(
        projectEnvironment.pavraFamilyChatCommand.permissionAtom(environmentId),
      );
      const canSubscribe = get(
        projectEnvironment.pavraFamilyChatSubscribe.permissionAtom(environmentId),
      );
      if (canCommand && canSubscribe) {
        permitted.add(environmentId);
      }
    }
    return permitted;
  });
});

function useFamilyChatOwnerPermissions(environmentIdsKey: string): ReadonlySet<EnvironmentId> {
  return useAtomValue(familyChatOwnerPermissionsAtomFamily(environmentIdsKey));
}

export function useOwnerFamilyChatCoordinators(): ResolvedFamilyCoordinators {
  const { environments } = useEnvironments();
  const environmentIdsKey = environments.map((entry) => entry.environmentId).join("\n");
  const permittedEnvironmentIds = useFamilyChatOwnerPermissions(environmentIdsKey);

  return resolveFamilyCoordinators(
    environments.map((entry) => ({
      environmentId: entry.environmentId,
      label: entry.label,
      connection: entry.connection,
      enabled: entry.entry.enabled,
      unsupportedReason: entry.entry.unsupportedReason,
      serverConfig: entry.serverConfig,
      canAdmin: permittedEnvironmentIds.has(entry.environmentId),
    })),
  );
}

export function useOwnerFamilyChat(
  environmentId: EnvironmentId | null,
  chatSupported: boolean,
  workersSupported = false,
): {
  readonly controller: FamilyChatController | null;
  readonly snapshot: FamilyChatSnapshot | null;
} {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize external owner RPC stream controller with selected coordinator environment.
  useEffect(() => {
    if (environmentId === null) return;
    const managed = acquireOwnerRuntime(environmentId, chatSupported, workersSupported);
    return () => {
      releaseOwnerRuntime(managed);
    };
  }, [environmentId, chatSupported, workersSupported]);

  const controller = useSyncExternalStore(
    subscribeOwnerRuntimeHandle,
    () =>
      environmentId !== null ? (activeOwnerRuntimes.get(environmentId)?.controller ?? null) : null,
    NULL_SNAPSHOT,
  );
  const snapshot = useFamilyChatSnapshot(controller);
  return { controller, snapshot };
}

export function resolveOwnerChatCoordinator(
  coordinators: ResolvedFamilyCoordinators,
  preferredEnvironmentId?: EnvironmentId | null,
): FamilyCoordinatorHost | null {
  if (preferredEnvironmentId) {
    const exact = coordinators.all.find((host) => host.environmentId === preferredEnvironmentId);
    if (exact) return exact;
  }
  return coordinators.chatEligible[0] ?? coordinators.eligible[0] ?? coordinators.all[0] ?? null;
}

export function useFamilyChatSession(input: {
  readonly role: "member" | "owner";
  readonly environmentId?: EnvironmentId | null;
}): {
  readonly role: "member" | "owner";
  readonly controller: FamilyChatController | null;
  readonly snapshot: FamilyChatSnapshot | null;
  readonly coordinator: FamilyCoordinatorHost | null;
} {
  const coordinators = useOwnerFamilyChatCoordinators();
  const ownerCoordinator =
    input.role === "owner" ? resolveOwnerChatCoordinator(coordinators, input.environmentId) : null;
  const member = useMemberFamilyChat(input.role === "member");
  const owner = useOwnerFamilyChat(
    input.role === "owner" ? (ownerCoordinator?.environmentId ?? null) : null,
    ownerCoordinator?.chatSupported === true,
    ownerCoordinator?.workersSupported === true,
  );

  if (input.role === "owner") {
    return {
      role: "owner",
      controller: owner.controller,
      snapshot: owner.snapshot,
      coordinator: ownerCoordinator,
    };
  }
  return {
    role: "member",
    controller: member.controller,
    snapshot: member.snapshot,
    coordinator: null,
  };
}
