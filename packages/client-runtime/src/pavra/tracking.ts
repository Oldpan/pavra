import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import type { PavraJournal } from "@t3tools/contracts/pavraJournal";
import type {
  PavraGoalCheck,
  PavraGoalSchedule,
  PavraGoalWatch,
  PavraWorkResult,
} from "@t3tools/contracts/pavraWorkspace";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { defaultGoalSchedule } from "./goalTracking.ts";
import { resultFile, resultText } from "@t3tools/shared/pavra/results";
import { isQuiet } from "./journal.ts";
import {
  sourceKey,
  visibleResults,
  workspaceMatchesThread,
  type AssistantGoal,
  type AssistantMessage,
  type AssistantSession,
} from "./workspace.ts";

function conversation(session: AssistantSession) {
  const {
    workspace,
    threadRef: { threadId },
  } = session;
  if (!workspaceMatchesThread(workspace, threadId)) return null;
  return {
    workspace,
    archived: workspace.chats.some((c) => c.threadId === threadId && c.archived),
  };
}

export function goalTrackingFor(session: AssistantSession, goalId: string) {
  const scope = conversation(session);
  const workspace = scope?.workspace;
  const goal = workspace?.goals.find((item) => item.id === goalId);
  const tracking = goal ? workspace?.tracking : undefined;
  const activity = goal ? workspace?.activity : undefined;
  const checks =
    tracking?.checks
      .filter((row) => row.goalId === goalId)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) ?? [];
  return {
    watch: tracking?.watches.find((row) => row.goalId === goalId) ?? null,
    checks,
    latest: checks[0] ?? null,
    results: goal ? visibleResults(session).filter((row) => row.goalId === goalId) : [],
    links: session.tasksSupported
      ? (activity?.links.filter((row) => row.goalId === goalId) ?? [])
      : [],
    events:
      activity?.events
        .filter((row) => row.goalId === goalId && (!row.taskId || session.tasksSupported))
        .sort((a, b) => b.revision - a.revision) ?? [],
    children: goal ? (workspace?.goals.filter((row) => row.parentId === goalId) ?? []) : [],
    canChange: !!tracking && !scope?.archived && !goal?.completed,
  };
}

export function upcomingWatches(session: AssistantSession) {
  const scope = conversation(session);
  const tracking = scope?.workspace.tracking;
  if (!scope || !tracking) return [];
  const goals = new Map(scope.workspace.goals.filter((g) => !g.completed).map((g) => [g.id, g]));
  const rows: { goal: AssistantGoal; watch: PavraGoalWatch }[] = [];
  for (const watch of tracking.watches) {
    const goal = goals.get(watch.goalId);
    if (goal) rows.push({ goal, watch });
  }
  return rows.sort(
    (a, b) =>
      Number(a.watch.paused) - Number(b.watch.paused) ||
      Date.parse(a.watch.nextAt) - Date.parse(b.watch.nextAt),
  );
}

// Watch alerts, like explicit follow-ups, respect quiet hours even after a reconnect.
export function visibleWatchAlert(
  session: AssistantSession,
  journal: PavraJournal,
  localMinutes: number,
): AssistantGoal | null {
  if (
    journal.threadId !== session.threadRef.threadId ||
    isQuiet(journal, localMinutes) ||
    conversation(session)?.archived
  )
    return null;
  let first: { at: string; goal: AssistantGoal } | null = null;
  for (const { goal, watch } of upcomingWatches(session)) {
    if (
      !watch.paused &&
      watch.alertAt &&
      (!first || Date.parse(watch.alertAt) < Date.parse(first.at))
    )
      first = { at: watch.alertAt, goal };
  }
  return first?.goal ?? null;
}

export type ResultCandidate = Omit<PavraWorkResult, "id" | "goalId" | "updatedAt"> & {
  readonly updatedAt: string | null;
};
export function resultCandidateKey({
  source,
  attachmentId,
}: Pick<ResultCandidate, "source" | "attachmentId">) {
  return JSON.stringify([sourceKey(source), attachmentId]);
}

// Candidates are suggestions, not stored excerpts. Only an explicit save sends the source id.
export function resultCandidates(
  session: AssistantSession,
  messages: readonly AssistantMessage[],
  reports: readonly PavraTaskSummary[],
): ResultCandidate[] {
  const scope = conversation(session);
  if (!scope?.workspace.results || scope.archived) return [];
  const seen = new Set(scope.workspace.results.items.map(resultCandidateKey));
  const candidates: ResultCandidate[] = [];
  function add(candidate: ResultCandidate) {
    const key = resultCandidateKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  }
  const threadId = session.threadRef.threadId;
  for (const message of messages) {
    if (!message.itemId || message.streaming || message.sourceThreadId !== threadId) continue;
    const source = {
      kind: "message" as const,
      threadId,
      messageId: message.id,
      itemId: message.itemId,
    };
    const updatedAt = message.updatedAt;
    for (const attachment of message.attachments)
      add({ source, updatedAt, ...resultFile(attachment) });
    if (message.role === "assistant" && message.text.trim()) {
      add({ source, updatedAt, kind: "message", ...resultText(message.text) });
    }
  }
  if (session.tasksSupported) {
    for (const task of reports) {
      if (!task.reportPreview?.trim()) continue;
      add({
        source: { kind: "task", taskId: task.id },
        updatedAt: task.updatedAt,
        kind: "report",
        ...resultText(task.reportPreview, task.title),
      });
    }
  }
  return candidates.sort(
    (a, b) =>
      (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0),
  );
}

type WatchStaleDays = PavraGoalWatch["staleDays"];

export const WATCH_STALE_DAYS = [1, 3, 7] as const satisfies readonly WatchStaleDays[];
export const WATCH_REPEATS = [
  "daily",
  "weekly",
] as const satisfies readonly PavraGoalSchedule["repeat"][];

export interface WatchScheduleDraft {
  readonly schedule: PavraGoalSchedule;
  readonly staleDays: WatchStaleDays;
  readonly baseSignature: string;
}

export function watchSignature(watch: PavraGoalWatch | null): string {
  if (!watch) return "none";
  return JSON.stringify([
    watch.goalId,
    watch.schedule.startAt,
    watch.schedule.timeZone,
    watch.schedule.repeat,
    watch.nextAt,
    watch.paused,
    watch.staleDays,
    watch.alertAt ?? null,
  ]);
}

export function hasWatchConflict(baseSignature: string, liveWatch: PavraGoalWatch | null): boolean {
  return watchSignature(liveWatch) !== baseSignature;
}

export function createWatchDraft(
  watch: PavraGoalWatch | null,
  nowMs: number,
  fallbackTimeZone?: string,
): WatchScheduleDraft {
  const base = defaultGoalSchedule(nowMs);
  const timeZone = watch?.schedule.timeZone ?? fallbackTimeZone ?? base.timeZone;
  const repeat: "daily" | "weekly" = watch?.schedule.repeat === "weekly" ? "weekly" : "daily";
  const nextMs = watch ? Date.parse(watch.nextAt) : Number.NaN;
  const startAt = Number.isFinite(nextMs) && nextMs > nowMs ? watch!.nextAt : base.startAt;
  return {
    schedule: { startAt, timeZone, repeat },
    staleDays: watch?.staleDays ?? 3,
    baseSignature: watchSignature(watch),
  };
}

export interface GoalCheckEvidence {
  readonly kind: "failed" | "waiting" | "stalled" | "due" | "children";
  readonly count?: number;
  readonly completed?: number;
  readonly total?: number;
  readonly tone: "danger" | "warning" | "muted";
}

export function goalCheckEvidence(check: PavraGoalCheck): readonly GoalCheckEvidence[] {
  const items: GoalCheckEvidence[] = [];
  if (check.failed > 0) {
    items.push({ kind: "failed", count: check.failed, tone: "danger" });
  }
  if (check.waiting > 0) {
    items.push({ kind: "waiting", count: check.waiting, tone: "warning" });
  }
  if (check.stalled > 0) {
    items.push({ kind: "stalled", count: check.stalled, tone: "warning" });
  }
  if (check.reminderDue) {
    items.push({ kind: "due", tone: "warning" });
  }
  if (check.totalChildren > 0) {
    const completed = Math.max(0, check.totalChildren - check.openChildren);
    items.push({
      kind: "children",
      completed,
      total: check.totalChildren,
      tone: "muted",
    });
  }
  return items;
}

export function hasGoalCheckIssues(check: PavraGoalCheck): boolean {
  return check.failed > 0 || check.waiting > 0 || check.stalled > 0 || check.reminderDue;
}

export function keyedGoalChecks(
  checks: readonly PavraGoalCheck[],
): readonly { readonly key: string; readonly check: PavraGoalCheck }[] {
  const seen = new Map<string, number>();
  return checks.map((check) => {
    const base = `${check.at}:${check.scheduledFor ?? "manual"}:${check.progress}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: count === 0 ? base : `${base}#${count}`, check };
  });
}

export function formatResultDiscussionDraft(
  intro: string,
  result: Pick<PavraWorkResult, "title" | "preview">,
): string {
  const quote = [result.title.trim(), result.preview.trim()]
    .filter((line, index, list) => Boolean(line) && (index === 0 || line !== list[0]))
    .join("\n")
    .replaceAll("\n", "\n> ");
  return quote ? `${intro}\n\n> ${quote}` : intro;
}

// Preserve the schedule's wall clock when a different device edits a check.
// Both the Web date/time inputs and Android picker use these ISO local fields.
export function watchTimeFields(schedule: PavraGoalSchedule): string {
  const zoned = DateTime.makeZoned(schedule.startAt, { timeZone: schedule.timeZone });
  return Option.isSome(zoned) ? DateTime.formatIsoOffset(zoned.value).slice(0, 16) : "";
}

export function watchTimeInstant(fields: string, timeZone: string): string {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(fields)) return "";
  const zoned = DateTime.makeZoned(fields + ":00.000Z", {
    timeZone,
    adjustForTimeZone: true,
    disambiguation: "compatible",
  });
  // Reject nonexistent dates and spring gaps. Fall overlaps use the earlier offset.
  if (Option.isNone(zoned) || DateTime.formatIsoOffset(zoned.value).slice(0, 16) !== fields)
    return "";
  return DateTime.formatIso(zoned.value);
}

export interface GoalProgressSummary {
  readonly subgoals: {
    readonly done: number;
    readonly total: number;
    readonly percent: number;
  };
  readonly verdict: "completed" | "onTrack" | "atRisk" | "behind" | "unchecked";
  readonly evidence: readonly GoalCheckEvidence[];
  readonly checkedAt: string | null;
  readonly upcomingReminderAt: string | null;
  readonly linkedTasks: {
    readonly total: number;
    readonly active: number;
    readonly completed: number;
    readonly waiting: number;
    readonly failed: number;
    readonly recent: readonly {
      readonly id: string;
      readonly title: string;
      readonly workerName?: string;
      readonly status: PavraTaskSummary["status"];
      readonly reportPreview?: string;
      readonly updatedAt: string | null;
    }[];
  };
}

// Deterministic client-side Goal Briefing synthesized from local workspace state (0 LLM calls).
export function buildGoalProgressSummary(input: {
  readonly goal: AssistantGoal;
  readonly tracking: ReturnType<typeof goalTrackingFor>;
  readonly tasks: readonly PavraTaskSummary[];
}): GoalProgressSummary {
  const { goal, tracking, tasks } = input;
  const totalChildren = tracking.children.length;
  const doneChildren = tracking.children.filter((child) => child.completed).length;
  const percent = totalChildren > 0 ? Math.round((doneChildren * 100) / totalChildren) : 0;

  const verdict: GoalProgressSummary["verdict"] = goal.completed
    ? "completed"
    : (tracking.latest?.progress ?? "unchecked");
  const evidence = tracking.latest ? goalCheckEvidence(tracking.latest) : [];
  const checkedAt = tracking.latest?.at ?? null;

  const reminderCandidates: string[] = [];
  if (!goal.completed && goal.followUp && goal.followUp.state !== "paused") {
    reminderCandidates.push(goal.followUp.nextAt);
  }
  if (!goal.completed && tracking.watch && !tracking.watch.paused) {
    reminderCandidates.push(tracking.watch.nextAt);
  }
  const upcomingReminderAt =
    reminderCandidates.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

  const linkedTaskIds = new Set(tracking.links.map((link) => link.taskId));
  const matchedTasks = tasks
    .filter((task) => linkedTaskIds.has(task.id))
    .sort(
      (a, b) =>
        (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0),
    );
  let active = 0;
  let completed = 0;
  let waiting = 0;
  let failed = 0;
  for (const task of matchedTasks) {
    if (task.status === "completed") completed += 1;
    else if (task.status === "failed") failed += 1;
    else if (task.status === "waiting") waiting += 1;
    else if (task.status !== "cancelled") active += 1;
  }

  return {
    subgoals: { done: doneChildren, total: totalChildren, percent },
    verdict,
    evidence,
    checkedAt,
    upcomingReminderAt,
    linkedTasks: {
      total: Math.max(tracking.links.length, matchedTasks.length),
      active,
      completed,
      waiting,
      failed,
      recent: matchedTasks.slice(0, 3).map((task) => ({
        id: task.id,
        title: task.title,
        ...(task.workerName ? { workerName: task.workerName } : {}),
        status: task.status,
        ...(task.reportPreview ? { reportPreview: task.reportPreview } : {}),
        updatedAt: task.updatedAt,
      })),
    },
  };
}
