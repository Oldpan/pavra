import {
  PAVRA_TASK_HISTORY_MAX,
  type OrchestrationV2Run,
  type PavraTaskDetails,
  type PavraTaskHistoryEntry,
  PavraTaskSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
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
): readonly T[] {
  // The ledger is append-only by task. Reverse before the stable sort to break ties
  // and keep v1 rows with no timestamp newest first.
  const owned = rows
    .filter((row) => ("assistant" in row ? row.assistant : row.supervisor) === caller)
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

export function projectPersonalSummary(
  row: Outbox,
  machineNames: ReadonlyMap<string, string>,
  unreachable: ReadonlySet<string>,
): PavraTaskSummary {
  const history = projectTaskHistory(row.history);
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
  };
}

export function projectPersonalSummaries(
  rows: readonly Outbox[],
  caller: ThreadId,
  machineNames: ReadonlyMap<string, string>,
  unreachable: ReadonlySet<string>,
): readonly PavraTaskSummary[] {
  return selectOwnedTasks(rows, caller).map((row) =>
    projectPersonalSummary(row, machineNames, unreachable),
  );
}

export function projectSupervisorSummaries(
  rows: readonly Inbox[],
  caller: ThreadId,
  localMachine: { readonly id: string; readonly name: string },
): readonly PavraTaskSummary[] {
  return selectOwnedTasks(rows, caller).map((row) => {
    const history = projectTaskHistory(row.history);
    return {
      id: row.id,
      machineId: localMachine.id,
      machineName: localMachine.name,
      title: summarizeTaskTitle(row.text),
      status: row.status,
      updatedAt: row.updatedAt ?? null,
      unreachable: false,
      ...(history ? { history } : {}),
    };
  });
}

export function projectPersonalDetails(
  task: Outbox,
  machineNames: ReadonlyMap<string, string>,
): PavraTaskDetails {
  const history = projectTaskHistory(task.history);
  return {
    id: task.id,
    machineName: machineNames.get(task.machineId) ?? null,
    status: task.status,
    updatedAt: task.updatedAt ?? null,
    ...(history ? { history } : {}),
    text: task.text,
    result: task.result ?? null,
    workers: [],
  };
}

export function projectSupervisorDetails(
  task: Inbox,
  localMachine: { readonly id: string; readonly name: string },
  workers: PavraTaskDetails["workers"],
): PavraTaskDetails {
  const history = projectTaskHistory(task.history);
  return {
    id: task.id,
    machineName: localMachine.name,
    status: task.status,
    updatedAt: task.updatedAt ?? null,
    ...(history ? { history } : {}),
    text: task.text,
    result: task.result ?? null,
    workers,
  };
}

export const sameTaskSummaries = Schema.toEquivalence(Schema.Array(PavraTaskSummary));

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
