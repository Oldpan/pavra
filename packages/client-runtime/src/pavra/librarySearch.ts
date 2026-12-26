import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { pavraNewsUrl } from "@t3tools/shared/pavra/news";
import type { PavraProactiveCopy } from "@t3tools/shared/pavra/proactiveCopy";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraSource } from "@t3tools/contracts/pavraWorkspace";
import { isSyntheticJournalMessageSource, resolveJournalItemPresentation } from "./briefing.ts";
import {
  clipped,
  sourceKey,
  visibleResults,
  workspaceHasChat,
  workspaceMatchesThread,
  type AssistantGoal,
  type AssistantMessage,
  type AssistantSession,
} from "./workspace.ts";

type Kind =
  | "chat"
  | "files"
  | "media"
  | "tasks"
  | "results"
  | "goals"
  | "spaces"
  | "sideChats"
  | "notes"
  | "shared"
  | "saved"
  | "feed"
  | "ideas";
type Target =
  | { readonly kind: "source"; readonly source: PavraSource }
  | { readonly kind: "goal"; readonly goal: AssistantGoal }
  | { readonly kind: "space"; readonly id: string }
  | { readonly kind: "chat"; readonly threadId: ThreadId }
  | { readonly kind: "news"; readonly url: string }
  | null;

export interface LibraryHit {
  readonly key: string;
  readonly kind: Kind;
  readonly title: string;
  readonly before: string;
  readonly match: string;
  readonly after: string;
  readonly updatedAt: string | null;
  readonly target: Target;
}
export interface LibrarySearchInput {
  readonly session: Pick<
    AssistantSession,
    "threadRef" | "workspace" | "journalSupported" | "tasksSupported"
  >;
  readonly messages: readonly AssistantMessage[];
  /** Only the task subscription for session.threadRef. */
  readonly tasks: readonly PavraTaskSummary[];
  /** Optional localized proactive copy for starter/onboarding items. */
  readonly pcopy?: PavraProactiveCopy;
}

function matchText(text: string, query: string, full: boolean) {
  const lengths: number[] = [];
  const offset = findThreadSearchOccurrences(text, query, lengths)[0];
  if (offset === undefined) return null;
  const end = offset + lengths[0]!;
  let start = full ? 0 : Math.max(0, offset - 42);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!)) start--;
  return {
    before: (start ? "…" : "") + text.slice(start, offset),
    match: text.slice(offset, end),
    after: full ? text.slice(end) : (text[end] === " " ? " " : "") + clipped(text.slice(end), 120),
  };
}

// Search only projections that are already available to the signed-in user.
// A saved excerpt never expands into the rest of its source chat or project.
export function searchLibrary(
  input: LibrarySearchInput,
  journal: PavraJournal | null,
  rawQuery: string,
) {
  const {
    session: {
      workspace,
      threadRef: { threadId },
      journalSupported,
    },
    messages,
    tasks,
  } = input;
  const query = rawQuery.trim();
  const hits: LibraryHit[] = [];
  if (!query || !workspaceMatchesThread(workspace, threadId)) return hits;
  const seen = new Set<string>();
  const add = (
    kind: Kind,
    id: string,
    title: string,
    body: string,
    updatedAt: string | null,
    target: Target,
  ) => {
    const key = kind + ":" + id;
    if (seen.has(key)) return;
    const text = (title && body ? title + " · " + body : title || body)
      .replace(/\s+/gu, " ")
      .trim();
    const snippet = matchText(text, query, target === null);
    if (!snippet) return;
    seen.add(key);
    hits.push({
      key,
      kind,
      title: snippet.before.startsWith("…") ? title : "",
      ...snippet,
      updatedAt,
      target,
    });
  };
  for (const result of visibleResults(input.session))
    add("results", result.id, result.title, result.preview, result.updatedAt, {
      kind: "source",
      source: result.source,
    });
  for (const goal of workspace.goals)
    add("goals", goal.id, goal.title, goal.detail, goal.updatedAt, { kind: "goal", goal });
  for (const space of workspace.spaces)
    add("spaces", space.id, space.title, "", space.updatedAt, { kind: "space", id: space.id });
  for (const chat of workspace.chats)
    if (!chat.archived)
      add("sideChats", chat.threadId, chat.title, "", chat.updatedAt, {
        kind: "chat",
        threadId: chat.threadId,
      });
  for (const entry of workspace.saved) {
    const source = entry.source;
    const accessible =
      source.kind === "message"
        ? workspaceHasChat(workspace, source.threadId)
        : tasks.some((task) => task.id === source.taskId);
    add(
      "saved",
      sourceKey(source),
      "",
      entry.text,
      entry.updatedAt,
      accessible ? { kind: "source", source } : null,
    );
  }
  for (const row of messages) {
    if (row.streaming || row.sourceThreadId !== threadId) continue;
    const target = {
      kind: "source",
      source: { kind: "message", threadId, messageId: row.id },
    } as const;
    add("chat", row.id, "", row.text, row.updatedAt, target);
    for (const file of row.attachments) {
      const media = /^(?:image|video|audio)\//u.test(file.mimeType);
      add(media ? "media" : "files", file.id, file.name, "", row.updatedAt, target);
    }
  }
  for (const task of tasks) {
    add(
      "tasks",
      task.id,
      task.title,
      [task.machineName, task.reportPreview].filter(Boolean).join(" · "),
      task.updatedAt,
      { kind: "source", source: { kind: "task", taskId: task.id } },
    );
  }
  if (journalSupported && journal?.threadId === threadId) {
    for (const note of journal.notes) {
      if (note.source.kind === "message" && note.source.threadId !== threadId) continue;
      add("notes", note.id, "", note.summary, note.updatedAt, {
        kind: "source",
        source: note.source,
      });
    }
    for (const entry of journal.shared)
      add("shared", entry.id, "", entry.summary, entry.updatedAt, null);
    for (const kind of ["feed", "ideas"] as const) {
      for (const item of journal[kind]) {
        const source = item.source;
        if (source.kind === "message" && source.threadId !== threadId) continue;
        const presentation = input.pcopy
          ? resolveJournalItemPresentation(item, { pcopy: input.pcopy, fallbackWhy: "" })
          : null;
        const title = presentation ? presentation.title : item.title;
        const detail = presentation ? presentation.detail : item.detail;
        const syntheticSource =
          presentation?.syntheticSource ?? isSyntheticJournalMessageSource(source);
        if (source.kind === "news") {
          const url = pavraNewsUrl(source.url);
          add(
            kind,
            item.id,
            title,
            detail + " · " + source.publisher,
            item.updatedAt,
            url ? { kind: "news", url } : null,
          );
        } else {
          add(
            kind,
            item.id,
            title,
            detail,
            item.updatedAt,
            syntheticSource ? null : { kind: "source", source },
          );
        }
      }
    }
  }
  return hits.sort(
    (left, right) =>
      (right.updatedAt ? Date.parse(right.updatedAt) : 0) -
      (left.updatedAt ? Date.parse(left.updatedAt) : 0),
  );
}

export function openLibraryHit(session: AssistantSession, hit: LibraryHit) {
  const target = hit.target;
  switch (target?.kind) {
    case "source":
      session.openSource(target.source, hit.match);
      return;
    case "goal":
      if (session.openGoal) session.openGoal(target.goal.id);
      else session.edit({ type: "goal", goal: target.goal });
      return;
    case "space":
      session.openSpace(target.id);
      return;
    case "chat":
      session.openChat(target.threadId);
      return;
  }
}
