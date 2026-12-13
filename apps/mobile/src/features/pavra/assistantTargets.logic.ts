import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  isPavraSideChat,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type EnvironmentId,
  type PavraAssistantRequest,
  type PavraAssistantSnapshot,
  type ServerConfig,
} from "@t3tools/contracts";

export type PavraAgentRole = "personal" | "supervisor";

export interface MobilePavraEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: Pick<ServerConfig, "pavraAssistant" | "pavraMachine"> | null;
}

export interface MobilePavraPersonalTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly role: "coordinator" | "standalone";
}

export interface MobilePavraSupervisorTarget {
  readonly environmentId: EnvironmentId;
  readonly machineName: string;
  readonly machineRole: "coordinator" | "member";
  readonly supervisorThreadId: ThreadId;
  readonly connected: boolean;
}

export interface MobilePavraThreadMemoryTarget {
  readonly role: PavraAgentRole;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
}

export interface ResolvedMobilePavraTargets {
  readonly mode: "bound" | "standalone";
  readonly personalTargets: ReadonlyArray<MobilePavraPersonalTarget>;
  readonly coordinatorOffline: boolean;
  readonly offlineCoordinatorName: string | null;
  readonly visibleSupervisors: ReadonlyArray<MobilePavraSupervisorTarget>;
}

export function resolveMobilePavraTargets(input: {
  readonly environments: ReadonlyArray<MobilePavraEnvironmentCandidate>;
  readonly selectedEnvironmentId: EnvironmentId | null;
}): ResolvedMobilePavraTargets {
  const boundEntries = input.environments.filter(
    (entry) => entry.serverConfig?.pavraMachine !== undefined,
  );

  if (boundEntries.length > 0) {
    const coordinatorSupervisors: Array<MobilePavraSupervisorTarget> = [];
    const memberSupervisors: Array<MobilePavraSupervisorTarget> = [];
    const coordinators: Array<MobilePavraPersonalTarget> = [];
    let offlineCoordinatorName: string | null = null;

    for (const entry of boundEntries) {
      const machine = entry.serverConfig?.pavraMachine;
      if (!machine) continue;
      const connected = canCreateProjectInEnvironment(entry.connection.phase);
      const supervisor: MobilePavraSupervisorTarget = {
        environmentId: entry.environmentId,
        machineName: machine.name,
        machineRole: machine.role,
        supervisorThreadId: machine.supervisorThreadId,
        connected,
      };
      if (machine.role === "coordinator") {
        coordinatorSupervisors.push(supervisor);
        if (connected && entry.serverConfig?.pavraAssistant === true) {
          coordinators.push({
            environmentId: entry.environmentId,
            label: machine.name,
            role: "coordinator",
          });
        } else if (offlineCoordinatorName === null) {
          offlineCoordinatorName = machine.name;
        }
      } else {
        memberSupervisors.push(supervisor);
      }
    }

    const supervisors = [...coordinatorSupervisors, ...memberSupervisors];
    const selectedSupervisor =
      input.selectedEnvironmentId !== null
        ? supervisors.find((entry) => entry.environmentId === input.selectedEnvironmentId)
        : undefined;

    return {
      mode: "bound",
      // Global personal assistant stays pinned to bound coordinator(s) regardless of machine filter.
      personalTargets: coordinators,
      coordinatorOffline: coordinators.length === 0,
      offlineCoordinatorName: coordinators.length === 0 ? offlineCoordinatorName : null,
      visibleSupervisors: selectedSupervisor ? [selectedSupervisor] : supervisors,
    };
  }

  const standaloneTargets: Array<MobilePavraPersonalTarget> = input.environments
    .filter(
      (entry) =>
        (input.selectedEnvironmentId === null ||
          input.selectedEnvironmentId === entry.environmentId) &&
        entry.serverConfig?.pavraAssistant === true &&
        canCreateProjectInEnvironment(entry.connection.phase),
    )
    .map((entry) => ({
      environmentId: entry.environmentId,
      label: entry.label,
      role: "standalone",
    }));

  return {
    mode: "standalone",
    personalTargets: standaloneTargets,
    coordinatorOffline: false,
    offlineCoordinatorName: null,
    visibleSupervisors: [],
  };
}

export function resolveMobileThreadMemoryTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly serverConfig:
    | (Pick<ServerConfig, "pavraAssistant" | "pavraMachine"> & {
        readonly environment: Pick<ServerConfig["environment"], "label">;
      })
    | null;
}): MobilePavraThreadMemoryTarget | null {
  const { environmentId, threadId, serverConfig } = input;
  if (!serverConfig) return null;
  if (serverConfig.pavraMachine && threadId === serverConfig.pavraMachine.supervisorThreadId) {
    return {
      role: "supervisor",
      environmentId,
      threadId: ThreadId.make(threadId),
      label: serverConfig.pavraMachine.name,
    };
  }
  if (
    serverConfig.pavraAssistant &&
    threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX) &&
    !isPavraSideChat(threadId)
  ) {
    return {
      role: "personal",
      environmentId,
      threadId: ThreadId.make(threadId),
      label: serverConfig.pavraMachine?.name ?? serverConfig.environment.label,
    };
  }
  return null;
}

export function buildPersonalOpenRequest(initialTitle: string): PavraAssistantRequest {
  return { action: "open", role: "personal", initialTitle };
}

export function buildSupervisorOpenRequest(): PavraAssistantRequest {
  return { action: "open", role: "supervisor" };
}

export function buildMemoryReadRequest(role: PavraAgentRole): PavraAssistantRequest {
  return { action: "read", role };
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
    : threadId.startsWith(PAVRA_ASSISTANT_THREAD_PREFIX);
}

export function doesMemorySnapshotMatchTarget(input: {
  readonly role: PavraAgentRole;
  readonly snapshot: Pick<PavraAssistantSnapshot, "id" | "threadId">;
  readonly expectedThreadId: ThreadId;
  readonly expectedId?: string;
}): boolean {
  if (!isExpectedRoleThread(input.role, input.snapshot.threadId)) return false;
  if (input.snapshot.threadId !== input.expectedThreadId) return false;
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
