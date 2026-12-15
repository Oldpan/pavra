import {
  isPavraPersonalThread,
  isPavraSideChat,
  type PavraTaskDetails,
  type PavraTaskStatus,
  type PavraTaskSummary,
  type ServerConfig,
} from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";

export function isPavraTaskProgressSupported(input: {
  readonly threadId: string;
  readonly serverConfig: Pick<ServerConfig, "pavraMachine" | "pavraAssistant"> | null | undefined;
}): boolean {
  const machine = input.serverConfig?.pavraMachine;
  if (!machine?.taskProgress) return false;
  return (
    machine.supervisorThreadId === input.threadId ||
    (machine.role === "coordinator" &&
      input.serverConfig?.pavraAssistant === true &&
      isPavraPersonalThread(input.threadId) &&
      (!isPavraSideChat(input.threadId) || machine.sideChatTasks === true))
  );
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
