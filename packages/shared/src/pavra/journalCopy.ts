import { mFallback, msg, type M } from "gt-i18n";

export function pavraJournalCopy(resolve: M = mFallback) {
  return {
    notes: resolve(msg("Private notes")),
    noNotes: resolve(
      msg("After this chat goes quiet, notes from your conversation will appear here."),
    ),
    privateHint: resolve(
      msg("Only this chat uses these notes. Review a summary before sharing it."),
    ),
    shared: resolve(msg("Shared memory")),
    share: resolve(msg("Review before sharing")),
    shareHint: resolve(
      msg(
        "Only this summary will be available to your assistant in other chats. Leave out direct quotes and private details.",
      ),
    ),
    confirmShare: resolve(msg("Share summary")),
    forget: resolve(msg("Forget note")),
    unshare: resolve(msg("Stop sharing")),
    settings: resolve(msg("Activity preferences")),
    autoNotes: resolve(msg("Organize notes in this chat")),
    autoBriefs: resolve(msg("Prepare updates and ideas")),
    modelHint: resolve(
      msg(
        "After five minutes of inactivity, your selected assistant model may summarize new messages. This can use your plan’s quota.",
      ),
    ),
    quietHint: resolve(
      msg(
        "Updates and ideas appear silently. Only this chat, saved excerpts and its machine reports are used by default.",
      ),
    ),
    importantReminders: resolve(msg("Remind me here when a task needs attention or fails")),
    quietFrom: resolve(msg("Quiet from")),
    quietUntil: resolve(msg("Until")),
    quietHours: resolve(msg("Local time, HH:MM. Set the same time twice to turn off quiet hours.")),
    important: resolve(msg("Needs your attention")),
    acknowledge: resolve(msg("Got it")),
    topics: resolve(msg("Follow topics")),
    query: resolve(msg("Topic keywords")),
    addTopic: resolve(msg("Add topic")),
    topicHint: resolve(
      msg(
        "Enable search per topic. Only these keywords go to Google News, about every six hours. Leave out personal details. Your model may use quota to summarize public headlines. It only sees the title, publisher and date.",
      ),
    ),
    enableTopic: resolve(msg("Enable web search")),
    disableTopic: resolve(msg("Stop web search")),
    refresh: resolve(msg("Refresh now")),
    cooldown: resolve(msg("Refresh once every 15 minutes")),
    refreshing: resolve(msg("Refresh queued")),
    paused: resolve(msg("Updates paused")),
    failedTopic: resolve(msg("Could not check this topic. Your assistant will try again later.")),
    dismiss: resolve(msg("Dismiss")),
    conversation: resolve(msg("From this conversation")),
    saved: resolve(msg("From your saved items")),
    waiting: resolve(msg("Waiting for input")),
    failed: resolve(msg("Task failed")),
    report: resolve(msg("Machine report")),
    topic: resolve(msg("Topic update")),
    followUp: resolve(msg("Suggested next step")),
    decision: resolve(msg("Decision to revisit")),
    page: resolve(msg("Space page")),
    privatePage: resolve(msg("Private page")),
    pageHint: resolve(
      msg("Ask in the space chat for a page or write one here. Review changes before saving."),
    ),
    pageFormat: resolve(
      msg("Use # for headings, - [ ] for tasks and consecutive - ( ) lines for a single choice."),
    ),
    editor: resolve(msg("Open space chat")),
    archivedEditor: resolve(msg("Restore space chat")),
    preview: resolve(msg("Preview")),
    edit: resolve(msg("Edit page")),
    savePage: resolve(msg("Save version")),
    proposal: resolve(msg("Suggested changes")),
    history: resolve(msg("Version history")),
    version: resolve(msg("Version")),
    current: resolve(msg("Current version")),
    restore: resolve(msg("Restore this version")),
    restoreHint: resolve(
      msg("Restore as a new version? Your chat and tasks will stay as they are."),
    ),
    conflict: resolve(msg("This changed on another device. Reopen it before saving.")),
    deleteSpace: resolve(
      msg(
        "Delete this space, its page and version history? Chats, goals and the linked project will be kept.",
      ),
    ),
  };
}
