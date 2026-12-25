import { msg, type M } from "gt-i18n";

export function pavraProactiveCopy(resolve: M) {
  return {
    // Feed Instructions & Generate Now
    feedBriefTitle: resolve(msg("Feed instructions")),
    feedBriefHint: resolve(
      msg(
        "Describe the topics, tone, useful signals, or things to leave out in every feed edition. This shapes feed briefs only and never enters chat context.",
      ),
    ),
    feedBriefPlaceholder: resolve(
      msg("Topics to watch, preferred tone, and anything to leave out."),
    ),
    generateFeedNow: resolve(msg("Generate fresh brief")),
    generatingFeed: resolve(msg("Generating…")),
    feedUpdatedStatus: resolve(msg("Brief updated")),
    feedNoSignalStatus: resolve(msg("No new signal yet")),
    feedPausedStatus: resolve(msg("Skipped because memory is paused")),
    feedAutoBriefsOffStatus: resolve(msg("Automatic briefs are turned off")),
    feedCooldownStatus: resolve(msg("Please wait a moment before generating again")),
    feedErrorStatus: resolve(msg("Could not generate brief right now")),
    feedUnavailableStatus: resolve(msg("Model unavailable, tried local summary")),
    lastGeneratedLabel: resolve(msg("Last generated")),

    // Worker Handoff Mode
    handoffModeTitle: resolve(msg("Worker completion handoff")),
    handoffModeHint: resolve(
      msg("Choose how finished background task results report back to your assistant chat."),
    ),
    handoffImmediate: resolve(msg("Notify immediately")),
    handoffImmediateHint: resolve(
      msg("Summarize each finished task in chat as soon as it completes."),
    ),
    handoffBatch: resolve(msg("Batch parallel reports")),
    handoffBatchHint: resolve(
      msg("Combine multiple parallel tasks into one concise update instead of separate turns."),
    ),
    handoffSilent: resolve(msg("Silent to task card")),
    handoffSilentHint: resolve(
      msg("Record results on the task card, Activity, and Library without interrupting chat."),
    ),
    handoffBadgeBatch: resolve(msg("Batched")),
    handoffBadgeSilent: resolve(msg("Silent")),

    // In-chat search & unread side chats
    searchChat: resolve(msg("Search messages")),
    searchChatPlaceholder: resolve(msg("Search in this chat…")),
    searchNoMatches: resolve(msg("No matches")),
    previousMatch: resolve(msg("Previous match")),
    nextMatch: resolve(msg("Next match")),
    unreadFilter: resolve(msg("Unread")),
    backToMainChat: resolve(msg("Back to main chat")),
    unreadBadgeLabel: resolve(msg("Unread reply")),

    // Space Preview point-to-change
    editSection: resolve(msg("Edit section")),
    editSectionDraftTitle: resolve(msg("Existing draft in Space chat")),
    editSectionDraftMessage: resolve(
      msg(
        "The Space editor chat already has an unsaved draft. How should we add this section edit?",
      ),
    ),
    appendToDraft: resolve(msg("Append to draft")),
    replaceDraft: resolve(msg("Replace draft")),
    editSectionPromptPrefix: resolve(msg("Please update this section of the Space page")),
    editSectionPromptAsk: resolve(msg("What I want changed:")),

    // Guided Goal Starters
    goalStartersTitle: resolve(msg("Start from a category")),
    goalStartersHint: resolve(
      msg("Pick a template to prefill a structured goal, or ask your assistant to help shape it."),
    ),
    discussWithAssistant: resolve(msg("Discuss with assistant")),
    starterDiscussNeutral: resolve(msg("Help me pick a goal to track")),
    starterHealth: resolve(msg("Health")),
    starterHealthTitle: resolve(msg("Build a steady health routine")),
    starterHealthDetail: resolve(
      msg(
        "Target cadence: 3-4 sessions per week. Key metric: energy and sleep consistency. Weekly check-in.",
      ),
    ),
    starterCareer: resolve(msg("Career")),
    starterCareerTitle: resolve(msg("Advance a key work milestone")),
    starterCareerDetail: resolve(
      msg("Milestone outcome, concrete deliverable, target date, and blockers to track."),
    ),
    starterFinance: resolve(msg("Finance")),
    starterFinanceTitle: resolve(msg("Review monthly budget and savings")),
    starterFinanceDetail: resolve(
      msg("Monthly savings target, recurring expense audit, and upcoming renewal checks."),
    ),
    starterRelationships: resolve(msg("Relationships")),
    starterRelationshipsTitle: resolve(msg("Stay closer with family and friends")),
    starterRelationshipsDetail: resolve(
      msg("People to reach out to regularly, upcoming dates, and simple shared plans."),
    ),
    starterLearning: resolve(msg("Learning")),
    starterLearningTitle: resolve(msg("Learn a new skill with weekly practice")),
    starterLearningDetail: resolve(
      msg("Core topic, weekly study hours, small practice project, and progress checkpoint."),
    ),
    starterProductivity: resolve(msg("Productivity")),
    starterProductivityTitle: resolve(msg("Simplify daily focus and habits")),
    starterProductivityDetail: resolve(
      msg("Top daily priority rule, distractions to trim, and end-of-week reflection."),
    ),
    starterCustom: resolve(msg("Custom")),
    starterDiscussTemplate: resolve(
      msg("Help me turn this category into a clear, realistic goal with measurable milestones:"),
    ),

    // Deterministic Goal Progress Summary Card
    goalBriefingTitle: resolve(msg("Progress summary")),
    goalBriefingEmptyQuiet: resolve(msg("No progress updates yet")),
    goalBriefingSubgoals: resolve(msg("Subgoals")),
    goalBriefingLatestCheck: resolve(msg("Latest check")),
    goalBriefingUnchecked: resolve(msg("Not checked yet")),
    goalBriefingCompleted: resolve(msg("Completed")),
    goalBriefingNextReminder: resolve(msg("Next reminder")),
    goalBriefingNoReminder: resolve(msg("No reminder set")),
    goalBriefingLinkedWorkers: resolve(msg("Linked tasks")),
    goalBriefingNoTasks: resolve(msg("No linked tasks yet")),
    goalBriefingActiveTasks: resolve(msg("active")),
    goalBriefingDoneTasks: resolve(msg("done")),
    goalBriefingFailedTasks: resolve(msg("failed")),
    goalBriefingWaitingTasks: resolve(msg("waiting")),
  };
}
export type PavraProactiveCopy = ReturnType<typeof pavraProactiveCopy>;
