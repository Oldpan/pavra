import type { ResultCandidate } from "@t3tools/client-runtime/pavra/tracking";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraWorkOverview } from "@t3tools/contracts/pavraAssistant";
import type { PavraWorkResult } from "@t3tools/contracts/pavraWorkspace";

export type ResultFilterKind = "all" | "report" | "message" | "files";

export const RESULT_FILTER_KINDS = [
  "all",
  "report",
  "message",
  "files",
] as const satisfies readonly ResultFilterKind[];

function matchesResultFilter(kind: PavraWorkResult["kind"], filter: ResultFilterKind): boolean {
  switch (filter) {
    case "all":
      return true;
    case "report":
      return kind === "report";
    case "message":
      return kind === "message";
    case "files":
      return kind === "document" || kind === "image" || kind === "data";
  }
}

export function filterSavedResults(
  items: readonly PavraWorkResult[],
  filter: ResultFilterKind,
  goalId: string | null,
): readonly PavraWorkResult[] {
  return items.filter(
    (item) => matchesResultFilter(item.kind, filter) && (goalId === null || item.goalId === goalId),
  );
}

export function filterResultCandidates(
  items: readonly ResultCandidate[],
  filter: ResultFilterKind,
): readonly ResultCandidate[] {
  return items.filter((item) => matchesResultFilter(item.kind, filter));
}

export function pushReportCursor(
  stack: readonly (string | undefined)[],
  nextBeforeTaskId: string | null,
): readonly (string | undefined)[] {
  if (!nextBeforeTaskId) return stack;
  if (stack.includes(nextBeforeTaskId)) return stack;
  return [...stack, nextBeforeTaskId];
}

export function popReportCursor(
  stack: readonly (string | undefined)[],
): readonly (string | undefined)[] {
  if (stack.length <= 1) return stack;
  return stack.slice(0, -1);
}

export function matchingWorkOverview(
  overview: PavraWorkOverview | null | undefined,
  threadId: ThreadId,
): PavraWorkOverview | null {
  return overview && overview.threadId === threadId ? overview : null;
}
