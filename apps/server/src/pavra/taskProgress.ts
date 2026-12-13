import { type OrchestrationV2Run, PavraTaskSummary, type ThreadId } from "@t3tools/contracts";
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
  function newestFirst(a: T, b: T) {
    if (a.updatedAt === b.updatedAt) return 0;
    if (!a.updatedAt) return 1;
    if (!b.updatedAt) return -1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  }
  return [
    ...active.sort(newestFirst),
    ...finished.sort(newestFirst).slice(0, MAX_RECENT_TERMINAL_TASKS),
  ];
}

export function projectPersonalSummaries(
  rows: readonly Outbox[],
  caller: ThreadId,
  machineNames: ReadonlyMap<string, string>,
  unreachable: ReadonlySet<string>,
): readonly PavraTaskSummary[] {
  return selectOwnedTasks(rows, caller).map((row) => ({
    id: row.id,
    machineId: row.machineId,
    machineName: machineNames.get(row.machineId) ?? null,
    title: summarizeTaskTitle(row.text),
    ...(terminal(row.status) && row.result?.trim()
      ? { reportPreview: summarizeTaskTitle(row.result) }
      : {}),
    status: row.status,
    updatedAt: row.updatedAt ?? null,
    unreachable: !terminal(row.status) && unreachable.has(row.id),
  }));
}

export function projectSupervisorSummaries(
  rows: readonly Inbox[],
  caller: ThreadId,
  localMachine: { readonly id: string; readonly name: string },
): readonly PavraTaskSummary[] {
  return selectOwnedTasks(rows, caller).map((row) => ({
    id: row.id,
    machineId: localMachine.id,
    machineName: localMachine.name,
    title: summarizeTaskTitle(row.text),
    status: row.status,
    updatedAt: row.updatedAt ?? null,
    unreachable: false,
  }));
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
