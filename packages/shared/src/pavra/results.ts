import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PavraWorkResult } from "@t3tools/contracts/pavraWorkspace";

// The picker and the server agree on which settled messages can be referenced.
export function isLocalWorkspaceMessage(
  row: OrchestrationV2ProjectedTurnItem | undefined,
  threadId: string,
) {
  if (
    row?.visibility !== "local" ||
    row.sourceThreadId !== threadId ||
    row.item.threadId !== threadId
  )
    return false;
  const { item } = row;
  if (item.type === "assistant_message")
    return (
      item.status === "completed" &&
      !item.streaming &&
      item.phase !== "commentary" &&
      item.phase !== "partial_answer"
    );
  return (
    item.type === "user_message" &&
    item.status !== "cancelled" &&
    !item.senderThreadId &&
    !item.scheduledTaskId &&
    !item.idleCompaction &&
    !item.workflowScript
  );
}

function excerpt(text: string, max: number) {
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length <= max) return value;
  return (
    value
      .slice(0, max - 1)
      .replace(/[\ud800-\udbff]$/, "")
      .trimEnd() + "…"
  );
}

export function resultText(text: string, title?: string) {
  const body = text.trim();
  const firstLine = body.split(/\r?\n/, 1)[0] || body;
  const first = title?.trim() || firstLine;
  const heading = excerpt(first, 120);
  // A reply's first line doubles as its title. Keep only the remaining text below it.
  const preview = first.length <= 120 && first === firstLine ? body.slice(first.length) : body;
  return { title: heading, preview: excerpt(preview, 280) };
}

// Treat the name exclusively as display metadata. Never use it as a filesystem path.
export function resultFile(
  attachment: ChatAttachment,
): Pick<PavraWorkResult, "title" | "preview" | "kind" | "attachmentId"> {
  const name = attachment.name.split(/[\\/]/).at(-1)?.trim() || attachment.mimeType;
  const kind =
    attachment.type === "image" || attachment.mimeType.startsWith("image/")
      ? "image"
      : /\.(?:csv|tsv|json|jsonl|xlsx?|ods|parquet|ndjson|xml|ya?ml)$/i.test(name) ||
          /^(?:text\/(?:csv|tab-separated-values)|application\/(?:json|vnd\.ms-excel))$/i.test(
            attachment.mimeType,
          )
        ? "data"
        : "document";
  return {
    attachmentId: attachment.id,
    kind,
    title: excerpt(name, 120),
    preview: attachment.mimeType,
  };
}
