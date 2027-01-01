import {
  ThreadId,
  type TurnItemId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  isPavraInternalProject,
  isPavraPersonalThread,
  isPavraTaskSettled,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import type {
  PavraRoutineReportMode,
  PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
import {
  isPavraSideChat,
  type PavraGoalEvent,
  type PavraPlanReview,
  PAVRA_SIDE_CHAT_PREFIX,
  PavraReaction,
  type PavraGoalSchedule,
  type PavraSource,
  type PavraWorkResult,
  type PavraWorkspace,
  type PavraWorkspaceChange,
} from "@t3tools/contracts/pavraWorkspace";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { isLocalWorkspaceMessage } from "@t3tools/shared/pavra/results";
export { isLocalWorkspaceMessage };
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import type { M } from "gt-i18n";
import { THREAD_STATUS_TEXT } from "../state/threadActivityAnnouncement.ts";
import { resolveThreadListStatus, type ThreadListStatusInput } from "../state/threadStatus.ts";
import { sameReminder } from "./goalTracking.ts";
import type { GoalStarterId } from "./goalStarters.ts";
export {
  canScheduleGoal,
  canReorderGoals,
  canNestGoal,
  canPromoteGoal,
  computeSiblingReorderTarget,
  goalGroups,
  goalActions,
  applyGoalAction,
  reminderLabel,
  defaultGoalSchedule,
  localGoalTime,
  parseLocalGoalTime,
  validGoalTime,
} from "./goalTracking.ts";

export const assistantTabs = ["chat", "feed", "ideas", "goals", "library"] as const;
export type AssistantTab = (typeof assistantTabs)[number];
export interface WorkDraft {
  readonly text: string;
  readonly machineId?: string;
  readonly repeat?: "daily" | "weekly";
  readonly proposalId?: string;
  readonly routineId?: string;
  readonly goalId?: string;
  readonly reportMode?: PavraRoutineReportMode;
}

export interface AssistantSession {
  readonly threadRef: ScopedThreadRef;
  readonly journalSupported?: boolean;
  readonly tasksSupported?: boolean;
  readonly routinesSupported?: boolean;
  readonly deliveriesSupported?: boolean;
  readonly proactiveSupported?: boolean;
  readonly proactiveOutreachSupported?: boolean;
  readonly executableIdeasSupported?: boolean;
  readonly goalBookkeepingSupported?: boolean;
  readonly interactiveSpacesSupported?: boolean;
  readonly memorySupported?: boolean;
  readonly museSupported?: boolean;
  /** Open the separate work review. No work is sent from a draft. */
  readonly openWork?: (draft?: WorkDraft) => void;
  readonly openGoal?: (id: string) => void;
  /** Prefill this conversation without submitting or replacing existing drafts. Returns false if composer already has a draft. */
  readonly draft?: (text: string) => boolean | void;
  readonly activateIdea?: (
    itemId: string,
    target: "chat" | "goal" | "space",
    journalRevision: string,
  ) => Promise<boolean>;
  readonly executeIdea?: (
    itemId: string,
    target: "side_chat" | "goal" | "space" | undefined,
    journalRevision: string,
  ) => Promise<boolean>;
  readonly openQuickSearch?: () => void;
  readonly openLibrary?: (path?: string, kind?: "file" | "directory", readOnly?: boolean) => void;
  readonly workspace: PavraWorkspace;
  readonly save: (change: PavraWorkspaceChange) => Promise<boolean>;
  readonly edit: (editor: WorkspaceEditor) => void;
  readonly openSpace: (spaceId: string, options?: { readonly openPage?: boolean }) => void;
  readonly openChat: (id: ThreadId) => void;
  readonly openSource: (source: PavraSource, query: string) => void;
  readonly discuss: (entry: AssistantActivity) => void;
}
export type AssistantSpace = PavraWorkspace["spaces"][number];
export type AssistantGoal = PavraWorkspace["goals"][number];
export type AssistantChat = PavraWorkspace["chats"][number];
export type AssistantProject = { readonly id: ProjectId; readonly title: string };

export interface AssistantActions {
  readonly compactHeader?: boolean;
  readonly drawerOpen?: boolean;
  readonly activeSpaceTitle?: string | null;
  readonly openActivity?: () => void;
  readonly openDrawer: () => void;
  readonly showChatTab?: () => void;
  readonly openQuickSearch?: () => void;
  readonly displayName: string;
  readonly chatTitle: string | null;
  readonly openLibrary: () => void;
  readonly editIdentity: () => void;
  readonly isSaved: (messageId: string) => boolean;
  readonly toggleSave: (messageId: string, text: string) => void;
  readonly reactionFor: (messageId: string) => string | null;
  readonly react: (input: { readonly messageId: string; readonly reaction: string | null }) => void;
}

export function supportsAssistantWorkspace(
  threadId: string,
  config:
    | Pick<ServerConfig, "pavraAssistant" | "pavraNode" | "pavraMachine" | "pavraWorkspace">
    | null
    | undefined,
) {
  return (
    isPavraPersonalThread(threadId) &&
    config?.pavraAssistant === true &&
    config.pavraWorkspace === true &&
    config.pavraNode === undefined &&
    config.pavraMachine?.role !== "member"
  );
}

export function workspaceMatchesThread(workspace: PavraWorkspace, threadId: ThreadId) {
  return (
    (!workspace.activity || workspace.activity.threadId === threadId) &&
    (!workspace.tracking || workspace.tracking.threadId === threadId) &&
    (!workspace.results || workspace.results.threadId === threadId) &&
    workspaceHasChat(workspace, threadId)
  );
}

export function visibleResults(
  session: Pick<AssistantSession, "threadRef" | "workspace" | "tasksSupported">,
): readonly PavraWorkResult[] {
  const {
    workspace,
    threadRef: { threadId },
  } = session;
  if (!workspace.results || !workspaceMatchesThread(workspace, threadId)) return [];
  return workspace.results.items.filter(({ source }) =>
    source.kind === "message" ? source.threadId === threadId : session.tasksSupported === true,
  );
}

// Opening an explicitly saved source navigates to its chat. Never reuse the
// current chat's private activity projection as that destination's snapshot.
export function workspaceHasChat(workspace: PavraWorkspace, threadId: ThreadId) {
  return (
    threadId === workspace.mainThreadId ||
    (isPavraSideChat(threadId) && workspace.chats.some((chat) => chat.threadId === threadId))
  );
}

// Keep native requests in their original composer. Remote work has its own
// task status and must never be presented as a local approval.
export function chatActivityLabel(thread: ThreadListStatusInput | null, resolve: M) {
  if (!thread) return null;
  const status = resolveThreadListStatus(thread);
  if (status === "approval" || status === "input") return resolve(THREAD_STATUS_TEXT[status]);
  if (
    status === "preparing" ||
    status === "working" ||
    (status === "waiting" && thread.runtime?.status === "running")
  )
    return resolve(THREAD_STATUS_TEXT.working);
  return null;
}

type TimelineEntry =
  | { readonly kind: "task"; readonly at: string | null; readonly task: PavraTaskSummary }
  | {
      readonly kind: "goal";
      readonly at: string;
      readonly goal: AssistantGoal;
      readonly event: PavraGoalEvent;
    };

export function pendingReviewsForChat(
  session: Pick<AssistantSession, "workspace" | "threadRef">,
): readonly PavraPlanReview[] {
  const {
    workspace,
    threadRef: { threadId },
  } = session;
  if (!workspace.activity || !workspaceMatchesThread(workspace, threadId)) return [];
  const checks = workspace.tracking?.suggestions;
  if (!checks?.length) return workspace.activity.proposals;
  return [...workspace.activity.proposals, ...checks].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
}

// Show one review action next to the composer. Goal suggestions already
// occupy this slot, and all outstanding suggestions remain in the avatar.
export function routineForReview(
  session: Pick<
    AssistantSession,
    "threadRef" | "workspace" | "routinesSupported" | "openWork"
  > | null,
  snapshot: PavraRoutinesSnapshot | null,
) {
  if (
    !session?.routinesSupported ||
    !session.openWork ||
    !session.workspace.activity ||
    snapshot?.threadId !== session.threadRef.threadId ||
    !workspaceMatchesThread(session.workspace, snapshot.threadId) ||
    session.workspace.chats.some((chat) => chat.threadId === snapshot.threadId && chat.archived) ||
    pendingReviewsForChat(session).length
  )
    return null;
  return snapshot.proposals[0] ?? null;
}

// This is a passive count for the identity button. Ordinary unread articles,
// running work and successful runs stay silent. Count one goal even when its
// reminder and its progress check are both due.
export function assistantAttention(
  session: Pick<
    AssistantSession,
    "workspace" | "threadRef" | "tasksSupported" | "routinesSupported"
  > | null,
  tasks: readonly PavraTaskSummary[],
  snapshot: PavraRoutinesSnapshot | null,
) {
  if (
    !session ||
    !session.workspace.activity ||
    !workspaceMatchesThread(session.workspace, session.threadRef.threadId)
  ) {
    return 0;
  }
  const {
    workspace,
    threadRef: { threadId },
  } = session;
  if (workspace.chats.some((chat) => chat.threadId === threadId && chat.archived)) return 0;
  const goals = new Set(
    workspace.goals
      .filter(
        (goal) =>
          !goal.completed && goal.followUp?.threadId === threadId && goal.followUp.state === "due",
      )
      .map((goal) => goal.id),
  );
  for (const watch of workspace.tracking?.watches ?? []) {
    if (!watch.paused && watch.alertAt) goals.add(watch.goalId);
  }
  const pending = pendingReviewsForChat(session).length + goals.size;
  if (!session.tasksSupported) return pending;
  const attention = tasks.filter(
    (task) => task.status === "waiting" || (task.unreachable && !isPavraTaskSettled(task.status)),
  ).length;
  if (!session.routinesSupported || snapshot?.threadId !== threadId) return pending + attention;
  return (
    pending + attention + snapshot.proposals.length + routineFailures(snapshot, threadId).length
  );
}

// Only the latest dispatch failure is actionable. A task accepted by the
// member has its own lifecycle, including alerts from the regular task stream.
export function routineFailures(snapshot: PavraRoutinesSnapshot | null, threadId: ThreadId) {
  if (!snapshot || snapshot.threadId !== threadId) return [];
  return snapshot.items
    .flatMap((routine) => {
      const latest = routine.runs[0];
      return latest?.outcome === "failed" && !latest.acknowledged
        ? [{ routine, at: latest.at }]
        : [];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function activityForChat(session: AssistantSession, tasks: readonly PavraTaskSummary[]) {
  const {
    workspace,
    threadRef: { threadId },
  } = session;
  const activity = workspaceMatchesThread(workspace, threadId) ? workspace.activity : undefined;
  const attention: PavraTaskSummary[] = [];
  const running: PavraTaskSummary[] = [];
  const timeline: TimelineEntry[] = [];
  if (!activity)
    return {
      proposals: [],
      links: [],
      archived: false,
      attention,
      running,
      timeline,
      upcoming: [],
    };
  for (const task of tasks) {
    if (isPavraTaskSettled(task.status)) timeline.push({ kind: "task", at: task.updatedAt, task });
    else if (task.status === "waiting" || task.unreachable) attention.push(task);
    else running.push(task);
  }
  const goals = new Map(workspace.goals.map((goal) => [goal.id, goal]));
  for (const event of activity.events) {
    const goal = goals.get(event.goalId);
    if (goal) timeline.push({ kind: "goal", at: event.at, goal, event });
  }
  timeline.sort((a, b) => (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0));
  const upcoming = workspace.goals
    .filter(
      (goal) =>
        goal.followUp?.threadId === threadId &&
        goal.followUp.state !== "acknowledged" &&
        !goal.completed,
    )
    .sort((a, b) => {
      const first = a.followUp!;
      const second = b.followUp!;
      return (
        Number(second.state === "due") - Number(first.state === "due") ||
        Number(first.state === "paused") - Number(second.state === "paused") ||
        Date.parse(first.nextAt) - Date.parse(second.nextAt)
      );
    });
  return {
    proposals: activity.proposals,
    links: activity.links,
    archived: workspace.chats.some((row) => row.threadId === threadId && row.archived),
    attention,
    running,
    timeline,
    upcoming,
  };
}

export function projectChoices(
  environmentId: EnvironmentId,
  projects: readonly (AssistantProject & {
    readonly environmentId: EnvironmentId;
    readonly archivedAt?: unknown;
    readonly deletedAt?: unknown;
    readonly isScratch?: boolean;
  })[],
): AssistantProject[] {
  return projects
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        project.archivedAt == null &&
        project.deletedAt == null &&
        !project.isScratch &&
        !isPavraInternalProject(project.id),
    )
    .map(({ id, title }) => ({ id, title }));
}

export function sourceKey(source: PavraSource) {
  return source.kind === "message"
    ? JSON.stringify([source.threadId, source.messageId])
    : source.taskId;
}

export function clipped(text: string, limit: number) {
  const value = text.trim();
  if (value.length <= limit) return value;
  const end = limit - 1;
  const cut = value.charCodeAt(end - 1);
  return value.slice(0, cut >= 0xd800 && cut <= 0xdbff ? end - 1 : end).trimEnd() + "…";
}

export function saveChange(
  source: PavraSource,
  text: string,
  saved: boolean,
): PavraWorkspaceChange {
  return saved
    ? { action: "unsave", source }
    : { action: "save", source, text: clipped(text, 500) };
}

function reactionChange(
  source: Extract<PavraSource, { kind: "message" }>,
  reaction: string | null,
): PavraWorkspaceChange | null {
  if (reaction === null) return { action: "unreact", source };
  const emoji = PavraReaction.literals.find((value) => value === reaction);
  return emoji ? { action: "react", source, reaction: emoji } : null;
}

export function workspaceActions(
  threadId: ThreadId,
  workspace: PavraWorkspace,
  openDrawer: () => void,
  openLibrary: () => void,
  submit: (change: PavraWorkspaceChange) => Promise<boolean>,
  edit: (editor: WorkspaceEditor) => void,
): AssistantActions {
  const reactions = new Map<string, PavraReaction>();
  const saved = new Set(
    workspace.saved.flatMap(({ source }) =>
      source.kind === "message" && source.threadId === threadId ? [source.messageId] : [],
    ),
  );
  for (const { source, reaction } of workspace.reactions) {
    if (source.kind === "message" && source.threadId === threadId)
      reactions.set(source.messageId, reaction);
  }
  const side = workspace.chats.find((chat) => chat.threadId === threadId);
  const activeSpace = side?.spaceId
    ? workspace.spaces.find((space) => space.id === side.spaceId)
    : undefined;
  return {
    editIdentity: () => edit(side ? { type: "chat", chat: side } : { type: "rename" }),
    openDrawer,
    openLibrary,
    displayName: workspace.displayName,
    chatTitle: side?.title ?? null,
    activeSpaceTitle: activeSpace?.title ?? null,
    reactionFor: (id) => reactions.get(id) ?? null,
    isSaved: (messageId) => saved.has(messageId),
    toggleSave: (messageId, text) => {
      void submit(saveChange({ kind: "message", threadId, messageId }, text, saved.has(messageId)));
    },
    react: ({ messageId, reaction }) => {
      const change = reactionChange({ kind: "message", threadId, messageId }, reaction);
      if (change) void submit(change);
    },
  };
}

export interface AssistantActivity {
  readonly source: PavraSource;
  readonly text: string;
  readonly focus?: "question" | "waiting" | "saved";
  readonly updatedAt: string | null;
  readonly task?: PavraTaskSummary;
  readonly saved: boolean;
}

export function ideaPreview(
  entry: AssistantActivity,
  labels: { readonly reviewSaved: string; readonly reviewWaiting: string },
) {
  const text = entry.text.trim();
  if (entry.focus === "question") {
    const question = /[^\n。！？?!]+[?？]$/u.exec(text);
    if (question) {
      return {
        title: question[0]
          .replace(/^#{1,6}\s+/u, "")
          .replace(/\*\*/gu, "")
          .trim(),
        detail: text.slice(0, question.index).trim(),
      };
    }
  }
  return {
    title: entry.focus === "waiting" ? labels.reviewWaiting : labels.reviewSaved,
    detail: text,
  };
}
export interface AssistantFile {
  readonly attachment: ChatAttachment;
  readonly media: boolean;
  readonly source: Extract<PavraSource, { kind: "message" }>;
}
export interface AssistantMessage {
  readonly id: string;
  readonly itemId?: TurnItemId;
  readonly text: string;
  readonly updatedAt: string;
  readonly role: "user" | "assistant";
  readonly attachments: readonly ChatAttachment[];
  readonly sourceThreadId: ThreadId;
  readonly streaming: boolean;
}

export function assistantMessages(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
): AssistantMessage[] {
  const messages: AssistantMessage[] = [];
  for (const row of rows) {
    const { item, sourceThreadId } = row;
    if (
      !isLocalWorkspaceMessage(row, sourceThreadId) ||
      (item.type !== "assistant_message" && item.type !== "user_message")
    )
      continue;
    const assistant = item.type === "assistant_message";
    messages.push({
      id: item.messageId,
      itemId: row.sourceItemId,
      text: item.text,
      sourceThreadId,
      updatedAt: DateTime.formatIso(item.updatedAt),
      role: assistant ? "assistant" : "user",
      streaming: assistant && item.streaming,
      attachments: item.attachments ?? [],
    });
  }
  return messages;
}

export function workspaceContent(
  threadId: ThreadId,
  workspace: PavraWorkspace,
  messages: readonly AssistantMessage[],
  tasks: readonly PavraTaskSummary[],
) {
  const entries = new Map<string, AssistantActivity>();
  const files = new Map<string, AssistantFile>();
  const saved = new Map(workspace.saved.map((row) => [sourceKey(row.source), row]));
  let openQuestion: string | null = null;
  for (const message of messages) {
    if (message.sourceThreadId !== threadId || message.streaming) continue;
    openQuestion = null;
    const source = { kind: "message", threadId, messageId: message.id } as const;
    const key = sourceKey(source);
    for (const attachment of message.attachments) {
      files.set(attachment.id, {
        source,
        attachment,
        media: /^(?:image|video|audio)\//u.test(attachment.mimeType),
      });
    }
    if (message.role !== "assistant" || !message.text.trim()) continue;
    if (/[?？]\s*$/u.test(message.text)) openQuestion = key;
    entries.set(key, {
      source,
      text: clipped(message.text, 500),
      updatedAt: message.updatedAt,
      saved: saved.has(key),
    });
  }
  // Only pass summaries from the subscription keyed by this exact thread.
  if (workspaceMatchesThread(workspace, threadId)) {
    for (const task of tasks) {
      if (task.status !== "completed" && task.status !== "failed" && task.status !== "waiting")
        continue;
      const source = { kind: "task", taskId: task.id } as const;
      entries.set(task.id, {
        source,
        text: task.reportPreview ? task.title + "\n" + task.reportPreview : task.title,
        updatedAt: task.updatedAt,
        task,
        saved: saved.has(task.id),
      });
    }
  }
  // An explicitly saved excerpt can outlive a page of history. It does not confer access to the original.
  for (const [key, record] of saved) {
    if (entries.has(key)) continue;
    entries.set(key, { ...record, saved: true });
  }
  const feed = Array.from(entries.values())
    .reverse()
    .sort(
      (a, b) =>
        (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0),
    );
  return {
    feed,
    ideas: feed.flatMap<AssistantActivity>((entry) => {
      if (entry.task?.status === "waiting") return [{ ...entry, focus: "waiting" }];
      if (entry.source.kind === "message" && sourceKey(entry.source) === openQuestion)
        return [{ ...entry, focus: "question" }];
      return entry.saved ? [{ ...entry, focus: "saved" }] : [];
    }),
    files: Array.from(files.values()).reverse(),
  };
}

export type WorkspaceEditor =
  | { readonly type: "rename" }
  | {
      readonly type: "space";
      readonly space?: AssistantSpace;
      readonly draftTitle?: string;
      readonly onSaved?: () => void | Promise<void>;
    }
  | { readonly type: "chat"; readonly chat?: AssistantChat; readonly spaceId?: string }
  | {
      readonly type: "goal";
      readonly goal?: AssistantGoal;
      readonly parent?: AssistantGoal;
      readonly activity?: AssistantActivity;
      readonly newsDraft?: Pick<AssistantGoal, "title" | "detail">;
      readonly ideaDraft?: Pick<AssistantGoal, "title" | "detail">;
      readonly starterId?: GoalStarterId;
      readonly spaceId?: string;
      readonly onSaved?: () => void | Promise<void>;
    };

/**
 * Shared discuss prompt builder for goal creation/starters (Muse parity across Web & Mobile).
 * Compares BOTH title and detail against the starter template so deliberate deletions or
 * custom details with an empty title are never overwritten or dropped.
 */
export function buildStarterDiscussPrompt(input: {
  readonly title: string;
  readonly detail: string;
  readonly starter?: {
    readonly title: string;
    readonly detail: string;
    readonly discussPrompt: string;
  } | null;
  readonly fallbackPrompt: string;
}): string {
  const title = input.title.trim();
  const detail = input.detail.trim();
  if (
    input.starter &&
    title === input.starter.title.trim() &&
    detail === input.starter.detail.trim()
  ) {
    return input.starter.discussPrompt;
  }
  const lines = [title, detail].filter(Boolean);
  if (lines.length === 0) return input.fallbackPrompt;
  return `${input.fallbackPrompt}\n\n${lines.map((line) => `> ${line}`).join("\n")}`;
}

export function partitionedSidebarChats(chats: readonly AssistantChat[]): {
  readonly pinned: readonly AssistantChat[];
  readonly active: readonly AssistantChat[];
  readonly archived: readonly AssistantChat[];
} {
  const pinned: AssistantChat[] = [];
  const active: AssistantChat[] = [];
  const archived: AssistantChat[] = [];
  for (const chat of chats) {
    if (chat.archived) {
      archived.push(chat);
    } else if (chat.pinned) {
      pinned.push(chat);
    } else {
      active.push(chat);
    }
  }
  const activityMs = (chat: AssistantChat) =>
    Date.parse(chat.lastActivityAt ?? chat.updatedAt) || 0;
  pinned.sort(
    (a, b) => (a.pinOrder ?? 9999) - (b.pinOrder ?? 9999) || activityMs(b) - activityMs(a),
  );
  active.sort((a, b) => activityMs(b) - activityMs(a));
  archived.sort((a, b) => activityMs(b) - activityMs(a));
  return { pinned, active, archived };
}

// A background save can advance the revision without changing the open editor's target.
export function workspaceEditConflict(
  workspace: PavraWorkspace,
  editor: WorkspaceEditor,
  initial: Pick<PavraWorkspace, "displayName" | "preferences">,
): WorkspaceEditor | "missing" | null {
  switch (editor.type) {
    case "rename":
      return initial.displayName === workspace.displayName &&
        initial.preferences === workspace.preferences
        ? null
        : editor;
    case "space": {
      const previous = editor.space;
      if (!previous) return null;
      const space = workspace.spaces.find((row) => row.id === previous.id);
      if (!space) return "missing";
      return previous.title === space.title && previous.projectId === space.projectId
        ? null
        : { type: "space", space };
    }
    case "chat": {
      const previous = editor.chat;
      if (!previous) return null;
      const chat = workspace.chats.find((row) => row.threadId === previous.threadId);
      if (!chat) return "missing";
      return previous.title === chat.title &&
        previous.spaceId === chat.spaceId &&
        previous.archived === chat.archived
        ? null
        : { type: "chat", chat };
    }
    case "goal": {
      const previous = editor.goal;
      if (!previous && editor.parent) {
        const parent = workspace.goals.find((row) => row.id === editor.parent?.id);
        if (!workspace.goalTracking || !parent || parent.completed || parent.parentId)
          return "missing";
        return parent.spaceId === editor.parent.spaceId && parent.title === editor.parent.title
          ? null
          : { type: "goal", parent };
      }
      if (!previous) return null;
      const goal = workspace.goals.find((row) => row.id === previous.id);
      if (!goal) return "missing";
      return previous.title === goal.title &&
        previous.detail === goal.detail &&
        previous.spaceId === goal.spaceId &&
        previous.parentId === goal.parentId &&
        sameReminder(previous, goal) &&
        previous.completed === goal.completed &&
        (previous.source && sourceKey(previous.source)) === (goal.source && sourceKey(goal.source))
        ? null
        : { type: "goal", goal };
    }
  }
}

function canReplayChange(
  before: PavraWorkspace,
  after: PavraWorkspace,
  change: PavraWorkspaceChange,
) {
  if (before.mainThreadId !== after.mainThreadId || after.revision <= before.revision) return false;
  if (
    "spaceId" in change &&
    change.spaceId !== null &&
    !after.spaces.some((row) => row.id === change.spaceId)
  )
    return false;
  switch (change.action) {
    case "saveResult":
    case "linkResult":
    case "removeResult":
    case "setGoalWatch":
    case "controlGoalWatch":
    case "decidePlan":
    case "goalTask":
    case "reorderGoal":
      return false;
    case "rename":
      return !workspaceEditConflict(after, { type: "rename" }, before);
    case "space":
    case "removeSpace": {
      const space = before.spaces.find((entry) => entry.id === change.id);
      if (change.action === "removeSpace") return false;
      return space
        ? !workspaceEditConflict(after, { type: "space", space }, before)
        : !after.spaces.some((row) => row.id === change.id);
    }
    case "chat": {
      const chat = before.chats.find((entry) => entry.threadId === change.threadId);
      return !!chat && !workspaceEditConflict(after, { type: "chat", chat }, before);
    }
    case "newChat":
      return !after.chats.some((row) => row.threadId === createdChatId(change));
    case "planGoal":
    case "goalReminder":
    case "goal":
    case "removeGoal": {
      if ((change.action === "planGoal" || change.action === "goalReminder") && !after.goalTracking)
        return false;
      if (
        change.action === "planGoal" &&
        change.parentId &&
        !after.goals.some(
          (row) => row.id === change.parentId && !row.completed && row.spaceId === change.spaceId,
        )
      )
        return false;
      const goal = before.goals.find((entry) => entry.id === change.id);
      return goal
        ? !workspaceEditConflict(after, { type: "goal", goal }, before) &&
            (change.action !== "goalReminder" ||
              after.goals.find((row) => row.id === change.id)?.updatedAt === goal.updatedAt)
        : (change.action === "goal" || change.action === "planGoal") &&
            !after.goals.some((row) => row.id === change.id);
    }
    case "react":
    case "unreact": {
      const read = (workspace: PavraWorkspace) =>
        workspace.reactions.find((entry) => sourceKey(entry.source) === sourceKey(change.source))
          ?.reaction;
      return read(before) === read(after);
    }
    case "save":
    case "unsave": {
      const read = (workspace: PavraWorkspace) =>
        workspace.saved.find((entry) => sourceKey(entry.source) === sourceKey(change.source));
      const old = read(before);
      const current = read(after);
      return old?.text === current?.text && old?.updatedAt === current?.updatedAt;
    }
    case "setWorkerHandoffMode":
      return before.workerHandoffMode === after.workerHandoffMode;
    case "markChatSeen":
    case "pinChat":
      return true;
    case "setGoalMeta": {
      const oldGoal = before.goals.find((entry) => entry.id === change.id);
      const nextGoal = after.goals.find((entry) => entry.id === change.id);
      if (!oldGoal || !nextGoal) return false;
      return (
        oldGoal.origin === nextGoal.origin &&
        oldGoal.category === nextGoal.category &&
        oldGoal.status === nextGoal.status &&
        oldGoal.completed === nextGoal.completed &&
        oldGoal.updatedAt === nextGoal.updatedAt
      );
    }
    case "deleteChat":
      return false;
  }
}

// The command queue serializes writes, but two taps can capture the same snapshot.
export async function saveWorkspaceChange(
  initial: PavraWorkspace,
  change: PavraWorkspaceChange,
  latest: () => PavraWorkspace | null,
  write: (revision: number) => Promise<boolean>,
) {
  if (await write(initial.revision)) return true;
  const next = latest();
  return !!next && canReplayChange(initial, next, change) && (await write(next.revision));
}

export function initialWorkspaceForm(workspace: PavraWorkspace, editor: WorkspaceEditor) {
  const quote = editor.type === "goal" && editor.activity?.saved ? editor.activity.text : "";
  const title =
    editor.type === "rename"
      ? workspace.displayName
      : editor.type === "space"
        ? (editor.space?.title ?? clipped(editor.draftTitle ?? "", 80))
        : editor.type === "chat"
          ? editor.chat?.title
          : (editor.goal?.title ??
            editor.newsDraft?.title ??
            editor.ideaDraft?.title ??
            clipped(quote.split("\n")[0] ?? "", 120));
  return {
    title: title ?? "",
    detail:
      editor.type === "goal"
        ? (editor.goal?.detail ?? editor.newsDraft?.detail ?? editor.ideaDraft?.detail ?? quote)
        : editor.type === "rename"
          ? workspace.preferences
          : "",
    projectId: editor.type === "space" ? (editor.space?.projectId ?? null) : null,
    spaceId:
      editor.type === "chat"
        ? (editor.chat?.spaceId ?? editor.spaceId ?? null)
        : editor.type === "goal"
          ? (editor.goal?.spaceId ?? editor.parent?.spaceId ?? editor.spaceId ?? null)
          : null,
  };
}

export function formChange(
  editor: WorkspaceEditor,
  form: ReturnType<typeof initialWorkspaceForm>,
  id: string,
  schedule?: PavraGoalSchedule | null,
  goalMeta?: {
    readonly category?: string | null;
    readonly origin?: "user_goal" | "assistant_tracking";
  },
): PavraWorkspaceChange {
  const title = form.title.trim();
  switch (editor.type) {
    case "rename":
      return { action: "rename", displayName: title, preferences: form.detail.trim() };
    case "space":
      return { action: "space", id: editor.space?.id ?? id, title, projectId: form.projectId };
    case "goal": {
      const goal = {
        id: editor.goal?.id ?? id,
        title,
        detail: form.detail.trim(),
        source: editor.goal?.source ?? editor.activity?.source ?? null,
        completed: editor.goal?.completed ?? false,
        spaceId: form.spaceId,
        ...(goalMeta?.category !== undefined ? { category: goalMeta.category } : {}),
        ...(goalMeta?.origin !== undefined ? { origin: goalMeta.origin } : {}),
      };
      return editor.parent || schedule
        ? {
            action: "planGoal",
            ...goal,
            ...(editor.parent && { parentId: editor.parent.id }),
            ...(schedule && { schedule }),
          }
        : { action: "goal", ...goal };
    }
    case "chat":
      return editor.chat
        ? {
            action: "chat",
            threadId: editor.chat.threadId,
            title,
            spaceId: form.spaceId,
            archived: editor.chat.archived,
          }
        : { action: "newChat", id, title, spaceId: form.spaceId };
  }
}

export function createdChatId(change: PavraWorkspaceChange) {
  return change.action === "newChat" ? ThreadId.make(PAVRA_SIDE_CHAT_PREFIX + change.id) : null;
}

export function workspaceDrawerRows(
  workspace: PavraWorkspace,
  spaceId: string | null,
  search: string,
  showArchived: boolean,
  unreadOnly = false,
) {
  const space = workspace.spaces.find((item) => item.id === spaceId);
  const query = search.trim();
  const matches = (title: string) => !query || countThreadSearchOccurrences(title, query) > 0;
  const inSpace = workspace.chats.filter((item) => !space || item.spaceId === space.id);
  const hasArchive = inSpace.some((chat) => chat.archived);
  const archived = hasArchive && showArchived;
  const unreadChatCount = inSpace.filter((chat) => !chat.archived && chat.unread === true).length;
  const filterUnread = !archived && unreadOnly && unreadChatCount > 0;
  const chats = inSpace.filter(
    (chat) =>
      chat.archived === archived && (!filterUnread || chat.unread === true) && matches(chat.title),
  );
  const spaces = space ? [] : workspace.spaces.filter((item) => matches(item.title));
  const goals = space
    ? workspace.goals.filter(
        (goal) => goal.spaceId === space.id && (matches(goal.title) || matches(goal.detail)),
      )
    : [];
  return {
    space,
    spaces,
    goals,
    chats,
    hasArchive,
    archived,
    unreadChatCount,
    unreadOnly: filterUnread,
    emptySearch: Boolean(query) && !chats.length && !goals.length && !spaces.length,
  };
}

export function toggleGoal(goal: AssistantGoal): PavraWorkspaceChange {
  const { id, title, detail, completed, spaceId, source } = goal;
  return { action: "goal", id, title, detail, spaceId, source, completed: !completed };
}

export function workspaceEditAction(
  editor: WorkspaceEditor,
  action: "remove" | "archive",
): PavraWorkspaceChange | null {
  if (action === "archive" && editor.type === "chat" && editor.chat) {
    const { threadId, spaceId, title, archived } = editor.chat;
    return { action: "chat", threadId, spaceId, title, archived: !archived };
  }
  if (action === "remove" && editor.type === "space" && editor.space)
    return { action: "removeSpace", id: editor.space.id };
  if (action === "remove" && editor.type === "goal" && editor.goal)
    return { action: "removeGoal", id: editor.goal.id };
  return null;
}

export function editorHeading(editor: WorkspaceEditor) {
  switch (editor.type) {
    case "rename":
      return "rename";
    case "space":
      return editor.space ? "editSpace" : "newSpace";
    case "chat":
      return editor.chat ? "editChat" : "newChat";
    case "goal":
      return editor.goal ? "editGoal" : editor.parent ? "newSubgoal" : "newGoal";
  }
}

export function discussionPrompt(
  copy: {
    readonly discussPrompt: string;
    readonly reviewSaved: string;
    readonly reviewWaiting: string;
    readonly savedExcerpt: string;
  },
  entry: AssistantActivity,
  workspace: PavraWorkspace,
) {
  const intro =
    entry.focus === "waiting"
      ? copy.reviewWaiting
      : entry.focus === "saved"
        ? copy.reviewSaved
        : copy.discussPrompt;
  const source = entry.source;
  const name =
    source.kind === "task"
      ? (entry.task?.machineName ?? copy.savedExcerpt)
      : source.threadId === workspace.mainThreadId
        ? workspace.displayName
        : (workspace.chats.find((chat) => chat.threadId === source.threadId)?.title ??
          copy.savedExcerpt);
  return intro + "\n\n> " + [name, entry.text].join("\n").replaceAll("\n", "\n> ");
}
