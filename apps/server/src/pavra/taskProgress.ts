import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_HISTORY_MAX,
  type PavraTaskDelivery,
  type PavraTaskDetails,
  type PavraTaskHistoryEntry,
  PavraTaskPendingRequest,
  PavraTaskSummary,
  type PavraWorkerHandoffMode,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_ROUTINE_TEXT_MAX } from "@t3tools/contracts/pavraRoutines";
import * as Schema from "effect/Schema";
import { redactMemorySecrets } from "./memoryRedaction.ts";
import { type Inbox, type Outbox, terminal } from "./taskLedger.ts";

const MAX_RECENT_TERMINAL_TASKS = 8;
const MAX_TITLE_LENGTH = 120;

const failedRunStatuses = new Set<OrchestrationV2Run["status"]>([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const activeRunStatuses = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "queued",
  "starting",
  "running",
]);

export function summarizeTaskTitle(text: string): string {
  const line = text.trim().split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (!line) return "Pavra";
  if (line.length <= MAX_TITLE_LENGTH) return line;
  let end = MAX_TITLE_LENGTH - 1;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

function parseUpdatedAt(updatedAt: string | undefined): number | null {
  if (!updatedAt) return null;
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

export function compareTaskUpdatedAtNewestFirst(
  a: { readonly updatedAt?: string },
  b: { readonly updatedAt?: string },
): number {
  const aMs = parseUpdatedAt(a.updatedAt);
  const bMs = parseUpdatedAt(b.updatedAt);
  if (aMs === bMs) return 0;
  if (aMs === null) return 1;
  if (bMs === null) return -1;
  return bMs - aMs;
}

export function hasPersonalReport(row: Outbox): boolean {
  return terminal(row.status) && Boolean(row.result?.trim());
}

export function selectOwnedTasks<T extends Inbox | Outbox>(
  rows: readonly T[],
  caller: ThreadId,
  extraOwners?: ReadonlySet<ThreadId>,
): readonly T[] {
  // The ledger is append-only by task. Reverse before the stable sort to break ties
  // and keep v1 rows with no timestamp newest first.
  const owned = rows
    .filter((row) => {
      const owner = "assistant" in row ? row.assistant : row.supervisor;
      return owner === caller || (extraOwners !== undefined && extraOwners.has(owner));
    })
    .reverse();
  const active: T[] = [];
  const finished: T[] = [];
  for (const row of owned) {
    (terminal(row.status) ? finished : active).push(row);
  }
  return [
    ...active.sort(compareTaskUpdatedAtNewestFirst),
    ...finished.sort(compareTaskUpdatedAtNewestFirst).slice(0, MAX_RECENT_TERMINAL_TASKS),
  ];
}

function projectTaskHistory(
  history: readonly PavraTaskHistoryEntry[] | undefined,
): readonly PavraTaskHistoryEntry[] | undefined {
  if (!history?.length) return undefined;
  return history.slice(-PAVRA_TASK_HISTORY_MAX).map(({ status, at }) => ({ status, at }));
}

function projectTaskDeliveries(
  deliveries: readonly PavraTaskDelivery[] | undefined,
): readonly PavraTaskDelivery[] | undefined {
  if (!deliveries?.length) return undefined;
  return deliveries
    .slice(0, PAVRA_TASK_DELIVERIES_MAX)
    .map(({ id, name, mimeType, sizeBytes, sha256 }) => ({
      id,
      name,
      mimeType,
      sizeBytes,
      sha256,
    }));
}

export function projectPersonalSummary(
  row: Outbox,
  machineNames: ReadonlyMap<string, string>,
  unreachable: ReadonlySet<string>,
  handoffMode?: PavraWorkerHandoffMode,
  originChat?: { readonly id: ThreadId; readonly title: string },
  pendingRequest?: PavraTaskPendingRequest,
): PavraTaskSummary {
  const history = projectTaskHistory(row.history);
  const deliveryCount = row.deliveries?.length;
  return {
    id: row.id,
    machineId: row.machineId,
    machineName: machineNames.get(row.machineId) ?? null,
    title: summarizeTaskTitle(row.text),
    ...(hasPersonalReport(row) && row.result
      ? { reportPreview: summarizeTaskTitle(row.result) }
      : {}),
    status: row.status,
    updatedAt: row.updatedAt ?? null,
    unreachable: !terminal(row.status) && unreachable.has(row.id),
    ...(history ? { history } : {}),
    ...(deliveryCount ? { deliveryCount } : {}),
    ...(row.workerName !== undefined ? { workerName: row.workerName } : {}),
    ...(row.workerThreadId !== undefined ? { workerThreadId: row.workerThreadId } : {}),
    ...(row.workerKind !== undefined ? { workerKind: row.workerKind } : {}),
    ...(row.autonomy !== undefined && row.autonomy !== "approval-required"
      ? { autonomy: row.autonomy }
      : {}),
    ...(row.pendingAttention !== undefined && row.status === "waiting"
      ? { pendingAttention: row.pendingAttention }
      : {}),
    ...(pendingRequest !== undefined && row.status === "waiting" ? { pendingRequest } : {}),
    ...(handoffMode !== undefined ? { handoffMode } : {}),
    ...(originChat !== undefined
      ? {
          originChatId: originChat.id,
          originChatTitle: summarizeTaskTitle(redactMemorySecrets(originChat.title).text),
        }
      : {}),
  };
}

export function projectPersonalSummaries(
  rows: readonly Outbox[],
  caller: ThreadId,
  machineNames: ReadonlyMap<string, string>,
  unreachable: ReadonlySet<string>,
  handoffOptions?: {
    readonly defaultMode?: PavraWorkerHandoffMode;
    readonly perTask?: ReadonlyMap<string, PavraWorkerHandoffMode>;
  },
  sideChatTitles?: ReadonlyMap<ThreadId, string>,
  pendingRequests?: ReadonlyMap<string, PavraTaskPendingRequest>,
): readonly PavraTaskSummary[] {
  const extraOwners =
    sideChatTitles && sideChatTitles.size > 0 ? new Set(sideChatTitles.keys()) : undefined;
  const selected = selectOwnedTasks(rows, caller, extraOwners);
  // Compare the original text within the recent window, never the truncated
  // title. Scheduled runs must not generate recommendations about themselves.
  const seen = new Set<string>();
  const settled = selected.filter(
    (row) => row.assistant === caller && row.status === "completed" && !!row.updatedAt,
  );
  return selected.map((row) => {
    const effectiveHandoff = handoffOptions?.perTask?.get(row.id) ?? handoffOptions?.defaultMode;
    const originTitle = row.assistant !== caller ? sideChatTitles?.get(row.assistant) : undefined;
    const summary = projectPersonalSummary(
      row,
      machineNames,
      unreachable,
      effectiveHandoff && effectiveHandoff !== "immediate" ? effectiveHandoff : undefined,
      row.assistant !== caller
        ? { id: row.assistant, title: originTitle ?? "Side chat" }
        : undefined,
      pendingRequests?.get(row.id),
    );
    if (
      row.assistant !== caller ||
      !row.updatedAt ||
      row.status !== "completed" ||
      row.routine ||
      !summary.machineName ||
      row.text.length > PAVRA_ROUTINE_TEXT_MAX ||
      !row.text.trim()
    )
      return summary;
    const key = row.machineId + "\u0000" + row.text;
    if (seen.has(key)) return summary;
    seen.add(key);
    const matches = (other: Outbox) =>
      other.assistant === caller && other.machineId === row.machineId && other.text === row.text;
    if (
      selected.some((other) => other.routine && matches(other)) ||
      settled.filter(matches).length < 3
    )
      return summary;
    return { ...summary, recurringCandidate: true as const };
  });
}

export function projectSupervisorSummaries(
  rows: readonly Inbox[],
  caller: ThreadId,
  localMachine: { readonly id: string; readonly name: string },
): readonly PavraTaskSummary[] {
  return selectOwnedTasks(rows, caller).map((row) => {
    const history = projectTaskHistory(row.history);
    const deliveryCount = row.deliveries?.length;
    return {
      id: row.id,
      machineId: localMachine.id,
      machineName: localMachine.name,
      title: summarizeTaskTitle(row.text),
      status: row.status,
      updatedAt: row.updatedAt ?? null,
      unreachable: false,
      ...(history ? { history } : {}),
      ...(deliveryCount ? { deliveryCount } : {}),
    };
  });
}

export function projectPersonalDetails(
  task: Outbox,
  machineNames: ReadonlyMap<string, string>,
  localMachineId?: string,
  originChat?: { readonly id: ThreadId; readonly title: string },
  pendingRequest?: PavraTaskPendingRequest,
): PavraTaskDetails {
  const history = projectTaskHistory(task.history);
  const deliveries = projectTaskDeliveries(task.deliveries);
  const localWorkers =
    task.direct === true &&
    task.workerThreadId !== undefined &&
    localMachineId !== undefined &&
    task.machineId === localMachineId
      ? [
          {
            threadId: task.workerThreadId,
            title: summarizeTaskTitle(
              task.workerName ? `@${task.workerName} · ${task.text}` : task.text,
            ),
          },
        ]
      : [];
  return {
    id: task.id,
    machineId: task.machineId,
    machineName: machineNames.get(task.machineId) ?? null,
    status: task.status,
    updatedAt: task.updatedAt ?? null,
    ...(history ? { history } : {}),
    text: task.text,
    result: task.result ?? null,
    workers: localWorkers,
    ...(deliveries ? { deliveries } : {}),
    ...(task.workerName !== undefined ? { workerName: task.workerName } : {}),
    ...(task.workerThreadId !== undefined ? { workerThreadId: task.workerThreadId } : {}),
    ...(task.workerProjectId !== undefined ? { workerProjectId: task.workerProjectId } : {}),
    ...(task.workerKind !== undefined ? { workerKind: task.workerKind } : {}),
    ...(task.autonomy !== undefined && task.autonomy !== "approval-required"
      ? { autonomy: task.autonomy }
      : {}),
    ...(task.pendingAttention !== undefined && task.status === "waiting"
      ? { pendingAttention: task.pendingAttention }
      : {}),
    ...(pendingRequest !== undefined && task.status === "waiting" ? { pendingRequest } : {}),
    ...(originChat !== undefined
      ? {
          originChatId: originChat.id,
          originChatTitle: summarizeTaskTitle(redactMemorySecrets(originChat.title).text),
        }
      : {}),
  };
}

export function projectSupervisorDetails(
  task: Inbox,
  localMachine: { readonly id: string; readonly name: string },
  workers: PavraTaskDetails["workers"],
): PavraTaskDetails {
  const history = projectTaskHistory(task.history);
  const deliveries = projectTaskDeliveries(task.deliveries);
  return {
    id: task.id,
    machineName: localMachine.name,
    status: task.status,
    updatedAt: task.updatedAt ?? null,
    ...(history ? { history } : {}),
    text: task.text,
    result: task.result ?? null,
    workers,
    ...(deliveries ? { deliveries } : {}),
  };
}

export const sameTaskSummaries = Schema.toEquivalence(Schema.Array(PavraTaskSummary));
export const samePendingRequest = Schema.toEquivalence(Schema.UndefinedOr(PavraTaskPendingRequest));

export function resolveSupervisorIdleStatus(
  task: Pick<Inbox, "status" | "workers">,
  runs: readonly Pick<OrchestrationV2Run, "ordinal" | "status">[],
): "failed" | "waiting" | "working" | null {
  if (runs.length === 0) return null;
  if (runs.some((run) => run.status === "waiting")) {
    return task.status === "waiting" ? null : "waiting";
  }
  if (runs.some((run) => activeRunStatuses.has(run.status))) {
    if (task.workers.length > 0 || task.status === "waiting") {
      return task.status === "working" ? null : "working";
    }
    return null;
  }
  let latest = runs[0]!;
  for (let index = 1; index < runs.length; index += 1) {
    const candidate = runs[index]!;
    if (candidate.ordinal >= latest.ordinal) latest = candidate;
  }
  if (failedRunStatuses.has(latest.status)) return "failed";
  if (latest.status === "completed") {
    return task.status === "waiting" ? null : "waiting";
  }
  return null;
}
