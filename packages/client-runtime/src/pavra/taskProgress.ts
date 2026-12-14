import {
  isPavraPersonalThread,
  isPavraSideChat,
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
