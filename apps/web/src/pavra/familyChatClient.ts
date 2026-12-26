import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { familyErrorCode, type PavraFamilyClient } from "@t3tools/client-runtime/pavra/family";
import {
  createFamilyChatController,
  type FamilyChatController,
  type FamilyChatSnapshot,
} from "@t3tools/client-runtime/pavra/familyChatStore";
import {
  createMemberFamilyChatTransport,
  createOwnerFamilyChatTransport,
  type DownloadedFamilyFile,
  type OwnerFamilyChatTransport,
} from "@t3tools/client-runtime/pavra/familyChatTransport";
import {
  INITIAL_FAMILY_COORDINATOR_SELECTION,
  reconcileFamilyCoordinatorSelection,
  resolveFamilyCoordinators,
  resolveFamilyCoordinatorSelection,
  selectFamilyCoordinator,
  type FamilyCoordinatorSelectionState,
  type FamilyCoordinatorSelectionView,
  type ResolvedFamilyCoordinators,
} from "@t3tools/client-runtime/pavra/familyHosts";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PavraFamilyChatOwnerCommand,
  PavraFamilyChatOwnerResult,
} from "@t3tools/contracts/pavraFamilyChat";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { layer as dpopLayer, loadOrCreateProofKey } from "../cloud/dpop";
import { useOwnerWindow } from "../lib/ownerWindow";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { useEnvironments } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { usePavraFamilyRuntime } from "./FamilyContext";
import { sanitizeFamilyDownloadFilename } from "./familyLogic";

const EMPTY_FAMILY_CHAT_SNAPSHOT: FamilyChatSnapshot = Object.freeze({
  role: "member",
  connectionState: "offline",
  chatSupported: true,
  workersSupported: false,
  synced: false,
  syncing: false,
  syncErrorCode: null,
  selfActorId: null,
  directoryById: Object.freeze({}),
  directory: Object.freeze([]),
  roomsById: Object.freeze({}),
  roomIds: Object.freeze([]),
  roomDetailsById: Object.freeze({}),
  messagesByRoomId: Object.freeze({}),
  paginationByRoomId: Object.freeze({}),
  invocationsById: Object.freeze({}),
  selfReadSeqByRoomId: Object.freeze({}),
  unreadCountByRoomId: Object.freeze({}),
  totalUnreadCount: 0,
  outboxByClientMessageId: Object.freeze({}),
  outboxByRoomId: Object.freeze({}),
});

const familyChatCommandPermissionsAtom = environmentAtomList(
  "web-pavra-family-chat-command-permissions",
  (environmentId) => projectEnvironment.pavraFamilyChatCommand.permissionAtom(environmentId),
);

const familyChatSubscribePermissionsAtom = environmentAtomList(
  "web-pavra-family-chat-subscribe-permissions",
  (environmentId) => projectEnvironment.pavraFamilyChatSubscribe.permissionAtom(environmentId),
);

export interface MemberFamilyChatControllerFactoryInput {
  readonly origin: string;
  readonly deviceId: string;
  readonly familyApi: PavraFamilyClient;
  readonly onRevoked: () => void;
}

export interface OwnerFamilyChatControllerFactoryInput {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly hostId: string | null;
  readonly chatSupported: boolean;
  readonly workersSupported?: boolean | undefined;
}

export interface FamilyChatRuntimeContextValue {
  readonly createMemberController?: (
    input: MemberFamilyChatControllerFactoryInput,
  ) => FamilyChatController;
  readonly acquireOwnerController?: (input: OwnerFamilyChatControllerFactoryInput) => {
    readonly controller: FamilyChatController;
    readonly setChatSupported?: (supported: boolean) => void;
    readonly setWorkersSupported?: (supported: boolean) => void;
    readonly release: () => void;
  };
}

const FamilyChatRuntimeContext = createContext<FamilyChatRuntimeContextValue | null>(null);

export function PavraFamilyChatProvider({
  createMemberController,
  acquireOwnerController,
  children,
}: FamilyChatRuntimeContextValue & { readonly children: ReactNode }) {
  const value: FamilyChatRuntimeContextValue = {
    ...(createMemberController ? { createMemberController } : {}),
    ...(acquireOwnerController ? { acquireOwnerController } : {}),
  };
  return createElement(FamilyChatRuntimeContext, { value }, children);
}

async function probeMemberHostReachable(
  familyApi: PavraFamilyClient,
  deviceId: string,
): Promise<"active" | "revoked" | "unreachable"> {
  return familyApi.send({ action: "status", deviceId }).then(
    (session) => (session.state === "signedOut" ? "revoked" : "active"),
    (error: unknown) => (familyErrorCode(error) === "revoked" ? "revoked" : "unreachable"),
  );
}

function createBrowserMemberFamilyChatController(
  input: MemberFamilyChatControllerFactoryInput,
): FamilyChatController {
  const transport = createMemberFamilyChatTransport({
    origin: input.origin,
    deviceId: input.deviceId,
    loadKey: () => loadOrCreateProofKey().pipe(Effect.provide(dpopLayer)),
    probeHostReachable: () => probeMemberHostReachable(input.familyApi, input.deviceId),
  });
  return createFamilyChatController({
    transport,
    onRevoked: input.onRevoked,
  });
}

async function executeOwnerFamilyChatCommand(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  command: PavraFamilyChatOwnerCommand,
  signal?: AbortSignal,
): Promise<PavraFamilyChatOwnerResult> {
  const result = await runAtomCommand(
    registry,
    projectEnvironment.pavraFamilyChatCommand,
    { environmentId, input: command },
    {
      label: projectEnvironment.pavraFamilyChatCommand.label,
      reportFailure: false,
      reportDefect: true,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
}

interface SharedOwnerControllerEntry {
  readonly controller: FamilyChatController;
  readonly transport: OwnerFamilyChatTransport;
  refCount: number;
}

const sharedOwnerControllers = new Map<string, SharedOwnerControllerEntry>();

function ownerControllerKey(environmentId: EnvironmentId, hostId: string | null): string {
  return `${environmentId}\0${hostId ?? ""}`;
}

function acquireBrowserOwnerFamilyChatController(input: OwnerFamilyChatControllerFactoryInput): {
  readonly controller: FamilyChatController;
  readonly setChatSupported: (supported: boolean) => void;
  readonly setWorkersSupported: (supported: boolean) => void;
  readonly release: () => void;
} {
  const key = ownerControllerKey(input.environmentId, input.hostId);
  let entry = sharedOwnerControllers.get(key);
  if (entry === undefined) {
    const transport = createOwnerFamilyChatTransport({
      chatSupported: input.chatSupported,
      workersSupported: input.workersSupported ?? false,
      executeCommand: (command, options) =>
        executeOwnerFamilyChatCommand(
          input.registry,
          input.environmentId,
          command,
          options?.signal,
        ),
      subscribeEvents: (handlers, streamOptions) =>
        projectEnvironment.pavraFamilyChatSubscribe.subscribe(
          input.registry,
          input.environmentId,
          streamOptions?.supportsWorkers ? { supportsWorkers: true } : {},
          handlers,
        ),
    });
    const controller = createFamilyChatController({ transport });
    entry = { controller, transport, refCount: 0 };
    sharedOwnerControllers.set(key, entry);
  } else {
    entry.transport.setChatSupported(input.chatSupported);
    entry.transport.setWorkersSupported(input.workersSupported ?? false);
  }
  entry.refCount += 1;
  if (entry.refCount === 1) {
    entry.controller.start();
  }
  const activeEntry = entry;
  let released = false;
  return {
    controller: activeEntry.controller,
    setChatSupported: (supported) => {
      if (!released) activeEntry.transport.setChatSupported(supported);
    },
    setWorkersSupported: (supported) => {
      if (!released) activeEntry.transport.setWorkersSupported(supported);
    },
    release: () => {
      if (released) return;
      released = true;
      activeEntry.refCount -= 1;
      if (activeEntry.refCount <= 0) {
        if (sharedOwnerControllers.get(key) === activeEntry) {
          sharedOwnerControllers.delete(key);
        }
        activeEntry.controller.dispose();
      }
    },
  };
}

let ownerCoordinatorSelection: FamilyCoordinatorSelectionState =
  INITIAL_FAMILY_COORDINATOR_SELECTION;
const ownerSelectionListeners = new Set<() => void>();

function notifyOwnerSelectionListeners(): void {
  for (const listener of Array.from(ownerSelectionListeners)) {
    listener();
  }
}

function subscribeOwnerCoordinatorSelection(listener: () => void): () => void {
  ownerSelectionListeners.add(listener);
  return () => {
    ownerSelectionListeners.delete(listener);
  };
}

function readOwnerCoordinatorSelection(): FamilyCoordinatorSelectionState {
  return ownerCoordinatorSelection;
}

function setOwnerCoordinatorSelectionState(next: FamilyCoordinatorSelectionState): void {
  if (ownerCoordinatorSelection === next) return;
  ownerCoordinatorSelection = next;
  notifyOwnerSelectionListeners();
}

export function resetOwnerFamilyChatStateForTests(): void {
  for (const entry of Array.from(sharedOwnerControllers.values())) {
    entry.controller.dispose();
  }
  sharedOwnerControllers.clear();
  ownerCoordinatorSelection = INITIAL_FAMILY_COORDINATOR_SELECTION;
  notifyOwnerSelectionListeners();
}

export function useFamilyCoordinatorHosts(): {
  readonly coordinators: ResolvedFamilyCoordinators;
  readonly selectionView: FamilyCoordinatorSelectionView;
  readonly selectCoordinator: (environmentId: EnvironmentId) => void;
} {
  const { environments } = useEnvironments();
  const idsKey = environmentIdsKey(environments.map((environment) => environment.environmentId));
  const commandPermissions = useAtomValue(familyChatCommandPermissionsAtom(idsKey));
  const subscribePermissions = useAtomValue(familyChatSubscribePermissionsAtom(idsKey));
  const storedSelection = useSyncExternalStore(
    subscribeOwnerCoordinatorSelection,
    readOwnerCoordinatorSelection,
    readOwnerCoordinatorSelection,
  );

  const coordinators = resolveFamilyCoordinators(
    environments.map((environment, index) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      connection: environment.connection,
      serverConfig: environment.serverConfig,
      canAdmin: commandPermissions[index] === true && subscribePermissions[index] === true,
      enabled: environment.entry.enabled,
      unsupportedReason: environment.entry.unsupportedReason,
    })),
  );

  const reconciledSelection = reconcileFamilyCoordinatorSelection(storedSelection, coordinators);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists pinned coordinator reconciliation across sidebar, settings, and family chat views
  useEffect(() => {
    if (reconciledSelection !== storedSelection) {
      setOwnerCoordinatorSelectionState(reconciledSelection);
    }
  }, [reconciledSelection, storedSelection]);

  const selectionView = resolveFamilyCoordinatorSelection(reconciledSelection, coordinators);
  const selectCoordinator = (environmentId: EnvironmentId) => {
    setOwnerCoordinatorSelectionState(selectFamilyCoordinator(coordinators, environmentId));
  };

  return { coordinators, selectionView, selectCoordinator };
}

export function useEnvironmentSupportsFamilyChat(environmentId: EnvironmentId | null): boolean {
  const { coordinators } = useFamilyCoordinatorHosts();
  if (environmentId === null) return false;
  return coordinators.chatEligible.some((host) => host.environmentId === environmentId);
}

const NOOP_UNSUBSCRIBE = () => {};
const EMPTY_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;
const READ_EMPTY_SNAPSHOT = () => EMPTY_FAMILY_CHAT_SNAPSHOT;

export function useFamilyChatSnapshot(controller: FamilyChatController | null): FamilyChatSnapshot {
  return useSyncExternalStore(
    controller === null ? EMPTY_SUBSCRIBE : controller.subscribe,
    controller === null ? READ_EMPTY_SNAPSHOT : controller.getSnapshot,
    READ_EMPTY_SNAPSHOT,
  );
}

interface ControllerBox<T> {
  readonly get: () => T | null;
  readonly set: (next: T | null) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createControllerBox<T>(): ControllerBox<T> {
  let current: T | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next) => {
      if (current === next) return;
      current = next;
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useMemberFamilyChatController(input: {
  readonly origin: string | null;
  readonly deviceId: string | null;
  readonly active: boolean;
  readonly onRevoked: () => void;
}): FamilyChatController | null {
  const ownerWindow = useOwnerWindow();
  const { familyApi } = usePavraFamilyRuntime();
  const chatRuntime = useContext(FamilyChatRuntimeContext);
  const onRevokedEvent = useEffectEvent(input.onRevoked);
  const createFactory =
    chatRuntime?.createMemberController ?? createBrowserMemberFamilyChatController;
  const [box] = useState(() => createControllerBox<FamilyChatController>());
  const controller = useSyncExternalStore(box.subscribe, box.get, box.get);

  const origin = input.active ? input.origin : null;
  const deviceId = input.active ? input.deviceId : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages member WebSocket lifecycle and browser online/visibility signals with strict teardown on unmount or revocation
  useEffect(() => {
    if (origin === null || deviceId === null) {
      box.set(null);
      return;
    }
    const instance = createFactory({
      origin,
      deviceId,
      familyApi,
      onRevoked: () => onRevokedEvent(),
    });
    box.set(instance);
    instance.setNetworkOnline(ownerWindow.navigator.onLine !== false);
    instance.setAppActive(ownerWindow.document.visibilityState === "visible");
    instance.start();

    const onOnline = () => instance.setNetworkOnline(true);
    const onOffline = () => instance.setNetworkOnline(false);
    const onVisibility = () =>
      instance.setAppActive(ownerWindow.document.visibilityState === "visible");
    const onFocus = () => instance.setAppActive(true);

    ownerWindow.addEventListener("online", onOnline);
    ownerWindow.addEventListener("offline", onOffline);
    ownerWindow.addEventListener("focus", onFocus);
    ownerWindow.document.addEventListener("visibilitychange", onVisibility);

    return () => {
      ownerWindow.removeEventListener("online", onOnline);
      ownerWindow.removeEventListener("offline", onOffline);
      ownerWindow.removeEventListener("focus", onFocus);
      ownerWindow.document.removeEventListener("visibilitychange", onVisibility);
      instance.dispose();
      if (box.get() === instance) box.set(null);
    };
  }, [box, createFactory, deviceId, familyApi, origin, ownerWindow]);

  return controller;
}

interface OwnerControllerLease {
  readonly controller: FamilyChatController;
  readonly setChatSupported?: (supported: boolean) => void;
  readonly setWorkersSupported?: (supported: boolean) => void;
}

export function useOwnerFamilyChatController(input: {
  readonly environmentId: EnvironmentId | null;
  readonly hostId: string | null;
  readonly chatSupported: boolean;
  readonly workersSupported?: boolean | undefined;
  readonly enabled?: boolean;
}): FamilyChatController | null {
  const registry = useContext(RegistryContext);
  const ownerWindow = useOwnerWindow();
  const chatRuntime = useContext(FamilyChatRuntimeContext);
  const acquireFactory =
    chatRuntime?.acquireOwnerController ?? acquireBrowserOwnerFamilyChatController;
  const [box] = useState(() => createControllerBox<OwnerControllerLease>());
  const lease = useSyncExternalStore(box.subscribe, box.get, box.get);

  const activeEnvId = input.enabled === false ? null : input.environmentId;
  const activeHostId = input.enabled === false ? null : input.hostId;
  const initialChatSupported = useEffectEvent(() => input.chatSupported);
  const initialWorkersSupported = useEffectEvent(() => input.workersSupported ?? false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acquires a refcounted owner family-chat controller bound to the pinned coordinator
  useEffect(() => {
    if (activeEnvId === null) {
      box.set(null);
      return;
    }
    const acquired = acquireFactory({
      registry,
      environmentId: activeEnvId,
      hostId: activeHostId,
      chatSupported: initialChatSupported(),
      workersSupported: initialWorkersSupported(),
    });
    const nextLease: OwnerControllerLease = {
      controller: acquired.controller,
      ...(acquired.setChatSupported ? { setChatSupported: acquired.setChatSupported } : {}),
      ...(acquired.setWorkersSupported
        ? { setWorkersSupported: acquired.setWorkersSupported }
        : {}),
    };
    box.set(nextLease);

    const onVisibility = () => {
      if (ownerWindow.document.visibilityState === "hidden") {
        void acquired.controller.flushReadReceipts();
      }
    };
    ownerWindow.document.addEventListener("visibilitychange", onVisibility);

    return () => {
      ownerWindow.document.removeEventListener("visibilitychange", onVisibility);
      acquired.release();
      if (box.get()?.controller === acquired.controller) box.set(null);
    };
  }, [acquireFactory, activeEnvId, activeHostId, box, ownerWindow, registry]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- propagates live coordinator capability transitions to the active owner transport
  useEffect(() => {
    lease?.setChatSupported?.(input.chatSupported);
  }, [input.chatSupported, lease]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- propagates live coordinator worker capability transitions to the active owner transport
  useEffect(() => {
    lease?.setWorkersSupported?.(input.workersSupported ?? false);
  }, [input.workersSupported, lease]);

  return lease?.controller ?? null;
}

export function saveDownloadedFamilyFile(
  file: DownloadedFamilyFile,
  fallbackName: string,
  ownerWindow: Window,
): void {
  const doc = ownerWindow.document;
  const copy = new Uint8Array(file.bytes.byteLength);
  copy.set(file.bytes);
  // Always use an inert download-only MIME type so the object URL cannot render active content.
  const blob = new Blob([copy], { type: "application/octet-stream" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = objectUrl;
  anchor.download = sanitizeFamilyDownloadFilename(file.filename ?? fallbackName);
  anchor.rel = "noopener noreferrer";
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  ownerWindow.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1_000);
}
