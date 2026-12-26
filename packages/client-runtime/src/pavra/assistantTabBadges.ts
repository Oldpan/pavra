import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type { PavraWorkspace } from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";

import { briefingForChat } from "./briefing.ts";
import { workspaceMatchesThread } from "./workspace.ts";

export interface AssistantTabBadges {
  readonly feed: boolean;
  readonly ideas: boolean;
  readonly goals: boolean;
}

export function computeAssistantTabBadges(input: {
  readonly workspace: PavraWorkspace | null;
  readonly journal: PavraJournal | null;
  readonly threadId: ThreadId;
  readonly nowMs?: number;
}): AssistantTabBadges {
  const { workspace, journal, threadId } = input;
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());

  let feed = false;
  let ideas = false;
  if (journal && journal.threadId === threadId) {
    const view = briefingForChat(journal, nowMs, threadId);
    feed = view.feed.some((item) => view.unread.has(item.id));
    ideas = view.ideas.some((item) => view.unread.has(item.id));
  }

  let goals = false;
  if (
    workspace &&
    workspaceMatchesThread(workspace, threadId) &&
    !workspace.chats.some((chat) => chat.threadId === threadId && chat.archived)
  ) {
    const dueReminder = workspace.goals.some(
      (goal) =>
        !goal.completed && goal.followUp?.threadId === threadId && goal.followUp.state === "due",
    );
    const activeWatchAlert =
      workspace.tracking?.threadId === threadId &&
      workspace.tracking.watches.some((watch) => !watch.paused && watch.alertAt !== undefined);
    goals = dueReminder || activeWatchAlert;
  }

  return { feed, ideas, goals };
}
