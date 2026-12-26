import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  isPavraPersonalThread,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
} from "@t3tools/contracts/pavraAssistant";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import type { ServerConfig } from "@t3tools/contracts/server";

export type PavraAgentRole = "personal" | "supervisor";

type PavraTargetServerConfig = Pick<
  ServerConfig,
  "pavraAssistant" | "pavraHost" | "pavraNode" | "pavraMachine"
>;

export interface PavraEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: PavraTargetServerConfig | null;
}

export interface PavraPersonalTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly role: "coordinator" | "standalone";
}

export interface ResolvedPavraTargets {
  readonly mode: "bound" | "standalone";
  readonly personalTarget: PavraPersonalTarget | null;
  readonly personalTargets: ReadonlyArray<PavraPersonalTarget>;
  readonly coordinatorOffline: boolean;
  readonly offlineCoordinatorName: string | null;
  readonly activePersonalRoute: ScopedThreadRef | null;
}

export interface ResolvePavraTargetsInput {
  readonly environments: ReadonlyArray<PavraEnvironmentCandidate>;
  readonly route: ScopedThreadRef | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly requestedEnvironmentId?: EnvironmentId;
  readonly selectedEnvironmentId: EnvironmentId | null;
}

function resolveCoordinatorHost(
  config: PavraTargetServerConfig | null,
): { readonly name: string } | null {
  if (!config) return null;
  if (config.pavraHost !== undefined) return config.pavraHost;
  if (config.pavraMachine?.role === "coordinator") return config.pavraMachine;
  return null;
}

function isBoundMemberNode(config: PavraTargetServerConfig | null): boolean {
  if (!config || config.pavraHost !== undefined) return false;
  return config.pavraNode !== undefined || config.pavraMachine?.role === "member";
}

export function resolvePavraTargets(input: ResolvePavraTargetsInput): ResolvedPavraTargets {
  const activePersonalRoute =
    input.route?.threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX) &&
    !isPavraSideChat(input.route.threadId)
      ? input.route
      : null;
  const activePersonalEnvironmentId =
    input.route && isPavraPersonalThread(input.route.threadId) ? input.route.environmentId : null;

  const boundEntries = input.environments.filter(
    (entry) =>
      resolveCoordinatorHost(entry.serverConfig) !== null || isBoundMemberNode(entry.serverConfig),
  );

  if (boundEntries.length > 0) {
    const allCoordinators: Array<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly ready: boolean;
    }> = [];
    const connectedCoordinators: Array<PavraPersonalTarget> = [];
    let firstOfflineCoordinatorName: string | null = null;

    for (const entry of boundEntries) {
      const connected = canCreateProjectInEnvironment(entry.connection.phase);
      const host = resolveCoordinatorHost(entry.serverConfig);
      if (host !== null) {
        const ready = connected && entry.serverConfig?.pavraAssistant === true;
        allCoordinators.push({ environmentId: entry.environmentId, label: host.name, ready });
        if (ready) {
          connectedCoordinators.push({
            environmentId: entry.environmentId,
            label: host.name,
            role: "coordinator",
          });
        } else if (firstOfflineCoordinatorName === null) {
          firstOfflineCoordinatorName = host.name;
        }
      }
    }

    // A bound topology always prefers its unique coordinator and never falls back to another host.
    let personalTarget: PavraPersonalTarget | null = null;
    let coordinatorOffline = connectedCoordinators.length === 0;
    let offlineCoordinatorName: string | null = coordinatorOffline
      ? firstOfflineCoordinatorName
      : null;

    if (allCoordinators.length === 1) {
      personalTarget = connectedCoordinators[0] ?? null;
    } else if (allCoordinators.length > 1) {
      const coordinatorIds = new Set(allCoordinators.map((entry) => entry.environmentId));
      const selectedCoordinatorId =
        input.selectedEnvironmentId !== null && coordinatorIds.has(input.selectedEnvironmentId)
          ? input.selectedEnvironmentId
          : null;
      const activeCoordinatorId =
        activePersonalEnvironmentId !== null && coordinatorIds.has(activePersonalEnvironmentId)
          ? activePersonalEnvironmentId
          : null;
      const requested =
        input.requestedEnvironmentId ??
        selectedCoordinatorId ??
        activeCoordinatorId ??
        input.primaryEnvironmentId;
      personalTarget =
        connectedCoordinators.find((entry) => entry.environmentId === requested) ?? null;
      const requestedOffline =
        allCoordinators.find((entry) => !entry.ready && entry.environmentId === requested) ?? null;
      coordinatorOffline = connectedCoordinators.length === 0 || requestedOffline !== null;
      offlineCoordinatorName =
        connectedCoordinators.length === 0
          ? (requestedOffline?.label ?? firstOfflineCoordinatorName)
          : (requestedOffline?.label ?? null);
    }

    return {
      mode: "bound",
      personalTarget,
      personalTargets: connectedCoordinators,
      coordinatorOffline,
      offlineCoordinatorName,
      activePersonalRoute,
    };
  }

  const standaloneTargets: Array<PavraPersonalTarget> = input.environments
    .filter(
      (entry) =>
        entry.serverConfig?.pavraAssistant === true &&
        canCreateProjectInEnvironment(entry.connection.phase),
    )
    .map((entry) => ({
      environmentId: entry.environmentId,
      label: entry.label,
      role: "standalone",
    }));

  // Never silently redirect a memory edit to another machine when the selected one disconnects.
  const requested =
    input.requestedEnvironmentId ??
    input.selectedEnvironmentId ??
    activePersonalEnvironmentId ??
    input.primaryEnvironmentId;
  const personalTarget =
    requested == null && standaloneTargets.length === 1
      ? (standaloneTargets[0] ?? null)
      : (standaloneTargets.find((entry) => entry.environmentId === requested) ?? null);

  return {
    mode: "standalone",
    personalTarget,
    personalTargets: standaloneTargets,
    coordinatorOffline: false,
    offlineCoordinatorName: null,
    activePersonalRoute,
  };
}

export function buildPersonalOpenRequest(initialTitle: string): PavraAssistantRequest {
  return { action: "open", role: "personal", initialTitle };
}

export function buildPersonalMemoryLoadRequest(input: {
  readonly targetEnvironmentId: EnvironmentId;
  readonly activePersonalRoute: ScopedThreadRef | null;
  readonly initialTitle: string;
}): {
  readonly request: PavraAssistantRequest;
  readonly expectedThreadId: ThreadId | null;
} {
  if (
    input.activePersonalRoute !== null &&
    input.activePersonalRoute.environmentId === input.targetEnvironmentId
  ) {
    return {
      request: { action: "read", role: "personal" },
      expectedThreadId: input.activePersonalRoute.threadId,
    };
  }
  return {
    request: { action: "open", role: "personal", initialTitle: input.initialTitle },
    expectedThreadId: null,
  };
}

export function buildMemorySaveRequest(input: {
  readonly role: PavraAgentRole;
  readonly snapshot: Pick<PavraAssistantSnapshot, "id" | "revision">;
  readonly content: string;
}): PavraAssistantRequest {
  return {
    action: "save",
    role: input.role,
    id: input.snapshot.id,
    revision: input.snapshot.revision,
    content: input.content,
  };
}

export function isExpectedRoleThread(role: PavraAgentRole, threadId: ThreadId): boolean {
  return role === "supervisor"
    ? threadId.startsWith(PAVRA_SUPERVISOR_THREAD_PREFIX)
    : threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX) && !isPavraSideChat(threadId);
}

export function doesMemorySnapshotMatchTarget(input: {
  readonly role: PavraAgentRole;
  readonly snapshot: Pick<PavraAssistantSnapshot, "id" | "threadId">;
  readonly expectedThreadId: ThreadId | null;
  readonly expectedId?: string;
}): boolean {
  if (!isExpectedRoleThread(input.role, input.snapshot.threadId)) return false;
  if (input.expectedThreadId !== null && input.snapshot.threadId !== input.expectedThreadId) {
    return false;
  }
  if (input.expectedId !== undefined && input.snapshot.id !== input.expectedId) return false;
  return true;
}

export type MemorySaveOutcome =
  | { readonly kind: "saved" }
  | { readonly kind: "conflict"; readonly latest: PavraAssistantSnapshot }
  | { readonly kind: "mismatch" };

export function classifyMemorySaveResult(input: {
  readonly role: PavraAgentRole;
  readonly expectedThreadId: ThreadId;
  readonly expectedId: string;
  readonly result: PavraAssistantSnapshot;
}): MemorySaveOutcome {
  if (
    !doesMemorySnapshotMatchTarget({
      role: input.role,
      snapshot: input.result,
      expectedThreadId: input.expectedThreadId,
      expectedId: input.expectedId,
    })
  ) {
    return { kind: "mismatch" };
  }
  return input.result.conflict ? { kind: "conflict", latest: input.result } : { kind: "saved" };
}
