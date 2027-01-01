import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isPavraAgentThread,
  isPavraPersonalThread,
  isPavraTaskSettled,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type PavraTaskDetails,
  type PavraTaskPendingRequest,
  type PavraTaskRespondAnswers,
  type PavraTaskStatus,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import { isPavraSideChat } from "@t3tools/contracts/pavraWorkspace";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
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

export function isPavraTaskApprovalsSupported(
  serverConfig:
    | Pick<ServerConfig, "pavraTaskApprovals" | "pavraHost" | "pavraNode">
    | null
    | undefined,
): boolean {
  if (!serverConfig) return false;
  return (
    serverConfig.pavraTaskApprovals === true ||
    serverConfig.pavraHost?.taskApprovals === true ||
    serverConfig.pavraNode?.taskApprovals === true
  );
}

export type PavraPendingInputDraft = Readonly<Record<string, readonly string[]>>;

export function togglePendingQuestionOption(
  draft: PavraPendingInputDraft,
  questionId: string,
  label: string,
  multiSelect: boolean,
): PavraPendingInputDraft {
  const current = draft[questionId] ?? [];
  if (multiSelect) {
    const next = current.includes(label)
      ? current.filter((item) => item !== label)
      : [...current, label];
    return { ...draft, [questionId]: next };
  }
  return { ...draft, [questionId]: [label] };
}

export function setPendingQuestionText(
  draft: PavraPendingInputDraft,
  questionId: string,
  text: string,
): PavraPendingInputDraft {
  return { ...draft, [questionId]: [text] };
}

export function canSubmitPendingInputInline(request: PavraTaskPendingRequest): boolean {
  return (
    request.attention === "input" &&
    request.inlineSubmitSupported !== false &&
    Array.isArray(request.questions) &&
    request.questions.length > 0
  );
}

export function buildPendingRequestAnswers(
  request: PavraTaskPendingRequest,
  draft: PavraPendingInputDraft,
  _fallbackText?: string,
): PavraTaskRespondAnswers | null {
  if (!canSubmitPendingInputInline(request)) {
    return null;
  }
  const questions = request.questions!;
  const answers: Record<string, string | readonly string[]> = {};
  for (const question of questions) {
    const values = (draft[question.id] ?? [])
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (values.length === 0) return null;
    answers[question.id] = question.multiSelect === true ? values : values[0]!;
  }
  return answers;
}

export function selectPrimaryPavraTask(
  tasks: readonly PavraTaskSummary[],
): PavraTaskSummary | undefined {
  return (
    tasks.find((task) => task.status === "waiting" && task.pendingRequest !== undefined) ??
    tasks.find((task) => !isPavraTaskSettled(task.status)) ??
    tasks[0]
  );
}

export interface PavraTaskWorkerLink {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly workerName?: string | undefined;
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
    "pavraAssistant" | "pavraHost" | "pavraNode" | "pavraMachine" | "pavraMemberId"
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
  const origins = [
    config?.pavraHost?.relayOrigin,
    config?.pavraNode?.relayOrigin,
    config?.pavraMachine?.relayOrigin,
  ];
  const rawIds = [
    config?.pavraHost?.id,
    config?.pavraNode?.id,
    config?.pavraMachine?.id,
    config?.pavraMemberId,
    ...origins.filter((url) => url !== undefined).map(pavraHostIdFromUrl),
  ];
  const ids = new Set<string>(savedPavraHostIds(environment.entry));
  for (const id of rawIds) {
    if (isPavraHexId(id)) ids.add(id);
  }
  const malformed = rawIds.some((id) => id !== undefined && !isPavraHexId(id));
  const consistent = !malformed && ids.size <= 1;
  const [id = null] = ids;
  return { ids, id: consistent ? id : null, consistent };
}

function resolveDirectMemberEnvironmentId(
  environments: ReadonlyMap<EnvironmentId, WorkerEnvironment>,
  host: EnvironmentId,
  machineId: string,
): EnvironmentId | null {
  let match: EnvironmentId | null = null;
  for (const [environmentId, environment] of environments) {
    if (environmentId === host) continue;
    const identity = inspectEnvironmentIdentity(environment);
    if (!identity.ids.has(machineId)) continue;
    if (match !== null || !identity.consistent || !isEnvironmentOnline(environment)) return null;
    const config = environment.serverConfig;
    if (config.pavraAssistant === true || config.pavraHost !== undefined) return null;
    const memberId = config.pavraNode?.id ?? config.pavraMachine?.id ?? config.pavraMemberId;
    if (memberId !== machineId) return null;
    match = environmentId;
  }
  return match;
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

const TASK_WORKER_REFRESH_INTERVAL_MS = 10_000;
const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

function isDeliveredActiveStatus(status: PavraTaskStatus | undefined): boolean {
  return status !== undefined && status !== "pending" && !isPavraTaskSettled(status);
}

function isTransientMemberTransportFailure(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        reason._tag === "Interrupt" ||
        (reason._tag === "Fail" &&
          (isEnvironmentRpcUnavailable(reason.error) ||
            (isRpcClientError(reason.error) && reason.error.reason._tag !== "RpcClientDefect"))),
    )
  );
}

type TaskDetailsResult = AsyncResult.AsyncResult<PavraTaskDetails | null, unknown>;
type TaskDetailsAtom = Atom.Atom<TaskDetailsResult>;

export function createTaskWorkerLinksAtom(deps: {
  readonly presentations: Atom.Atom<ReadonlyMap<EnvironmentId, WorkerEnvironment>>;
  readonly canRead: (id: EnvironmentId) => Atom.Atom<boolean>;
  readonly details: (ref: ScopedThreadRef, task: TaskDetailsLookup) => TaskDetailsAtom;
}): (
  ref: ScopedThreadRef,
  task: TaskWorkerLookup | null,
) => Atom.Atom<readonly PavraTaskWorkerLink[]> {
  const empty = Atom.make<readonly PavraTaskWorkerLink[]>([]);
  // Recheck only the current member task. The host can stay "working" while another
  // project thread starts. A pending refresh may keep the last confirmed value of this query.
  const refreshMember = Atom.family((details: TaskDetailsAtom) =>
    Atom.transform(details, (get): PavraTaskDetails | null => {
      const current = get(details);
      if (current.waiting) return Option.getOrNull(get.self<PavraTaskDetails | null>());
      // oxlint-disable-next-line effecttsgo/global-timers -- Mirrors Atom.withRefresh outside the Effect runtime.
      const timer = setTimeout(() => get.refresh(details), TASK_WORKER_REFRESH_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
      return current._tag === "Success" ? current.value : null;
    }).pipe(Atom.setIdleTTL(0)),
  );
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
      const coordinatorDirectWorkers = sourceEnv.serverConfig.pavraHost?.directWorkers === true;
      const matchesSourceRole = (machineId: string | null) =>
        machineId === null ||
        (isMember
          ? sourceIdentity.id === null || machineId === sourceIdentity.id
          : coordinatorDirectWorkers || machineId !== sourceIdentity.id);
      if (
        !sourceIdentity.consistent ||
        (isMember
          ? sourceEnv.serverConfig.pavraAssistant === true
          : sourceEnv.serverConfig.pavraMemberId !== undefined || machineRemoved) ||
        !matchesSourceRole(summaryMachineId)
      ) {
        return [];
      }

      if (!get(deps.canRead(ref.environmentId))) return [];
      const sourceResult = get(deps.details(ref, sourceLookup));
      const source =
        sourceResult._tag === "Success" &&
        !sourceResult.waiting &&
        sourceResult.value?.id === taskId
          ? sourceResult.value
          : null;
      if (!source) return [];
      const resolved = resolveTaskMachineId({
        summaryMachineId,
        detailsMachineId: readTaskDetailsMachineId(source),
      });
      if (!resolved.ok || !matchesSourceRole(resolved.machineId)) return [];
      if (isMember) return toWorkerLinks(environmentId, source.workers);

      if (isMissingMachineName(source.machineName) || resolved.machineId === null) return [];

      // 2-tier direct named child worker: link straight to the native worker thread on either
      // the coordinator itself or the paired remote member without querying a supervisor.
      if (source.workerThreadId !== undefined) {
        const directTitle =
          source.workers[0]?.title ??
          source.text.trim().split(/\r?\n/)[0]?.slice(0, 120) ??
          (source.workerName ? `@${source.workerName}` : "Worker");
        if (resolved.machineId === sourceIdentity.id) {
          if (isPavraAgentThread(source.workerThreadId)) return [];
          return [
            {
              environmentId,
              threadId: source.workerThreadId,
              title: directTitle,
              ...(source.workerName !== undefined ? { workerName: source.workerName } : {}),
            },
          ];
        }
        const memberEnvId = resolveDirectMemberEnvironmentId(
          environments,
          environmentId,
          resolved.machineId,
        );
        if (
          !memberEnvId ||
          !get(deps.canRead(memberEnvId)) ||
          isPavraAgentThread(source.workerThreadId)
        ) {
          return [];
        }
        return [
          {
            environmentId: memberEnvId,
            threadId: source.workerThreadId,
            title: directTitle,
            ...(source.workerName !== undefined ? { workerName: source.workerName } : {}),
          },
        ];
      }

      if (resolved.machineId === sourceIdentity.id) return [];
      const summaryStatus = typeof sourceLookup === "string" ? undefined : sourceLookup.status;
      const status = source.status ?? summaryStatus;
      // A cancellation after handoff passes through "cancelling". Older reports can omit history.
      if (
        status === "pending" ||
        (status === "cancelled" &&
          source.history?.length === 2 &&
          source.history[0]?.status === "pending" &&
          source.history[1]?.status === "cancelled")
      )
        return [];
      const sourceCanRefresh =
        !(summaryStatus !== undefined && isPavraTaskSettled(summaryStatus)) &&
        !(source.status !== undefined && isPavraTaskSettled(source.status)) &&
        isDeliveredActiveStatus(status);
      const target = resolveMemberSupervisorTarget(environments, environmentId, resolved.machineId);
      if (!target) return [];
      const memberLookup: TaskDetailsLookup =
        typeof sourceLookup !== "string"
          ? sourceLookup
          : source.status !== undefined
            ? { id: taskId, status: source.status, updatedAt: source.updatedAt ?? null }
            : taskId;
      if (!get(deps.canRead(target.environmentId))) return [];
      const memberAtom = deps.details(target, memberLookup);
      const memberResult = get(memberAtom);
      if (memberResult._tag === "Failure") {
        if (sourceCanRefresh && isTransientMemberTransportFailure(memberResult.cause)) {
          get(refreshMember(memberAtom));
        }
        return [];
      }

      const member =
        memberResult._tag === "Success" && memberResult.value?.id === taskId
          ? memberResult.value
          : null;
      // Member supervisor projections normally omit machineId; reject only an explicit contradiction.
      if (
        !member ||
        member.text !== source.text ||
        (member.machineId !== undefined && member.machineId !== resolved.machineId)
      ) {
        return [];
      }
      const confirmed =
        sourceCanRefresh && (member.status === undefined || isDeliveredActiveStatus(member.status))
          ? get(refreshMember(memberAtom))
          : null;
      if (memberResult.waiting && confirmed !== member) return [];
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
  const pendingRequest =
    status === "waiting" ? (task?.pendingRequest ?? details?.pendingRequest) : undefined;
  return {
    taskId,
    machineName,
    hasMachineName,
    status,
    updatedAt,
    unreachable: task?.unreachable === true,
    history,
    waitingForMachine: status === "waiting",
    ...(pendingRequest !== undefined ? { pendingRequest } : {}),
  };
}
