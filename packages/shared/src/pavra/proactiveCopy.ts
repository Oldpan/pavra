import type {
  PavraHeartbeatStatus,
  PavraJournalReaderLink,
  PavraJournalStakeType,
} from "@t3tools/contracts/pavraJournal";
import type { PavraGoalSuggestionActionKind } from "@t3tools/contracts/pavraWorkspace";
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

    // Guided Goal Starters (exact Muse 16.1 7 categories in order)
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
    starterRelationships: resolve(msg("Relationships")),
    starterRelationshipsTitle: resolve(msg("Stay closer with family and friends")),
    starterRelationshipsDetail: resolve(
      msg("People to reach out to regularly, upcoming dates, and simple shared plans."),
    ),
    starterFinance: resolve(msg("Finance")),
    starterFinanceTitle: resolve(msg("Review monthly budget and savings")),
    starterFinanceDetail: resolve(
      msg("Monthly savings target, recurring expense audit, and upcoming renewal checks."),
    ),
    starterCareer: resolve(msg("Career")),
    starterCareerTitle: resolve(msg("Advance a key work milestone")),
    starterCareerDetail: resolve(
      msg("Milestone outcome, concrete deliverable, target date, and blockers to track."),
    ),
    starterInterests: resolve(msg("Interests")),
    starterInterestsTitle: resolve(msg("Explore an interest with weekly practice")),
    starterInterestsDetail: resolve(
      msg("Core topic, weekly time block, small project or reading list, and progress check-in."),
    ),
    starterLearning: resolve(msg("Interests")),
    starterLearningTitle: resolve(msg("Explore an interest with weekly practice")),
    starterLearningDetail: resolve(
      msg("Core topic, weekly time block, small project or reading list, and progress check-in."),
    ),
    starterProductivity: resolve(msg("Productivity")),
    starterProductivityTitle: resolve(msg("Simplify daily focus and habits")),
    starterProductivityDetail: resolve(
      msg("Top daily priority rule, distractions to trim, and end-of-week reflection."),
    ),
    starterCustom: resolve(msg("Something else")),
    starterDiscussTemplate: resolve(
      msg("Help me turn this category into a clear, realistic goal with measurable milestones:"),
    ),

    // Muse 16.1 Feed & Ideas strict alignment copy
    lovePost: resolve(msg("Love")),
    removeLove: resolve(msg("Remove love")),
    whyCreatedMenu: resolve(msg("Why I created this")),
    whyCreatedDialogTitle: resolve(msg("Why I created this post")),
    deletePost: resolve(msg("Delete")),
    moveUp: resolve(msg("Move up")),
    moveDown: resolve(msg("Move down")),
    editionMorning: resolve(msg("Morning edition")),
    editionMidday: resolve(msg("Midday edition")),
    editionEvening: resolve(msg("Evening edition")),
    editionAdhoc: resolve(msg("Fresh brief")),
    proactiveBudgetLabel: resolve(msg("Today's editions")),
    ideasFeatured: resolve(msg("Featured")),
    ideaDismissedToast: resolve(msg("Idea dismissed")),
    giveFeedback: resolve(msg("Give feedback")),
    ideaFeedbackTitle: resolve(msg("Why dismiss this idea?")),
    ideaReasonNotRelevant: resolve(msg("Not relevant")),
    ideaReasonTooRepetitive: resolve(msg("Too repetitive")),
    ideaReasonTooSpecific: resolve(msg("Too specific")),
    ideaReasonDontLike: resolve(msg("I don't like it")),
    ideaReasonJustHide: resolve(msg("I just want to hide it")),
    ideaWriteSomething: resolve(msg("Write something")),
    ideaNotePlaceholder: resolve(msg("Optional note to guide future ideas…")),
    resetIdeas: resolve(msg("Reset ideas")),
    activateChat: resolve(msg("Start chat")),
    activateGoal: resolve(msg("Track as goal")),
    activateSpace: resolve(msg("Create space")),
    activatedBadge: resolve(msg("Started")),

    // Muse 16.1 Goals, Completed Goals & Tracking copy
    goalsSectionTitle: resolve(msg("Goals")),
    trackingSectionTitle: resolve(msg("Tracking")),
    completedGoalsTitle: resolve(msg("Completed goals")),
    viewCompletedGoals: resolve(msg("View completed")),
    noCompletedGoals: resolve(msg("No completed goals yet.")),
    goalOptions: resolve(msg("Goal options")),
    renameGoal: resolve(msg("Rename goal")),
    addAnotherGoal: resolve(msg("Add another goal")),
    goalOrderManual: resolve(msg("Manual order")),
    goalOrderRecent: resolve(msg("Recent activity")),
    goalActivityTitle: resolve(msg("Goal activity")),
    originUserGoal: resolve(msg("Goal")),
    originAssistantTracking: resolve(msg("Tracking")),

    // Muse 16.1 Navigation, More Overflow & Side-Chat Lifecycle copy
    moreTab: resolve(msg("More")),
    tabsSection: resolve(msg("Tabs")),
    recentsSection: resolve(msg("Recents")),
    searchPavra: resolve(msg("Search Pavra")),
    searchPavraPlaceholder: resolve(msg("Search chats, spaces, goals, and library…")),
    pinChat: resolve(msg("Pin")),
    unpinChat: resolve(msg("Unpin")),
    pinnedSection: resolve(msg("Pinned")),
    renameChat: resolve(msg("Rename")),
    deleteChat: resolve(msg("Delete chat")),
    deleteChatConfirmTitle: resolve(msg("Delete this side chat?")),
    deleteChatConfirmBody: resolve(
      msg(
        "This permanently removes the side chat and its local notes from your assistant workspace.",
      ),
    ),
    chatNewMessagesBadge: resolve(msg("Chat, new messages")),
    scrollToLatest: resolve(msg("Jump to latest")),

    // Muse 16.1 Status (Activity / Approvals / Identity) & Retrieval Index copy
    statusActivityTab: resolve(msg("Activity")),
    statusApprovalsTab: resolve(msg("Approvals")),
    statusIdentityTab: resolve(msg("Identity")),
    identitySoulTitle: resolve(msg("SOUL")),
    identitySoulDesc: resolve(
      msg("Core personality, tone, and principles guiding your assistant."),
    ),
    identityMemoryTitle: resolve(msg("MEMORY")),
    identityMemoryDesc: resolve(msg("Durable facts, preferences, and standing context.")),
    accessWithCare: resolve(msg("ACCESS WITH CARE")),
    identityFilesTitle: resolve(msg("Standing identity files")),
    identitySaveSuccess: resolve(msg("Saved identity file.")),
    identityConflictWarning: resolve(
      msg("This file changed elsewhere. Reload the latest version before saving."),
    ),
    identityTruncatedReadOnly: resolve(
      msg("This file exceeds the safe edit limit and is opened read-only."),
    ),
    identityFilteredReadOnly: resolve(
      msg("This file contains hidden or redacted content and is opened read-only."),
    ),
    binaryPreviewUnavailable: resolve(msg("Binary file: text preview is unavailable.")),
    reindexMemory: resolve(msg("Rebuild semantic index")),
    reindexingMemory: resolve(msg("Reindexing…")),
    indexStatsLabel: resolve(msg("Semantic index")),
    indexNotBuiltLabel: resolve(msg("Not indexed yet")),

    // Built-in Getting Started seeds & default Feed/Ideas kickers (localized EN/ZH)
    starterIdeaDailyBriefTitle: resolve(msg("Shape your daily Feed instructions")),
    starterIdeaDailyBriefDetail: resolve(
      msg("Tell Pavra the topics, tone, and quiet hours you want for concise daily editions."),
    ),
    starterIdeaDailyBriefWhy: resolve(
      msg("Starter suggestion for setting up your personal Feed and routines."),
    ),
    starterIdeaFirstGoalTitle: resolve(msg("Pick one goal to track steadily")),
    starterIdeaFirstGoalDetail: resolve(
      msg("Choose a focus area like Health, Career, or Interests and set a light check-in."),
    ),
    starterIdeaFirstGoalWhy: resolve(
      msg("Starter suggestion to help you try structured goal tracking."),
    ),
    starterIdeaLivingSpaceTitle: resolve(msg("Build a living Space for an ongoing project")),
    starterIdeaLivingSpaceDetail: resolve(
      msg(
        "Organize plans, checklists, and notes into a calm page you can refine section by section.",
      ),
    ),
    starterIdeaLivingSpaceWhy: resolve(
      msg("Starter suggestion introducing Spaces for long-running projects."),
    ),
    kickerNeedsInput: resolve(msg("Needs input")),
    kickerTaskIssue: resolve(msg("Task issue")),
    kickerTaskReport: resolve(msg("Task report")),
    kickerSaved: resolve(msg("Saved")),
    kickerDecision: resolve(msg("Decision")),
    kickerNextStep: resolve(msg("Next step")),
    kickerTopic: resolve(msg("Topic")),
    kickerHighlight: resolve(msg("Highlight")),

    // Muse 16.1 Library & Spaces Stage copy
    libraryRecent: resolve(msg("Recent")),
    librarySpaces: resolve(msg("Spaces")),
    libraryDocuments: resolve(msg("Documents")),
    libraryMedia: resolve(msg("Media")),
    libraryArtifacts: resolve(msg("Artifacts")),
    libraryAllFiles: resolve(msg("All files")),
    newFolder: resolve(msg("New folder")),
    newFile: resolve(msg("New file")),
    renameItem: resolve(msg("Rename")),
    deleteItem: resolve(msg("Delete")),
    deleteFileConfirm: resolve(msg("Delete this file permanently?")),
    spaceEdit: resolve(msg("Edit")),
    spaceMaximize: resolve(msg("Maximize")),
    spaceRestore: resolve(msg("Restore size")),
    spaceDownloadHtml: resolve(msg("Download HTML")),
    spaceChangeSomething: resolve(msg("Change something")),
    spaceDesktopPreview: resolve(msg("Desktop")),
    spaceMobilePreview: resolve(msg("Mobile")),
    spaceProposalBadge: resolve(msg("Space proposal")),
    routineRunNow: resolve(msg("Run now")),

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

    // Phase 2A Proactive Outreach & HEARTBEAT.md status/controls
    proactiveOutreachTitle: resolve(msg("Proactive outreach & Heartbeat")),
    proactiveOutreachHint: resolve(
      msg(
        "Periodic HEARTBEAT.md checks and respectful main-chat updates when something truly needs your attention.",
      ),
    ),
    proactiveEnabledLabel: resolve(msg("Enabled")),
    proactiveDisabledLabel: resolve(msg("Paused (0/day)")),
    proactiveDailyBudget: resolve(msg("Daily outreach")),
    proactiveQuietHours: resolve(msg("Quiet hours")),
    proactiveRecentActivity: resolve(msg("Recent proactive activity")),
    heartbeatStatusTitle: resolve(msg("Heartbeat")),
    heartbeatCheckNow: resolve(msg("Check heartbeat now")),
    heartbeatChecking: resolve(msg("Checking…")),
    heartbeatChecked: resolve(msg("Heartbeat checked")),
    heartbeatCheckFailed: resolve(msg("Could not run heartbeat check")),
    heartbeatStatusIdle: resolve(msg("Ready")),
    heartbeatStatusQuiet: resolve(msg("Quiet")),
    heartbeatStatusActionable: resolve(msg("Actionable")),
    heartbeatStatusPaused: resolve(msg("Paused")),
    heartbeatStatusSkipped: resolve(msg("Skipped")),
    heartbeatStatusError: resolve(msg("Error")),
    heartbeatLastCheck: resolve(msg("Last check")),
    heartbeatNextCheck: resolve(msg("Next check")),
    heartbeatInterval: resolve(msg("Interval")),
    heartbeatChecklistItems: resolve(msg("Checklist items")),
    proactiveSettingsSummary: resolve(
      msg("Autonomous HEARTBEAT.md checks and quiet-hours-aware main-chat outreach."),
    ),
    proactiveSettingsActive: resolve(msg("Active on coordinator")),

    // Phase 2B Web-Researched Feed, Executable Ideas, and Autonomous Goal Bookkeeping
    stakeInform: resolve(msg("Inform")),
    stakeDecide: resolve(msg("Decide")),
    stakeAct: resolve(msg("Act")),
    stakeWatch: resolve(msg("Watch")),
    actByLabel: resolve(msg("Act by")),
    verifiedSourcesLabel: resolve(msg("Sources")),
    readerLinkGoal: resolve(msg("Linked to goal")),
    readerLinkBrief: resolve(msg("Matches your brief")),
    readerLinkTaste: resolve(msg("Matches your interests")),
    readerLinkTopic: resolve(msg("Followed topic")),

    laneExplore: resolve(msg("Explore")),
    laneExploit: resolve(msg("Optimize")),
    laneStretch: resolve(msg("Stretch")),
    ideaScoreLabel: resolve(msg("Score")),
    ideaBuilding: resolve(msg("Building…")),
    ideaBuildFailed: resolve(msg("Could not run this idea")),
    ideaRetry: resolve(msg("Retry")),
    openSideChat: resolve(msg("Open chat")),
    openGoal: resolve(msg("Open goal")),
    openSpace: resolve(msg("Open space")),
    executableIdeasTitle: resolve(msg("Executable ideas")),
    executableIdeasSummary: resolve(
      msg("One-click idea execution into side chats, goals, and spaces."),
    ),

    goalAiBriefingTitle: resolve(msg("AI goal briefing")),
    goalAiBriefingEmpty: resolve(msg("No AI progress analysis yet.")),
    goalStudyNow: resolve(msg("Study now")),
    goalStudying: resolve(msg("Analyzing…")),
    goalStudiedToast: resolve(msg("Goal analysis updated")),
    goalStudyFailed: resolve(msg("Could not analyze goal right now")),
    goalRecentUpdates: resolve(msg("Recent updates")),
    goalSuggestionsTitle: resolve(msg("Suggested next steps")),
    goalSuggestionStartChat: resolve(msg("Side chat")),
    goalSuggestionAddSubgoal: resolve(msg("Subgoal")),
    goalSuggestionProposeRoutine: resolve(msg("Routine proposal")),
    goalSuggestionAccept: resolve(msg("Accept")),
    goalSuggestionDismiss: resolve(msg("Dismiss")),
    goalSuggestionAccepted: resolve(msg("Accepted")),
    goalSuggestionDismissed: resolve(msg("Dismissed")),
    goalSuggestionReviewRoutine: resolve(msg("Review routine")),
    goalSuggestionOpenSubgoal: resolve(msg("Open subgoal")),
    goalBookkeepingTitle: resolve(msg("Goal bookkeeping")),
    goalBookkeepingSummary: resolve(
      msg("Periodic AI progress briefings and actionable next-step suggestions."),
    ),

    // Phase 3B Interactive Live Spaces & Space Proposal Cards
    spaceModeMarkdown: resolve(msg("Markdown")),
    spaceModeInteractive: resolve(msg("Interactive")),
    spaceInteractiveTitle: resolve(msg("Interactive space")),
    spaceAppProposalTitle: resolve(msg("Interactive app proposal")),
    spaceAppPreviewLabel: resolve(msg("Read-only preview")),
    spacePublishApp: resolve(msg("Publish app")),
    spaceSwitchToMarkdown: resolve(msg("Switch to Markdown")),
    spaceSwitchToMarkdownHint: resolve(
      msg(
        "Return this Space to its plain Markdown page? Your previous interactive versions will be cleared.",
      ),
    ),
    spaceAppVersionsTitle: resolve(msg("App version history")),
    spaceAppRestoreHint: resolve(msg("Restore this interactive app version as the live Space?")),
    spaceEditInChat: resolve(msg("Edit in Space chat")),
    spaceProposalsTitle: resolve(msg("Space proposals")),
    spaceProposalBuild: resolve(msg("Build Space")),
    spaceProposalBuilding: resolve(msg("Building…")),
    spaceProposalReady: resolve(msg("Ready")),
    spaceProposalFailed: resolve(msg("Build failed")),
    spaceProposalProposed: resolve(msg("Proposed")),
    spaceProposalRetry: resolve(msg("Retry")),
    spaceProposalDismiss: resolve(msg("Dismiss")),
    spaceProposalOpen: resolve(msg("Open Space")),
    spaceProposalOpenChat: resolve(msg("Open Space chat")),
    spaceProposalBuildError: resolve(msg("Could not build this Space right now.")),
    spaceRequestEditPrefix: resolve(msg("Please update this interactive Space")),
  };
}
export type PavraProactiveCopy = ReturnType<typeof pavraProactiveCopy>;

export function stakeTypeLabel(stakeType: PavraJournalStakeType, copy: PavraProactiveCopy): string {
  switch (stakeType) {
    case "inform":
      return copy.stakeInform;
    case "decide":
      return copy.stakeDecide;
    case "act":
      return copy.stakeAct;
    case "watch":
      return copy.stakeWatch;
  }
}

export function readerLinkLabel(link: PavraJournalReaderLink, copy: PavraProactiveCopy): string {
  switch (link) {
    case "goal":
      return copy.readerLinkGoal;
    case "brief":
      return copy.readerLinkBrief;
    case "taste":
      return copy.readerLinkTaste;
    case "topic":
      return copy.readerLinkTopic;
  }
}

export function ideaLaneLabel(lane: string | undefined, copy: PavraProactiveCopy): string | null {
  switch (lane) {
    case "explore":
      return copy.laneExplore;
    case "exploit":
      return copy.laneExploit;
    case "stretch":
      return copy.laneStretch;
    default:
      return null;
  }
}

export function goalSuggestionKindLabel(
  kind: PavraGoalSuggestionActionKind,
  copy: PavraProactiveCopy,
): string {
  switch (kind) {
    case "start_side_chat":
      return copy.goalSuggestionStartChat;
    case "add_subgoal":
      return copy.goalSuggestionAddSubgoal;
    case "propose_routine":
      return copy.goalSuggestionProposeRoutine;
  }
}

export function heartbeatStatusLabel(
  status: PavraHeartbeatStatus | undefined,
  copy: PavraProactiveCopy,
): string {
  switch (status ?? "idle") {
    case "quiet":
      return copy.heartbeatStatusQuiet;
    case "actionable":
      return copy.heartbeatStatusActionable;
    case "paused":
      return copy.heartbeatStatusPaused;
    case "skipped":
      return copy.heartbeatStatusSkipped;
    case "error":
      return copy.heartbeatStatusError;
    case "idle":
      return copy.heartbeatStatusIdle;
  }
}
