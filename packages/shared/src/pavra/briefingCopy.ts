import { mFallback, msg, type M } from "gt-i18n";

export function pavraBriefingCopy(resolve: M = mFallback) {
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
