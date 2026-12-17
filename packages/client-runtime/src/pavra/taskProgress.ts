import {
  isPavraAgentThread,
  isPavraPersonalThread,
  isPavraSideChat,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type EnvironmentId,
  type PavraTaskDetails,
  type PavraTaskStatus,
  type PavraTaskSummary,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom, type AsyncResult } from "effect/reactivity";
import { sameData } from "../state/sameData.ts";
import {
  isPavraHexId,
  pavraHostIdFromUrl,
  readTaskDetailsMachineId,
  resolveTaskMachineId,
  savedPavraHostIds,
  type DeliveryEnvironmentCandidate,
} from "./deliveryRoute.ts";

// An old coordinator can still advertise its retired supervisor. A thread ID
// alone isn't sufficient to identify a member, including on restored routes.
export function isPavraMemberSupervisor(
  threadId: string | undefined,
  config: Pick<ServerConfig, "pavraHost" | "pavraMachine"> | null | undefined,
) {
  return (
    !!threadId &&
    threadId.startsWith(PAVRA_SUPERVISOR_THREAD_PREFIX) &&
    !config?.pavraHost &&
    config?.pavraMachine?.role === "member" &&
    config.pavraMachine.supervisorThreadId === threadId
  );
}

export function isPavraTaskProgressSupported(input: {
  readonly threadId: string;
  readonly serverConfig:
    | Pick<ServerConfig, "pavraAssistant" | "pavraHost" | "pavraMachine">
    | null
    | undefined;
}): boolean {
  const config = input.serverConfig;
  if (!config) return false;
  const host =
    config.pavraHost ?? (config.pavraMachine?.role === "coordinator" ? config.pavraMachine : null);
  if (host) {
    return (
      host.taskProgress === true &&
      config.pavraAssistant === true &&
      isPavraPersonalThread(input.threadId) &&
      (!isPavraSideChat(input.threadId) || host.sideChatTasks === true)
    );
  }
  return (
    config.pavraMachine?.taskProgress === true && isPavraMemberSupervisor(input.threadId, config)
  );
}

export interface PavraTaskWorkerLink {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}

type TaskDetailsLookup = Pick<PavraTaskSummary, "id" | "status" | "updatedAt"> | string;

type TaskWorkerLookup =
  | (Pick<PavraTaskSummary, "id" | "status" | "updatedAt" | "machineId"> & {
      readonly machineName?: PavraTaskSummary["machineName"] | undefined;
    })
  | string;

type WorkerEnvironment = Pick<DeliveryEnvironmentCandidate, "entry" | "connection"> & {
  readonly serverConfig: Pick<
    ServerConfig,
    "pavraAssistant" | "pavraHost" | "pavraMachine" | "pavraMemberId"
  > | null;
};

type OnlineWorkerEnvironment = WorkerEnvironment & {
  readonly serverConfig: NonNullable<WorkerEnvironment["serverConfig"]>;
};

function isEnvironmentOnline(
  environment: WorkerEnvironment,
): environment is OnlineWorkerEnvironment {
  return (
    environment.entry.enabled &&
    environment.entry.unsupportedReason === undefined &&
    environment.connection.phase === "connected" &&
    environment.connection.awaitingApproval !== true &&
    environment.serverConfig !== null
  );
}

function inspectEnvironmentIdentity(
  environment: Pick<WorkerEnvironment, "entry" | "serverConfig">,
) {
  const config = environment.serverConfig;
  const rawIds = [config?.pavraHost?.id, config?.pavraMachine?.id, config?.pavraMemberId];
  const malformed = rawIds.some((id) => id !== undefined && !isPavraHexId(id));
  const ids = new Set<string>(savedPavraHostIds(environment.entry));
  for (const id of [
    ...rawIds,
    pavraHostIdFromUrl(config?.pavraHost?.relayOrigin),
    pavraHostIdFromUrl(config?.pavraMachine?.relayOrigin),
  ]) {
    if (isPavraHexId(id)) ids.add(id);
  }
  const consistent = !malformed && ids.size <= 1;
  const [id = null] = ids;
  return { ids, id: consistent ? id : null, consistent };
}

function resolveMemberSupervisorTarget(
  environments: ReadonlyMap<EnvironmentId, WorkerEnvironment>,
  host: EnvironmentId,
  machineId: string,
): ScopedThreadRef | null {
  let match: ScopedThreadRef | null = null;
  for (const [environmentId, environment] of environments) {
    if (environmentId === host) continue;
    const identity = inspectEnvironmentIdentity(environment);
    if (!identity.ids.has(machineId)) continue;
    if (match !== null || !identity.consistent || !isEnvironmentOnline(environment)) return null;
    const config = environment.serverConfig;
    const machine = config.pavraMachine;
    if (
      config.pavraAssistant === true ||
      machine?.id !== machineId ||
      machine.taskProgress !== true ||
      !isPavraMemberSupervisor(machine.supervisorThreadId, config)
    ) {
      return null;
    }
    match = { environmentId, threadId: machine.supervisorThreadId };
  }
  return match;
}

function isMissingMachineName(name: string | null | undefined): boolean {
  return name !== undefined && (!name || !name.trim());
}

function toWorkerLinks(
  environmentId: EnvironmentId,
  workers: PavraTaskDetails["workers"],
): readonly PavraTaskWorkerLink[] {
  const seen = new Set<ThreadId>();
  const links: PavraTaskWorkerLink[] = [];
  for (const worker of workers) {
    const trimmed = worker.threadId.trim();
    if (!trimmed || isPavraAgentThread(trimmed) || seen.has(worker.threadId)) continue;
    seen.add(worker.threadId);
    links.push({ environmentId, threadId: worker.threadId, title: worker.title });
  }
  return links;
}

export function createTaskWorkerLinksAtom(deps: {
  readonly presentations: Atom.Atom<ReadonlyMap<EnvironmentId, WorkerEnvironment>>;
  readonly canRead: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly details: (
    ref: ScopedThreadRef,
    task: TaskDetailsLookup,
  ) => Atom.Atom<AsyncResult.AsyncResult<PavraTaskDetails | null, unknown>>;
}): (
  ref: ScopedThreadRef,
  task: TaskWorkerLookup | null,
) => Atom.Atom<readonly PavraTaskWorkerLink[]> {
  const empty = Atom.make<readonly PavraTaskWorkerLink[]>([]);
  const links = Atom.family((key: string) => {
    const [environmentId, threadId, sourceLookup, summaryMachineId, machineRemoved] = JSON.parse(
      key,
    ) as [EnvironmentId, ThreadId, TaskDetailsLookup, string | null, boolean];
    const ref: ScopedThreadRef = { environmentId, threadId };
    const taskId = typeof sourceLookup === "string" ? sourceLookup : sourceLookup.id;
    return Atom.make((get): readonly PavraTaskWorkerLink[] => {
      const environments = get(deps.presentations);
      const sourceEnv = environments.get(environmentId);
      if (
        !sourceEnv ||
        !isEnvironmentOnline(sourceEnv) ||
        !isPavraTaskProgressSupported({ threadId, serverConfig: sourceEnv.serverConfig })
      ) {
        return [];
      }
      const isMember = isPavraMemberSupervisor(threadId, sourceEnv.serverConfig);
      const sourceIdentity = inspectEnvironmentIdentity(sourceEnv);
      const matchesSourceRole = (machineId: string | null) =>
        machineId === null ||
        (isMember
          ? sourceIdentity.id === null || machineId === sourceIdentity.id
          : machineId !== sourceIdentity.id);
      if (
        !sourceIdentity.consistent ||
        (isMember
          ? sourceEnv.serverConfig.pavraAssistant === true
          : sourceEnv.serverConfig.pavraMemberId !== undefined || machineRemoved) ||
        !matchesSourceRole(summaryMachineId)
      ) {
        return [];
      }

      const readDetails = (target: ScopedThreadRef, lookup: TaskDetailsLookup) => {
        if (!get(deps.canRead(target.environmentId))) return null;
        const result = get(deps.details(target, lookup));
        return result._tag === "Success" && !result.waiting && result.value?.id === taskId
          ? result.value
          : null;
      };

      const source = readDetails(ref, sourceLookup);
      if (!source) return [];
      const resolved = resolveTaskMachineId({
        summaryMachineId,
        detailsMachineId: readTaskDetailsMachineId(source),
      });
      if (!resolved.ok || !matchesSourceRole(resolved.machineId)) return [];
      if (isMember) return toWorkerLinks(environmentId, source.workers);

      if (isMissingMachineName(source.machineName) || resolved.machineId === null) return [];
      const target = resolveMemberSupervisorTarget(environments, environmentId, resolved.machineId);
      if (!target) return [];
      const memberLookup: TaskDetailsLookup =
        typeof sourceLookup !== "string"
          ? sourceLookup
          : source.status !== undefined
            ? { id: taskId, status: source.status, updatedAt: source.updatedAt ?? null }
            : taskId;
      const member = readDetails(target, memberLookup);
      // Member supervisor projections normally omit machineId; reject only an explicit contradiction.
      if (!member || (member.machineId !== undefined && member.machineId !== resolved.machineId)) {
        return [];
      }
      return toWorkerLinks(target.environmentId, member.workers);
    }).pipe(Atom.setIdleTTL(0), Atom.withEquality(sameData));
  });

  return ({ environmentId, threadId }: ScopedThreadRef, task: TaskWorkerLookup | null) => {
    if (task === null) return empty;
    if (typeof task === "string") {
      return isPavraHexId(task)
        ? links(JSON.stringify([environmentId, threadId, task, null, false]))
        : empty;
    }
    if (!isPavraHexId(task.id) || !isPavraHexId(task.machineId)) return empty;
    return links(
      JSON.stringify([
        environmentId,
        threadId,
        { id: task.id, status: task.status, updatedAt: task.updatedAt },
        task.machineId,
        isMissingMachineName(task.machineName),
      ]),
    );
  };
}

export type PavraTaskTone =
  | "working"
  | "pending"
  | "warning"
  | "completed"
  | "failed"
  | "cancelled";

export function pavraTaskStatusTone(status: PavraTaskStatus): PavraTaskTone {
  switch (status) {
    case "working":
      return "working";
    case "pending":
    case "received":
      return "pending";
    case "waiting":
    case "cancelling":
      return "warning";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

export function canCancelPavraTask(status: PavraTaskStatus) {
  return (
    status === "pending" || status === "received" || status === "working" || status === "waiting"
  );
}

// A live subscription stays "waiting" for the next update even after a successful snapshot.
export function canConfirmPavraTaskCancellation(
  progress: AsyncResult.AsyncResult<readonly PavraTaskSummary[], unknown>,
  taskId: string,
): boolean {
  return (
    progress._tag === "Success" &&
    progress.value.some((task) => task.id === taskId && canCancelPavraTask(task.status))
  );
}

// The subscription owns the current status and history. Links to older tasks outside
// its recent window have just an id and get their metadata from the details response.
export function resolveTaskSnapshot(
  source: PavraTaskSummary | string,
  details: PavraTaskDetails | null,
) {
  const task = typeof source === "string" ? null : source;
  const taskId = typeof source === "string" ? source : source.id;
  const hasMachineName = task !== null || details?.machineName !== undefined;
  const machineName = task ? task.machineName : (details?.machineName ?? null);
  const status = task?.status ?? details?.status ?? null;
  const updatedAt = task ? task.updatedAt : (details?.updatedAt ?? null);
  const rawHistory = task?.history ?? details?.history ?? [];
  const seen = new Map<string, number>();
  const history = rawHistory.map((entry) => {
    const base = `${entry.at}:${entry.status}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return {
      key: count === 0 ? base : `${base}#${count}`,
      status: entry.status,
      at: entry.at,
    };
  });
  return {
    taskId,
    machineName,
    hasMachineName,
    status,
    updatedAt,
    unreachable: task?.unreachable === true,
    history,
    waitingForMachine: status === "waiting",
  };
}
