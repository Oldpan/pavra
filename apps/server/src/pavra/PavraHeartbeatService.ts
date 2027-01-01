import { type IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraSource } from "@t3tools/contracts/pavraWorkspace";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { isMissingFileError, type Binding } from "./assistantHome.ts";
import { assistantWorkspaceStore, type StoredWorkspace } from "./assistantWorkspace.ts";
import { chatPinStore, type StoredChatPins } from "./chatPinStore.ts";
import {
  defaultHeartbeatState,
  filterFreshHeartbeatFindings,
  fingerprintHeartbeatFinding,
  HeartbeatFindingCategorySchema,
  HeartbeatFindingUrgencySchema,
  heartbeatStore,
  parseHeartbeatMarkdown,
  type HeartbeatCandidateFinding,
  type HeartbeatStatus,
  type StoredHeartbeatState,
} from "./heartbeatStore.ts";
import {
  filterExcludedMemoryLines,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  redactMemorySecrets,
  textMatchesExclusionLookup,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { readDailyMemoryChunks, readStandingIdentityFile } from "./memoryStandingFiles.ts";
import {
  buildExclusionLookup,
  memoryVersionStore,
  mergeExclusionLookups,
  readExclusionEpoch,
  readMemoryPaused,
  type MemoryExclusionsStore,
} from "./memoryVersioning.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import {
  defineBackgroundTool,
  PavraBackgroundRunner,
  type BackgroundToolDefinition,
} from "./PavraBackgroundRunner.ts";
import { PavraProactiveService } from "./PavraProactiveService.ts";
import { routineReportModeStore, routinesStore } from "./routinesStore.ts";
import { pruneCoordinatorLocalTasks, taskLedger } from "./taskLedger.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";

export interface HeartbeatRunOutcome {
  readonly status: HeartbeatStatus;
  readonly reason: string;
  readonly freshFindings: readonly HeartbeatCandidateFinding[];
  readonly totalEvaluatedFindings: number;
  readonly state: StoredHeartbeatState;
  readonly usedModel: boolean;
}

export class PavraHeartbeatService extends Context.Service<
  PavraHeartbeatService,
  {
    readonly runDue: Effect.Effect<void>;
    readonly runNow: (
      threadId: ThreadId,
    ) => Effect.Effect<HeartbeatRunOutcome, OrchestrationDispatchCommandError>;
    readonly getStatus: (bindingId: string) => Effect.Effect<StoredHeartbeatState>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/pavra/PavraHeartbeatService") {}

const HEARTBEAT_IDLE_RETRY_MS = 5 * 60_000;

const HeartbeatLlmOutputSchema = Schema.Struct({
  status: Schema.Literals(["quiet", "actionable"]),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  findings: Schema.Array(
    Schema.Struct({
      category: HeartbeatFindingCategorySchema,
      urgency: HeartbeatFindingUrgencySchema,
      key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(140)),
      detail: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
      originThreadId: Schema.optionalKey(ThreadId),
    }),
  ).check(Schema.isMaxLength(10)),
});
const decodeHeartbeatLlmOutput = Schema.decodeUnknownOption(HeartbeatLlmOutputSchema);
const decodeEmptyArgs = Schema.decodeUnknownOption(Schema.Struct({}));
const decodeMemoryQueryArgs = Schema.decodeUnknownOption(
  Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  }),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function sanitizeSignalText(
  raw: string,
  exclusions: ExclusionLookup,
  maxChars: number,
): string | null {
  const redacted = redactMemorySecrets(raw.replace(/\s+/gu, " ").trim()).text;
  if (!redacted) return null;
  if (
    matchesExcludedContentHash(raw, exclusions.contentHashes, exclusions.legacyContentHashes) ||
    matchesExcludedContentHash(
      redacted,
      exclusions.contentHashes,
      exclusions.legacyContentHashes,
    ) ||
    textMatchesExclusionLookup(raw, exclusions) ||
    textMatchesExclusionLookup(redacted, exclusions)
  ) {
    return null;
  }
  const filtered = filterExcludedMemoryLines(redacted, exclusions);
  if (filtered.removedCount > 0) return null;
  const cleaned = filtered.content.trim();
  if (!cleaned) return null;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function isAnyHandleExcluded(lookup: ExclusionLookup, handles: readonly string[]): boolean {
  if (handles.length === 0 || lookup.sourceHandleHashes.size === 0) return false;
  return handles.some((h) => lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)));
}

function goalExclusionHandles(goal: {
  readonly id: string;
  readonly source: PavraSource | null;
}): readonly string[] {
  const handles = [`goal:${goal.id}`];
  if (goal.source?.kind === "message") {
    handles.push(
      `message:${goal.source.threadId}:${goal.source.messageId}`,
      `chat:${goal.source.threadId}:${goal.source.messageId}`,
    );
  } else if (goal.source?.kind === "task") {
    handles.push(`task:${goal.source.taskId}`);
  }
  return handles;
}

function isTextExcluded(raw: string, exclusions: ExclusionLookup): boolean {
  const redacted = redactMemorySecrets(raw.replace(/\s+/gu, " ").trim()).text;
  if (!redacted) return false;
  if (
    matchesExcludedContentHash(raw, exclusions.contentHashes, exclusions.legacyContentHashes) ||
    matchesExcludedContentHash(
      redacted,
      exclusions.contentHashes,
      exclusions.legacyContentHashes,
    ) ||
    textMatchesExclusionLookup(raw, exclusions) ||
    textMatchesExclusionLookup(redacted, exclusions)
  ) {
    return true;
  }
  return filterExcludedMemoryLines(redacted, exclusions).removedCount > 0;
}

function heartbeatExclusionsScopeKey(
  storeData: MemoryExclusionsStore,
  scopeThreadId?: ThreadId,
): string {
  const targetThreadScope = scopeThreadId ? `thread:${scopeThreadId}` : null;
  return storeData.exclusions
    .filter((entry) =>
      targetThreadScope === null
        ? !entry.scopeKey.startsWith("thread:")
        : entry.scopeKey === targetThreadScope || !entry.scopeKey.startsWith("thread:"),
    )
    .map(
      (entry) =>
        `${entry.scopeKey}:${entry.id}:${entry.contentHash ?? ""}:${entry.sourceHandleHash ?? ""}:${entry.createdAt}`,
    )
    .sort()
    .join("|");
}

interface HeartbeatSignalBundle {
  readonly goals: readonly {
    readonly id: string;
    readonly title: string;
    readonly dueReminder: boolean;
    readonly sourceOriginThreadId?: ThreadId;
    readonly reminderOriginThreadId?: ThreadId;
    readonly watchOriginThreadId?: ThreadId;
    readonly progress?: string;
    readonly stalledTasks: number;
    readonly failedTasks: number;
    readonly waitingTasks: number;
    readonly hasAlert: boolean;
  }[];
  readonly tasks: readonly {
    readonly id: string;
    readonly originThreadId: ThreadId;
    readonly workerName?: string;
    readonly title: string;
    readonly status: string;
    readonly pendingAttention?: string;
    readonly machineId: string;
    readonly resultSnippet?: string;
  }[];
  readonly routines: readonly {
    readonly id: string;
    readonly originThreadId: ThreadId;
    readonly title: string;
    readonly machineName: string;
    readonly paused: boolean;
    readonly latestOutcome?: string;
    readonly latestFailedUnacked: boolean;
    readonly latestRunAt?: string;
    readonly lastChangedAt?: string;
  }[];
  readonly machines: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: "coordinator" | "member";
  }[];
}

function collectHeartbeatContributingSideChats(
  signals: HeartbeatSignalBundle,
  mainThreadId: ThreadId,
): ReadonlySet<ThreadId> {
  const sides = new Set<ThreadId>();
  const add = (tid?: ThreadId) => {
    if (tid !== undefined && tid !== mainThreadId) sides.add(tid);
  };
  for (const task of signals.tasks) add(task.originThreadId);
  for (const routine of signals.routines) add(routine.originThreadId);
  for (const goal of signals.goals) {
    add(goal.sourceOriginThreadId);
    add(goal.reminderOriginThreadId);
    add(goal.watchOriginThreadId);
  }
  return sides;
}

function resolveHeartbeatLlmFindingOrigin(
  item: {
    readonly category: HeartbeatCandidateFinding["category"];
    readonly key: string;
    readonly title: string;
    readonly detail: string;
    readonly originThreadId?: ThreadId | undefined;
  },
  signals: HeartbeatSignalBundle,
  mainThreadId: ThreadId,
  contributingSideChats: ReadonlySet<ThreadId>,
): ThreadId | undefined {
  if (
    item.originThreadId !== undefined &&
    item.originThreadId !== mainThreadId &&
    contributingSideChats.has(item.originThreadId)
  ) {
    return item.originThreadId;
  }
  const haystack = `${item.key} ${item.title} ${item.detail}`.toLowerCase();
  for (const task of signals.tasks) {
    if (task.originThreadId === mainThreadId) continue;
    if (
      haystack.includes(task.id.toLowerCase()) ||
      (task.workerName && haystack.includes(task.workerName.toLowerCase())) ||
      (task.title.length >= 4 && haystack.includes(task.title.toLowerCase()))
    ) {
      return task.originThreadId;
    }
  }
  for (const routine of signals.routines) {
    if (routine.originThreadId === mainThreadId) continue;
    if (
      haystack.includes(routine.id.toLowerCase()) ||
      (routine.title.length >= 4 && haystack.includes(routine.title.toLowerCase()))
    ) {
      return routine.originThreadId;
    }
  }
  for (const goal of signals.goals) {
    const goalSide =
      goal.reminderOriginThreadId && goal.reminderOriginThreadId !== mainThreadId
        ? goal.reminderOriginThreadId
        : goal.watchOriginThreadId && goal.watchOriginThreadId !== mainThreadId
          ? goal.watchOriginThreadId
          : goal.sourceOriginThreadId && goal.sourceOriginThreadId !== mainThreadId
            ? goal.sourceOriginThreadId
            : undefined;
    if (!goalSide) continue;
    if (
      haystack.includes(goal.id.toLowerCase()) ||
      (goal.title.length >= 4 && haystack.includes(goal.title.toLowerCase()))
    ) {
      return goalSide;
    }
  }
  if (item.category === "task") {
    const taskOrigins = new Set(signals.tasks.map((t) => t.originThreadId));
    if (taskOrigins.size === 1) {
      const only = taskOrigins.values().next().value;
      if (only && only !== mainThreadId) return only;
    }
  } else if (item.category === "routine") {
    const routineOrigins = new Set(signals.routines.map((r) => r.originThreadId));
    if (routineOrigins.size === 1) {
      const only = routineOrigins.values().next().value;
      if (only && only !== mainThreadId) return only;
    }
  } else if (item.category === "goal" || item.category === "reminder") {
    const goalOrigins = new Set<ThreadId>();
    for (const g of signals.goals) {
      if (g.reminderOriginThreadId) goalOrigins.add(g.reminderOriginThreadId);
      if (g.watchOriginThreadId) goalOrigins.add(g.watchOriginThreadId);
      if (g.sourceOriginThreadId) goalOrigins.add(g.sourceOriginThreadId);
    }
    if (goalOrigins.size === 1) {
      const only = goalOrigins.values().next().value;
      if (only && only !== mainThreadId) return only;
    }
  }
  return undefined;
}

function buildDeterministicHeartbeatFindings(
  signals: HeartbeatSignalBundle,
  mainThreadId: ThreadId,
  lookupFor: (originThreadId?: ThreadId) => ExclusionLookup,
): readonly HeartbeatCandidateFinding[] {
  const findings: HeartbeatCandidateFinding[] = [];
  const push = (
    category: HeartbeatCandidateFinding["category"],
    urgency: HeartbeatCandidateFinding["urgency"],
    stableKey: string,
    title: string,
    detail: string,
    originThreadId?: ThreadId,
  ) => {
    const exclusions = lookupFor(originThreadId);
    const safeTitle = sanitizeSignalText(title, exclusions, 140);
    const safeDetail = sanitizeSignalText(detail, exclusions, 400);
    if (!safeTitle || !safeDetail) return;
    const sideOrigin =
      originThreadId !== undefined && originThreadId !== mainThreadId ? originThreadId : undefined;
    findings.push({
      fingerprint: fingerprintHeartbeatFinding(category, stableKey, safeDetail),
      category,
      urgency,
      title: safeTitle,
      detail: safeDetail,
      ...(sideOrigin !== undefined ? { originThreadId: sideOrigin } : {}),
    });
  };

  for (const task of signals.tasks) {
    if (task.status === "failed") {
      push(
        "task",
        "urgent",
        `task-failed:${task.id}`,
        `Task failed: ${task.title}`,
        task.resultSnippet ?? `Worker ${task.workerName ?? task.id.slice(0, 8)} failed.`,
        task.originThreadId,
      );
    } else if (task.status === "waiting") {
      push(
        "task",
        "urgent",
        `task-waiting:${task.id}:${task.pendingAttention ?? "approval"}`,
        `Task needs ${task.pendingAttention ?? "approval"}: ${task.title}`,
        `Worker ${task.workerName ?? task.id.slice(0, 8)} is waiting for your decision.`,
        task.originThreadId,
      );
    }
  }

  for (const goal of signals.goals) {
    if (goal.dueReminder) {
      push(
        "reminder",
        "normal",
        `goal-reminder:${goal.id}`,
        `Overdue reminder: ${goal.title}`,
        `Goal reminder for "${goal.title}" is due.`,
        goal.reminderOriginThreadId ?? goal.sourceOriginThreadId,
      );
    }
    if (goal.hasAlert || goal.progress === "behind" || goal.progress === "atRisk") {
      push(
        "goal",
        goal.progress === "behind" ? "urgent" : "normal",
        `goal-status:${goal.id}:${goal.progress ?? "alert"}`,
        `Goal ${goal.progress === "atRisk" ? "at risk" : "behind"}: ${goal.title}`,
        `${goal.stalledTasks} stalled, ${goal.failedTasks} failed, ${goal.waitingTasks} waiting task(s).`,
        goal.watchOriginThreadId ?? goal.sourceOriginThreadId,
      );
    }
  }

  for (const routine of signals.routines) {
    if (routine.latestFailedUnacked) {
      push(
        "routine",
        "urgent",
        `routine-failed:${routine.id}:${routine.latestRunAt ?? ""}`,
        `Routine failed: ${routine.title}`,
        `Scheduled routine on ${routine.machineName} failed to dispatch.`,
        routine.originThreadId,
      );
    }
  }

  return findings;
}

export const make = Effect.gen(function* () {
  const { stateDir, secretsDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const runner = yield* PavraBackgroundRunner;
  const proactiveOpt = yield* Effect.serviceOption(PavraProactiveService);
  const store = heartbeatStore(stateDir);
  const wsStore = assistantWorkspaceStore(stateDir);
  const pinStore = chatPinStore(stateDir);
  const memStore = memoryVersionStore(stateDir);
  const rStore = routinesStore(stateDir);
  const rReportStore = routineReportModeStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const dueHint = DueHint.make();
  const changed = yield* PubSub.sliding<void>(16);

  const notifyChanged = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const changes: Stream.Stream<void> = Stream.unwrap(
    Effect.gen(function* () {
      const sub = yield* PubSub.subscribe(changed);
      return Stream.fromSubscription(sub);
    }),
  );

  const gatherSignals = Effect.fnUntraced(function* (
    binding: Binding,
    workspace: StoredWorkspace,
    pinState: StoredChatPins,
    exclusionsStore: MemoryExclusionsStore,
    lookupFor: (originThreadId?: ThreadId) => ExclusionLookup,
  ): Effect.fn.Return<HeartbeatSignalBundle> {
    void exclusionsStore;
    const [storedRoutines, reportModes, ledger] = yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          assistant.network?.role === "coordinator"
            ? rStore.read(binding).catch(() => null)
            : Promise.resolve(null),
          assistant.network?.role === "coordinator"
            ? rReportStore.read(binding).catch(() => null)
            : Promise.resolve(null),
          assistant.network?.role === "coordinator"
            ? taskLedger(secretsDir, assistant.network.id)
                .read()
                .catch((cause) => (isMissingFileError(cause) ? null : null))
            : Promise.resolve(null),
        ]),
      catch: () => [null, null, null] as const,
    }).pipe(Effect.orElseSucceed(() => [null, null, null] as const));

    const deletedThreads = new Set<ThreadId>(pinState.deletedThreadIds);
    const archivedChats = new Set<ThreadId>(
      workspace.chats.filter((c) => c.archived).map((c) => c.threadId),
    );
    const mainExclusions = lookupFor(binding.threadId);

    const isGoalExcludedIn = (
      goal: StoredWorkspace["goals"][number],
      originThreadId?: ThreadId,
    ): boolean => {
      const handles = goalExclusionHandles(goal);
      const scopes = new Set<ThreadId>([binding.threadId]);
      if (originThreadId) scopes.add(originThreadId);
      if (goal.source?.kind === "message") scopes.add(goal.source.threadId);
      for (const tid of scopes) {
        const lookup = lookupFor(tid);
        if (isAnyHandleExcluded(lookup, handles)) return true;
        if (isTextExcluded(goal.title, lookup)) return true;
        if (goal.detail && isTextExcluded(goal.detail, lookup)) return true;
      }
      return false;
    };

    const goals: HeartbeatSignalBundle["goals"][number][] = [];
    for (const goal of workspace.goals) {
      if (goal.completed) continue;
      if (isGoalExcludedIn(goal)) continue;
      const safeTitle = sanitizeSignalText(goal.title, mainExclusions, 120);
      if (!safeTitle) continue;
      const reminderOrigin =
        goal.followUp?.state === "due" &&
        !deletedThreads.has(goal.followUp.threadId) &&
        !archivedChats.has(goal.followUp.threadId) &&
        !isGoalExcludedIn(goal, goal.followUp.threadId)
          ? goal.followUp.threadId
          : undefined;
      const dueReminder = reminderOrigin !== undefined;
      const watch = workspace.tracking?.watches.find(
        (w) =>
          w.goalId === goal.id &&
          !w.paused &&
          !deletedThreads.has(w.threadId) &&
          !archivedChats.has(w.threadId) &&
          !isGoalExcludedIn(goal, w.threadId),
      );
      const latestCheck = workspace.tracking?.checks.find(
        (c) =>
          c.goalId === goal.id &&
          (!watch || c.threadId === watch.threadId) &&
          !deletedThreads.has(c.threadId) &&
          !archivedChats.has(c.threadId) &&
          !isGoalExcludedIn(goal, c.threadId),
      );
      const watchOrigin = watch?.threadId ?? latestCheck?.threadId;
      const sourceOriginThreadId =
        goal.source?.kind === "message" && goal.source.threadId !== binding.threadId
          ? goal.source.threadId
          : undefined;
      if (
        sourceOriginThreadId &&
        (deletedThreads.has(sourceOriginThreadId) || archivedChats.has(sourceOriginThreadId))
      ) {
        continue;
      }
      goals.push({
        id: goal.id,
        title: safeTitle,
        dueReminder,
        ...(sourceOriginThreadId ? { sourceOriginThreadId } : {}),
        ...(reminderOrigin ? { reminderOriginThreadId: reminderOrigin } : {}),
        ...(watchOrigin ? { watchOriginThreadId: watchOrigin } : {}),
        ...(latestCheck ? { progress: latestCheck.progress } : {}),
        stalledTasks: latestCheck?.stalled ?? 0,
        failedTasks: latestCheck?.failed ?? 0,
        waitingTasks: latestCheck?.waiting ?? 0,
        hasAlert: Boolean(watch?.alertAt),
      });
    }

    const tasks: HeartbeatSignalBundle["tasks"][number][] = [];
    if (ledger) {
      const outbox = pruneCoordinatorLocalTasks(ledger).outbox;
      for (const row of outbox) {
        if (deletedThreads.has(row.assistant) || archivedChats.has(row.assistant)) continue;
        if (
          row.status !== "working" &&
          row.status !== "received" &&
          row.status !== "pending" &&
          row.status !== "waiting" &&
          row.status !== "failed"
        ) {
          continue;
        }
        let routineId: string | undefined;
        if (row.routine === true) {
          if (reportModes === null) continue;
          const bindingEntry = (reportModes.taskBindings ?? []).find((b) => b.taskId === row.id);
          routineId =
            bindingEntry?.routineId ??
            storedRoutines?.routines.find(
              (item) =>
                item.threadId === row.assistant &&
                (item.activeTaskId === row.id || item.runs.some((run) => run.taskId === row.id)),
            )?.id;
          const liveEntry = routineId
            ? reportModes.routines.find((r) => r.threadId === row.assistant && r.id === routineId)
            : undefined;
          const effectiveMode =
            liveEntry?.reportMode ?? bindingEntry?.reportMode ?? "notify_changes";
          if (effectiveMode === "silent") continue;
        }
        const originLookup = lookupFor(row.assistant);
        const taskHandles = [`task:${row.id}`, ...(routineId ? [`routine:${routineId}`] : [])];
        if (isAnyHandleExcluded(originLookup, taskHandles)) continue;
        if (isTextExcluded(row.text, originLookup)) continue;
        const safeTitle = sanitizeSignalText(summarizeTaskTitle(row.text), originLookup, 120);
        if (!safeTitle) continue;
        if (row.result && isTextExcluded(row.result, originLookup)) continue;
        const safeSnippet = row.result
          ? (sanitizeSignalText(row.result, originLookup, 240) ?? undefined)
          : undefined;
        const safeWorkerName =
          row.workerName && !isTextExcluded(row.workerName, originLookup)
            ? (sanitizeSignalText(row.workerName, originLookup, 80) ?? undefined)
            : undefined;
        tasks.push({
          id: row.id,
          originThreadId: row.assistant,
          ...(safeWorkerName ? { workerName: safeWorkerName } : {}),
          title: safeTitle,
          status: row.status,
          ...(row.pendingAttention ? { pendingAttention: row.pendingAttention } : {}),
          machineId: row.machineId,
          ...(safeSnippet ? { resultSnippet: safeSnippet } : {}),
        });
      }
    }

    const routines: HeartbeatSignalBundle["routines"][number][] = [];
    if (storedRoutines && reportModes !== null) {
      for (const routine of storedRoutines.routines) {
        if (deletedThreads.has(routine.threadId) || archivedChats.has(routine.threadId)) continue;
        const reportEntry = reportModes.routines.find(
          (r) => r.threadId === routine.threadId && r.id === routine.id,
        );
        if (reportEntry?.reportMode === "silent") continue;
        const originLookup = lookupFor(routine.threadId);
        if (isAnyHandleExcluded(originLookup, [`routine:${routine.id}`])) continue;
        if (isTextExcluded(routine.text, originLookup)) continue;
        const safeTitle = sanitizeSignalText(summarizeTaskTitle(routine.text), originLookup, 120);
        if (!safeTitle) continue;
        const latestRun = routine.runs[0];
        routines.push({
          id: routine.id,
          originThreadId: routine.threadId,
          title: safeTitle,
          machineName: routine.machineName,
          paused: routine.paused,
          ...(latestRun ? { latestOutcome: latestRun.outcome, latestRunAt: latestRun.at } : {}),
          latestFailedUnacked:
            latestRun !== undefined && latestRun.outcome === "failed" && !latestRun.acknowledged,
          ...(reportEntry?.lastCompletedAt ? { lastChangedAt: reportEntry.lastCompletedAt } : {}),
        });
      }
    }

    const machines: HeartbeatSignalBundle["machines"][number][] = [];
    if (assistant.network?.role === "coordinator") {
      machines.push({
        id: assistant.network.id,
        name: assistant.network.name,
        role: "coordinator",
      });
      for (const member of assistant.network.members) {
        if (member.id === assistant.network.id) continue;
        machines.push({ id: member.id, name: member.name, role: "member" });
      }
    }

    return { goals, tasks, routines, machines };
  });

  const buildReadOnlyTools = (
    binding: Binding,
    signals: HeartbeatSignalBundle,
    exclusions: ExclusionLookup,
  ): readonly BackgroundToolDefinition[] => [
    defineBackgroundTool({
      name: "inspect_goals",
      description: "Read-only list of active goals, due reminders, and progress checks.",
      decodeArgs: decodeEmptyArgs,
      execute: () => Effect.succeed(encodeJson(signals.goals.slice(0, 20))),
    }),
    defineBackgroundTool({
      name: "inspect_tasks",
      description: "Read-only list of running, waiting, and failed background tasks.",
      decodeArgs: decodeEmptyArgs,
      execute: () => Effect.succeed(encodeJson(signals.tasks.slice(0, 20))),
    }),
    defineBackgroundTool({
      name: "inspect_routines",
      description: "Read-only list of scheduled routines, failures, and recent updates.",
      decodeArgs: decodeEmptyArgs,
      execute: () => Effect.succeed(encodeJson(signals.routines.slice(0, 20))),
    }),
    defineBackgroundTool({
      name: "inspect_machines",
      description: "Read-only list of bound coordinator and member machines.",
      decodeArgs: decodeEmptyArgs,
      execute: () => Effect.succeed(encodeJson(signals.machines)),
    }),
    defineBackgroundTool({
      name: "search_memory",
      description: "Read-only search over non-forgotten MEMORY.md and recent daily notes.",
      decodeArgs: decodeMemoryQueryArgs,
      execute: ({ query }) =>
        Effect.tryPromise({
          try: async () => {
            const terms = query
              .toLowerCase()
              .split(/\s+/u)
              .filter((t) => t.length >= 2)
              .slice(0, 6);
            const [memoryDoc, dailyChunks] = await Promise.all([
              readStandingIdentityFile({
                stateDir,
                binding,
                fileName: "MEMORY.md",
                exclusions,
              }),
              readDailyMemoryChunks({
                stateDir,
                binding,
                threadId: binding.threadId,
                exclusions,
                maxFiles: 14,
              }),
            ]);
            const matches: string[] = [];
            for (const line of memoryDoc.content.split(/\r\n?|\n/u)) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const lower = trimmed.toLowerCase();
              if (terms.length === 0 || terms.some((t) => lower.includes(t))) {
                matches.push(`[MEMORY.md] ${trimmed}`);
              }
              if (matches.length >= 8) break;
            }
            for (const chunk of dailyChunks) {
              if (matches.length >= 16) break;
              const lower = chunk.text.toLowerCase();
              if (terms.length === 0 || terms.some((t) => lower.includes(t))) {
                matches.push(`[${chunk.relativePath}] ${chunk.text}`);
              }
            }
            return matches.length > 0 ? matches.join("\n") : "No matching memory lines.";
          },
          catch: () => "Memory search unavailable.",
        }).pipe(Effect.orElseSucceed(() => "Memory search unavailable.")),
    }),
  ];

  const evaluateBinding = Effect.fn("PavraHeartbeatService.evaluateBinding")(function* (
    binding: Binding,
    options: { readonly manual: boolean },
  ): Effect.fn.Return<HeartbeatRunOutcome> {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now) as IsoDateTime;
    const nowMs = DateTime.toEpochMillis(now);

    const prevState = yield* Effect.tryPromise({
      try: () => store.read(binding.id),
      catch: () => defaultHeartbeatState(binding.id),
    }).pipe(Effect.orElseSucceed(() => defaultHeartbeatState(binding.id)));

    const liveMain = yield* assistant
      .resolvePersonalConversation(binding.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !liveMain ||
      liveMain.binding.id !== binding.id ||
      liveMain.binding.threadId !== binding.threadId ||
      liveMain.archived
    ) {
      return {
        status: "skipped",
        reason: "Main chat is archived or unavailable.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }

    const paused = yield* Effect.tryPromise({
      try: () => readMemoryPaused(stateDir, binding.id),
      catch: () => true,
    }).pipe(Effect.orElseSucceed(() => true));
    if (paused) {
      const pausedState: StoredHeartbeatState = {
        ...prevState,
        lastStatus: "paused",
        lastSummary: "Skipped while memory is paused.",
      };
      if (options.manual) {
        yield* Effect.tryPromise({
          try: () => store.write(binding.id, pausedState),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        yield* notifyChanged;
      }
      return {
        status: "paused",
        reason: "Memory is paused.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: pausedState,
        usedModel: false,
      };
    }

    const exclusionsStore = yield* Effect.tryPromise({
      try: () => memStore.readExclusions(binding.id),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!exclusionsStore) {
      return {
        status: "error",
        reason: "Could not read memory exclusions.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }
    const lookupCache = new Map<string, ExclusionLookup>();
    const lookupFor = (originThreadId?: ThreadId): ExclusionLookup => {
      const target = originThreadId ?? binding.threadId;
      let cached = lookupCache.get(target);
      if (!cached) {
        cached = buildExclusionLookup(exclusionsStore, target);
        lookupCache.set(target, cached);
      }
      return cached;
    };
    const exclusions = lookupFor(binding.threadId);

    const heartbeatFile = yield* Effect.tryPromise({
      try: () =>
        readStandingIdentityFile({
          stateDir,
          binding,
          fileName: "HEARTBEAT.md",
          exclusions,
        }),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));

    const parsed = parseHeartbeatMarkdown(heartbeatFile?.content ?? "");
    if (!heartbeatFile?.exists || !parsed.active) {
      const skippedState: StoredHeartbeatState = {
        ...prevState,
        checklistCount: 0,
        intervalMinutes: parsed.intervalMinutes,
        ...(options.manual
          ? {
              lastRunAt: nowIso,
              nextRunAt: null,
              lastStatus: "skipped" as const,
              lastSummary: "HEARTBEAT.md has no active checklist items.",
            }
          : {}),
      };
      if (options.manual) {
        yield* Effect.tryPromise({
          try: () => store.write(binding.id, skippedState),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        yield* notifyChanged;
      }
      return {
        status: "skipped",
        reason: "HEARTBEAT.md is missing or has no checklist items.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: skippedState,
        usedModel: false,
      };
    }

    // Interval gate for scheduled runs (manual runNow bypasses wait window).
    if (!options.manual && prevState.nextRunAt) {
      const nextMs = Date.parse(prevState.nextRunAt);
      if (Number.isFinite(nextMs) && nextMs > nowMs) {
        return {
          status: prevState.lastStatus,
          reason: "Heartbeat interval has not elapsed yet.",
          freshFindings: [],
          totalEvaluatedFindings: 0,
          state: prevState,
          usedModel: false,
        };
      }
    }

    // Read workspace and chat-pins fail-closed so corrupt storage can never collapse
    // deletedThreads / archivedChats to empty sets and leak deleted/archived side-chat signals.
    const workspaceAndPins = yield* Effect.tryPromise({
      try: () => Promise.all([wsStore.read(binding), pinStore.read(binding.id)]),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!workspaceAndPins) {
      return {
        status: "error",
        reason: "Could not read assistant workspace or chat pin state.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }
    const [workspace, pinState] = workspaceAndPins;

    const signals = yield* gatherSignals(binding, workspace, pinState, exclusionsStore, lookupFor);
    const contributingSideChats = collectHeartbeatContributingSideChats(signals, binding.threadId);
    const preMainEpoch = yield* Effect.tryPromise({
      try: () => readExclusionEpoch(stateDir, binding.id),
      catch: () => -1,
    }).pipe(Effect.orElseSucceed(() => -1));
    if (preMainEpoch < 0) {
      return {
        status: "error",
        reason: "Could not read memory exclusion epoch.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }
    const preMainExclKey = heartbeatExclusionsScopeKey(exclusionsStore);
    const preSideFences = new Map<
      ThreadId,
      { readonly indicator: number; readonly exclKey: string }
    >();
    for (const sideTid of contributingSideChats) {
      const indicator = yield* Effect.tryPromise({
        try: () => memStore.readSideExclusionIndicator(binding.id, sideTid),
        catch: () => -1,
      }).pipe(Effect.orElseSucceed(() => -1));
      if (indicator < 0) {
        return {
          status: "error",
          reason: "Could not read side-chat exclusion state.",
          freshFindings: [],
          totalEvaluatedFindings: 0,
          state: prevState,
          usedModel: false,
        };
      }
      preSideFences.set(sideTid, {
        indicator,
        exclKey: heartbeatExclusionsScopeKey(exclusionsStore, sideTid),
      });
    }

    const tools = buildReadOnlyTools(binding, signals, exclusions);
    const llmRun = yield* runner.runToolLoop({
      bindingId: binding.id,
      projectId: liveMain.projectId,
      mainThreadId: binding.threadId,
      objective: "heartbeat",
      systemInstructions: [
        "You are Pavra's read-only HEARTBEAT.md checklist evaluator.",
        "Inspect the owner's checklist and coordinator signals using only the allowlisted read-only tools if needed.",
        "Never invent issues. Return status='quiet' and findings=[] when everything looks healthy or unchanged.",
        "Return status='actionable' with concise findings ONLY when something genuinely requires the owner's attention.",
        "If a finding originates from a side chat signal, preserve its originThreadId in the finding object.",
        'Final JSON schema: {"status":"quiet"|"actionable","summary":"optional <=280 chars","findings":[{"category":"goal"|"task"|"routine"|"reminder"|"machine"|"checklist","urgency":"normal"|"urgent","key":"stable-id","title":"...","detail":"...","originThreadId":"optional-side-thread-id"}]}',
      ].join("\n"),
      initialContext: encodeJson({
        checkedAt: nowIso,
        intervalMinutes: parsed.intervalMinutes,
        checklist: parsed.items,
        signalCounts: {
          activeGoals: signals.goals.length,
          activeOrFailedTasks: signals.tasks.length,
          routines: signals.routines.length,
          machines: signals.machines.length,
        },
      }),
      tools,
      decodeFinal: decodeHeartbeatLlmOutput,
      maxSteps: 4,
      manual: options.manual,
    });

    // Abort immediately on pause, cancellation, mid-flight Forget, or contributing side-chat
    // archive/delete WITHOUT running deterministic fallback, persisting findings, or calling
    // proactive outreach!
    const pausedAfterLlm = yield* Effect.tryPromise({
      try: () => readMemoryPaused(stateDir, binding.id),
      catch: () => true,
    }).pipe(Effect.orElseSucceed(() => true));
    if (
      pausedAfterLlm ||
      (!llmRun.ok && (llmRun.reason === "paused" || llmRun.reason === "cancelled"))
    ) {
      return {
        status: "paused",
        reason:
          !llmRun.ok && llmRun.reason === "cancelled" && !pausedAfterLlm
            ? "Heartbeat run was cancelled."
            : "Memory is paused.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }

    const postLlmCheck = yield* Effect.tryPromise({
      try: async () => {
        const [liveMainEpoch, liveExclusionsStore, liveWorkspace, livePinState] = await Promise.all(
          [
            readExclusionEpoch(stateDir, binding.id),
            memStore.readExclusions(binding.id),
            wsStore.read(binding),
            pinStore.read(binding.id),
          ],
        );
        const liveSideIndicators = new Map<ThreadId, number>();
        for (const sideTid of contributingSideChats) {
          liveSideIndicators.set(
            sideTid,
            await memStore.readSideExclusionIndicator(binding.id, sideTid),
          );
        }
        return {
          liveMainEpoch,
          liveExclusionsStore,
          liveWorkspace,
          livePinState,
          liveSideIndicators,
        };
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (postLlmCheck === null || postLlmCheck.liveMainEpoch < 0) {
      return {
        status: "skipped",
        reason: "Could not verify live privacy state after heartbeat evaluation.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }
    const { liveMainEpoch, liveExclusionsStore, liveWorkspace, livePinState, liveSideIndicators } =
      postLlmCheck;
    if (
      liveMainEpoch !== preMainEpoch ||
      heartbeatExclusionsScopeKey(liveExclusionsStore) !== preMainExclKey
    ) {
      return {
        status: "skipped",
        reason: "Aborted because memory exclusions changed during heartbeat evaluation.",
        freshFindings: [],
        totalEvaluatedFindings: 0,
        state: prevState,
        usedModel: false,
      };
    }
    const liveDeletedThreads = new Set<ThreadId>(livePinState.deletedThreadIds);
    const liveActiveSideChats = new Set<ThreadId>(
      liveWorkspace.chats
        .filter((c) => !c.archived && !liveDeletedThreads.has(c.threadId))
        .map((c) => c.threadId),
    );
    for (const [sideTid, preFence] of preSideFences) {
      const liveInd = liveSideIndicators.get(sideTid) ?? -1;
      if (
        !liveActiveSideChats.has(sideTid) ||
        liveInd < 0 ||
        liveInd !== preFence.indicator ||
        heartbeatExclusionsScopeKey(liveExclusionsStore, sideTid) !== preFence.exclKey
      ) {
        return {
          status: "skipped",
          reason:
            "Aborted because a contributing side chat changed or was retired during heartbeat evaluation.",
          freshFindings: [],
          totalEvaluatedFindings: 0,
          state: prevState,
          usedModel: false,
        };
      }
    }

    const liveLookupCache = new Map<string, ExclusionLookup>();
    const liveLookupFor = (originThreadId?: ThreadId): ExclusionLookup => {
      const target = originThreadId ?? binding.threadId;
      let cached = liveLookupCache.get(target);
      if (!cached) {
        cached = buildExclusionLookup(liveExclusionsStore, target);
        liveLookupCache.set(target, cached);
      }
      return cached;
    };
    let combinedLiveExclusions = liveLookupFor(binding.threadId);
    for (const sideTid of contributingSideChats) {
      combinedLiveExclusions = mergeExclusionLookups(
        combinedLiveExclusions,
        liveLookupFor(sideTid),
      );
    }

    let evaluatedFindings: HeartbeatCandidateFinding[];
    let rawSummary: string | null = null;
    const usedModel = llmRun.ok;

    if (llmRun.ok) {
      rawSummary = llmRun.value.summary ?? null;
      if (rawSummary && isTextExcluded(rawSummary, combinedLiveExclusions)) {
        return {
          status: "skipped",
          reason: "Aborted because heartbeat summary matched live exclusions.",
          freshFindings: [],
          totalEvaluatedFindings: 0,
          state: prevState,
          usedModel: false,
        };
      }
      if (llmRun.value.status === "quiet" || llmRun.value.findings.length === 0) {
        evaluatedFindings = [];
      } else {
        evaluatedFindings = [];
        for (const item of llmRun.value.findings) {
          const originThreadId = resolveHeartbeatLlmFindingOrigin(
            item,
            signals,
            binding.threadId,
            contributingSideChats,
          );
          const itemLookup = originThreadId
            ? mergeExclusionLookups(combinedLiveExclusions, liveLookupFor(originThreadId))
            : combinedLiveExclusions;
          if (isTextExcluded(item.title, itemLookup) || isTextExcluded(item.detail, itemLookup)) {
            return {
              status: "skipped",
              reason: "Aborted because heartbeat finding matched live exclusions.",
              freshFindings: [],
              totalEvaluatedFindings: 0,
              state: prevState,
              usedModel: false,
            };
          }
          const safeTitle = sanitizeSignalText(item.title, itemLookup, 140);
          const safeDetail = sanitizeSignalText(item.detail, itemLookup, 400);
          if (!safeTitle || !safeDetail) continue;
          evaluatedFindings.push({
            fingerprint: fingerprintHeartbeatFinding(item.category, item.key, safeDetail),
            category: item.category,
            urgency: item.urgency,
            title: safeTitle,
            detail: safeDetail,
            ...(originThreadId !== undefined ? { originThreadId } : {}),
          });
        }
      }
    } else {
      // Deterministic zero-LLM fallback for obvious failed/waiting tasks, overdue reminders,
      // stalled/at-risk goals, and unacknowledged routine failures.
      evaluatedFindings = [
        ...buildDeterministicHeartbeatFindings(signals, binding.threadId, liveLookupFor),
      ];
    }

    const latestBeforeWrite = yield* Effect.tryPromise({
      try: () => store.read(binding.id),
      catch: () => prevState,
    }).pipe(Effect.orElseSucceed(() => prevState));

    const { fresh, nextRecent } = filterFreshHeartbeatFindings({
      candidates: evaluatedFindings,
      recent: latestBeforeWrite.recentFindings,
      nowIso,
      nowMs,
      markNotified: Option.isNone(proactiveOpt),
    });

    const nextStatus: HeartbeatStatus = fresh.length > 0 ? "actionable" : "quiet";
    const safeSummary =
      (rawSummary ? sanitizeSignalText(rawSummary, combinedLiveExclusions, 280) : null) ??
      (fresh.length > 0
        ? (sanitizeSignalText(
            `${fresh.length} actionable item(s): ${fresh[0]!.title}`,
            combinedLiveExclusions,
            280,
          ) ?? `${fresh.length} actionable item(s).`)
        : evaluatedFindings.length > 0
          ? "No new changes since last check."
          : "All checks quiet.");
    const nextRunAt = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs + parsed.intervalMs),
    ) as IsoDateTime;

    let finalState: StoredHeartbeatState = {
      version: 1,
      bindingId: binding.id,
      lastRunAt: nowIso,
      nextRunAt,
      lastStatus: nextStatus,
      intervalMinutes: parsed.intervalMinutes,
      checklistCount: parsed.items.length,
      lastSummary: safeSummary,
      recentFindings: nextRecent,
    };

    yield* Effect.tryPromise({
      try: () => store.write(binding.id, finalState),
      catch: () => undefined,
    }).pipe(Effect.ignore);
    yield* notifyChanged;

    if (fresh.length > 0 && Option.isSome(proactiveOpt)) {
      const outreachRes = yield* Effect.result(
        proactiveOpt.value.evaluateAndDeliver({
          source: "heartbeat",
          heartbeatFindings: fresh,
          manual: options.manual,
        }),
      );
      if (Result.isSuccess(outreachRes) && outreachRes.success.delivered) {
        const deliveredSet = new Set(
          outreachRes.success.deliveredFingerprints ?? fresh.map((item) => item.fingerprint),
        );
        const updatedAfterOutreach = yield* Effect.tryPromise({
          try: () =>
            store.update(binding.id, (latest) => ({
              ...latest,
              recentFindings: latest.recentFindings.map((entry) =>
                deliveredSet.has(entry.fingerprint) ? { ...entry, lastNotifiedAt: nowIso } : entry,
              ),
            })),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (updatedAfterOutreach) {
          finalState = updatedAfterOutreach.state;
        }
        yield* notifyChanged;
      }
    }

    return {
      status: nextStatus,
      reason: safeSummary,
      freshFindings: fresh,
      totalEvaluatedFindings: evaluatedFindings.length,
      state: finalState,
      usedModel,
    };
  });

  const runDue = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* dueHint.isIdle(nowMs)) return;

    yield* serial.withPermits(1)(
      Effect.gen(function* () {
        if (assistant.network?.role === "member") return;
        const version = yield* dueHint.version;
        const bindingOpt = yield* assistant.resolve("personal").pipe(Effect.option);
        if (Option.isNone(bindingOpt)) {
          yield* dueHint.record(version, nowMs + HEARTBEAT_IDLE_RETRY_MS, nowMs);
          return;
        }
        const outcome = yield* evaluateBinding(bindingOpt.value, { manual: false });
        const nextAtMs = outcome.state.nextRunAt
          ? Date.parse(outcome.state.nextRunAt)
          : nowMs + HEARTBEAT_IDLE_RETRY_MS;
        yield* dueHint.record(
          version,
          Number.isFinite(nextAtMs)
            ? Math.max(nowMs + 60_000, nextAtMs)
            : nowMs + HEARTBEAT_IDLE_RETRY_MS,
          nowMs,
        );
      }),
    );
  });

  const runNow = Effect.fn("PavraHeartbeatService.runNow")(function* (threadId: ThreadId) {
    if (assistant.network?.role === "member") {
      return yield* new OrchestrationDispatchCommandError({
        message: "Heartbeat checks are only available on the personal assistant host.",
      });
    }
    const conversation = yield* assistant.resolvePersonalConversation(threadId);
    if (threadId !== conversation.binding.threadId) {
      return yield* new OrchestrationDispatchCommandError({
        message: "Heartbeat checks can only be run from the main assistant chat.",
      });
    }
    if (conversation.archived) {
      return yield* new OrchestrationDispatchCommandError({
        message: "Restore this conversation before running a heartbeat check.",
      });
    }
    return yield* serial.withPermits(1)(
      Effect.gen(function* () {
        const result = yield* evaluateBinding(conversation.binding, { manual: true });
        yield* dueHint.invalidate;
        return result;
      }),
    );
  });

  const getStatus = Effect.fn("PavraHeartbeatService.getStatus")(function* (bindingId: string) {
    return yield* Effect.tryPromise({
      try: () => store.read(bindingId),
      catch: () => defaultHeartbeatState(bindingId),
    }).pipe(Effect.orElseSucceed(() => defaultHeartbeatState(bindingId)));
  });

  const scheduler = yield* Effect.serviceOption(Scheduler);
  if (assistant.network?.role !== "member" && Option.isSome(scheduler)) {
    yield* scheduler.value.register("pavra.heartbeat", runDue);
  }

  return PavraHeartbeatService.of({
    runDue,
    runNow,
    getStatus,
    changes,
  });
});

export const layer = Layer.effect(PavraHeartbeatService, make);
