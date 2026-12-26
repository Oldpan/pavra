import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_RESULT_LIMIT,
  type PavraResultChange,
  PavraWorkResult,
  type PavraWorkResults,
} from "@t3tools/contracts/pavraWorkspace";
import { isLocalWorkspaceMessage, resultFile, resultText } from "@t3tools/shared/pavra/results";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { taskKey, type Outbox } from "./taskLedger.ts";
import { hasPersonalReport, summarizeTaskTitle } from "./taskProgress.ts";

type Save = Extract<PavraResultChange, { action: "saveResult" }>;
const limit = 512;
export const StoredResults = Schema.Array(
  Schema.Struct({ ...PavraWorkResult.fields, threadId: ThreadId }),
).check(Schema.isMaxLength(limit));
type StoredResults = typeof StoredResults.Type;

function resultId(
  threadId: ThreadId,
  { source, attachmentId }: Pick<PavraWorkResult, "source" | "attachmentId">,
) {
  return source.kind === "task"
    ? taskKey("report", threadId, source.taskId)
    : taskKey("message", threadId, source.messageId, attachmentId ?? "");
}

export function validResults(rows: StoredResults, goals: ReadonlySet<string>): boolean {
  const ids = new Set<string>();
  const counts = new Map<ThreadId, number>();
  for (const row of rows) {
    const n = (counts.get(row.threadId) ?? 0) + 1;
    if (
      n > PAVRA_RESULT_LIMIT ||
      ids.has(row.id) ||
      row.id !== resultId(row.threadId, row) ||
      (row.goalId !== null && !goals.has(row.goalId))
    )
      return false;
    if (row.source.kind === "message") {
      if (
        row.source.threadId !== row.threadId ||
        row.kind === "report" ||
        (row.kind === "message") !== (row.attachmentId === undefined)
      )
        return false;
    } else if (row.kind !== "report" || row.attachmentId !== undefined) return false;
    counts.set(row.threadId, n);
    ids.add(row.id);
  }
  return true;
}

export function projectResults(
  rows: StoredResults | undefined,
  threadId: ThreadId,
): PavraWorkResults {
  return {
    threadId,
    items: (rows ?? [])
      .filter((row) => row.threadId === threadId)
      .map(({ threadId: _owner, ...item }) => item),
  };
}

type ReadSource = {
  readonly message: (
    id: Extract<Save["source"], { kind: "message" }>["itemId"],
  ) => Effect.Effect<
    OrchestrationV2ProjectedTurnItem | undefined,
    OrchestrationDispatchCommandError
  >;
  readonly report: (taskId: string) => Effect.Effect<Outbox, OrchestrationDispatchCommandError>;
};
const unavailable = () =>
  new OrchestrationDispatchCommandError({
    message: "That result is unavailable in this conversation.",
  });

// The save request contains identifiers only. Do not trust a client for a
// transcript excerpt, file name, report text or thread membership.
const describe = Effect.fnUntraced(function* (threadId: ThreadId, change: Save, read: ReadSource) {
  const { source, attachmentId } = change;
  if (source.kind === "task") {
    if (attachmentId !== undefined) return yield* unavailable();
    const task = yield* read.report(source.taskId);
    if (
      task.id !== source.taskId ||
      task.assistant !== threadId ||
      !task.result ||
      !hasPersonalReport(task)
    )
      return yield* unavailable();
    return { kind: "report" as const, ...resultText(task.result, summarizeTaskTitle(task.text)) };
  }
  if (source.threadId !== threadId) return yield* unavailable();
  const row = yield* read.message(source.itemId);
  if (!row || row.sourceItemId !== source.itemId || !isLocalWorkspaceMessage(row, threadId))
    return yield* unavailable();
  const { item } = row;
  if (
    (item.type !== "assistant_message" && item.type !== "user_message") ||
    item.messageId !== source.messageId
  )
    return yield* unavailable();
  if (attachmentId !== undefined) {
    const attachment = item.attachments?.find((f) => f.id === attachmentId);
    if (!attachment) return yield* unavailable();
    return resultFile(attachment);
  }
  if (item.type !== "assistant_message" || !item.text.trim()) return yield* unavailable();
  return { kind: "message" as const, ...resultText(item.text) };
});

export const changeResults = Effect.fn("PavraAssistant.changeResults")(function* (
  rows: StoredResults,
  threadId: ThreadId,
  change: PavraResultChange,
  now: string,
  read: ReadSource,
) {
  if (change.action === "saveResult") {
    const metadata = yield* describe(threadId, change, read);
    const id = resultId(threadId, change);
    const existing = rows.find((row) => row.threadId === threadId && row.id === id);
    if (existing) {
      if (existing.goalId === change.goalId) return rows;
      return yield* new OrchestrationDispatchCommandError({
        message: "This result is already saved. Edit its goal instead.",
      });
    }
    if (
      rows.length >= limit ||
      rows.filter((row) => row.threadId === threadId).length >= PAVRA_RESULT_LIMIT
    )
      return yield* new OrchestrationDispatchCommandError({
        message: "Remove a saved result before adding another.",
      });
    return [
      { id, threadId, source: change.source, goalId: change.goalId, updatedAt: now, ...metadata },
      ...rows,
    ];
  }
  const found = rows.find((row) => row.threadId === threadId && row.id === change.id);
  if (!found) return yield* unavailable();
  if (change.action === "removeResult") return rows.filter((row) => row !== found);
  if (found.goalId === change.goalId) return rows;
  return [
    { ...found, goalId: change.goalId, updatedAt: now },
    ...rows.filter((row) => row !== found),
  ];
});
