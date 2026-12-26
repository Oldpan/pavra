import type { PavraJournalItem } from "@t3tools/contracts/pavraJournal";
import { mSource, msg, type M } from "gt-i18n";

export function briefExplanation(
  item: PavraJournalItem,
  context: {
    readonly focusTerms: readonly string[];
    readonly reduced: boolean;
    readonly topic?: string | null | undefined;
    readonly machine?: string | null | undefined;
  },
  resolve: M = mSource,
) {
  const { machine, topic, focusTerms, reduced } = context;
  const reason = () => {
    if (item.source.kind === "news" && topic) {
      return resolve(msg`You enabled news searches for “${{ topic }}”.`);
    }
    switch (item.reason) {
      case "waiting":
        return machine
          ? resolve(msg`A task on ${{ machine }} needed input, so this update took priority.`)
          : resolve(msg("A task needed input, so this update took priority."));
      case "failed":
        return resolve(msg("This update took priority because a task failed."));
      case "report":
        return resolve(msg("A machine returned a result for a task from this chat."));
      case "topic":
        return resolve(msg("This article came from a topic you enabled."));
      case "saved":
        return resolve(msg("This is based on an excerpt you saved."));
      case "followUp":
        if (item.source.kind === "news")
          return resolve(msg("This idea follows up on a news topic you enabled."));
        return item.source.kind === "task"
          ? resolve(msg("You’ve requested similar work several times in this chat."))
          : resolve(msg("This suggests a next step based on a recent exchange in this chat."));
      case "decision":
        return resolve(msg("This follows up on a decision in this chat."));
      case "conversation":
        return resolve(msg("This update summarizes part of your recent conversation here."));
    }
  };
  const lines = [reason()];
  if (focusTerms.length > 0) {
    const terms = focusTerms.join(", ");
    lines.push(resolve(msg`It matches your focus keywords “${{ terms }}”.`));
  }
  if (reduced) lines.push(resolve(msg("Your feedback lowered the priority of similar updates.")));
  return lines.join(" ");
}

export function pavraBriefingCopy(resolve: M = mSource) {
  return {
    changes: resolve(msg("Since your last read")),
    unread: resolve(msg("Unread")),
    all: resolve(msg("All")),
    later: resolve(msg("Read later")),
    hidden: resolve(msg("Hidden")),
    markRead: resolve(msg("Mark as read")),
    markUnread: resolve(msg("Mark as unread")),
    markAllRead: resolve(msg("Mark all as read")),
    feedback: resolve(msg("Feedback")),
    irrelevant: resolve(msg("Not interested")),
    repetitive: resolve(msg("Too repetitive")),
    hide: resolve(msg("Hide this item")),
    undo: resolve(msg("Undo feedback")),
    why: resolve(msg("Why this surfaced")),
    focus: resolve(msg("What to follow")),
    focusHint: resolve(
      msg(
        "Separate keywords with commas. They help rank updates in this chat and stay off the web.",
      ),
    ),
    focused: resolve(msg("Matches your interests")),
    reduced: resolve(msg("Less like this")),
    createSpace: resolve(msg("Create a space")),
    sendToMachine: resolve(msg("Review a machine task")),
    empty: resolve(msg("Nothing here yet.")),
    upToDate: resolve(msg("You're all caught up.")),
    save: resolve(msg("Save")),
    cancel: resolve(msg("Cancel")),
    now: resolve(msg("Now")),
    important: resolve(msg("Important")),
    allSaved: resolve(msg("Everything here is saved.")),
  };
}
