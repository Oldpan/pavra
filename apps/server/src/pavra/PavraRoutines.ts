import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  PavraTaskId,
  type PavraTaskStatus,
  isPavraTaskSettled,
} from "@t3tools/contracts/pavraAssistant";
import {
  type PavraRoutineProposal,
  type PavraRoutineReportMode,
  PavraRoutineSpec,
  PavraRoutineUpdate,
  type PavraRoutinesSnapshot,
} from "@t3tools/contracts/pavraRoutines";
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
import { type Binding, isAssistantFileError } from "./assistantHome.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { nextRepeatAt } from "./goalTracking.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import {
  applyRoutineChange,
  autonomyForProposal,
  autonomyForRoutine,
  boundMachinesOf,
  chatRevision,
  completeRoutineRun,
  goalIdForProposal,
  markPendingDispatch,
  nextDueRoutineAt,
  projectSnapshot,
  proposeRoutine,
  pruneRetiredRoutines,
  reportModeForProposal,
  reportModeForRoutine,
  routineDispatchRequestId,
  routineManualDispatchRequestId,
  sameRoutinesSnapshot,
} from "./routinesLogic.ts";
import {
  routineAutonomyStore,
  routineGoalLinksStore,
  routineManualRunsStore,
  routineReportModeStore,
  routinesStore,
  type StoredRoutineAutonomy,
  type StoredRoutineGoalLinks,
  type StoredRoutineReportModes,
  type StoredRoutines,
} from "./routinesStore.ts";
import { summarizeTaskTitle } from "./taskProgress.ts";

type Failure = OrchestrationDispatchCommandError;

export class PavraRoutines extends Context.Service<
  PavraRoutines,
  {
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<PavraRoutinesSnapshot, Failure>;
    readonly update: (input: PavraRoutineUpdate) => Effect.Effect<PavraRoutinesSnapshot, Failure>;
    readonly propose: (
      threadId: ThreadId,
      input: PavraRoutineSpec & { readonly requestId: string },
    ) => Effect.Effect<PavraRoutineProposal, Failure>;
  }
>()("t3/pavra/PavraRoutines") {}

interface RoutinesBroadcast {
  readonly seq: number;
  readonly bindingId: string;
  readonly stored: StoredRoutines;
  readonly goalLinks: StoredRoutineGoalLinks;
  readonly autonomy: StoredRoutineAutonomy;
  readonly reportModes: StoredRoutineReportModes;
}

const MAX_DUE_ROUTINES_PER_TICK = 32;
const FAILURE_BACKOFF_MS = 60_000;

const ProposeInputSchema = Schema.Struct({
  ...PavraRoutineSpec.fields,
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});

const NotifyReplySchema = Schema.fromJsonString(
  Schema.Struct({
    taskId: PavraTaskId,
  }),
);

const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeUpdate = Schema.decodeUnknownEffect(PavraRoutineUpdate, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeProposeInput = Schema.decodeUnknownEffect(ProposeInputSchema, {
  errors: "first",
  onExcessProperty: "error",
});
const decodeNotifyReply = Schema.decodeUnknownEffect(NotifyReplySchema);

const failed = (message: string) => new OrchestrationDispatchCommandError({ message });
const coordinatorOnly = () => failed("Routines are only available on the coordinator.");
const conflict = () =>
  failed("Routines changed on another device. Review the latest state and try again.");

const files = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      failed(
        isAssistantFileError(cause)
          ? cause.message
          : "Pavra could not access private routine files. Check permissions and try again.",
      ),
  });

function routinePendingKey(threadId: ThreadId, routineId: string): string {
  return `${threadId}\0${routineId}`;
}

export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const engine = yield* PavraTaskEngine;
  const store = routinesStore(stateDir);
  const goalLinks = routineGoalLinksStore(stateDir);
  const autonomyStore = routineAutonomyStore(stateDir);
  const reportModeStore = routineReportModeStore(stateDir);
  const manualRuns = routineManualRunsStore(stateDir);
  const workspaceStore = assistantWorkspaceStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  const dueHint = DueHint.make();
  const changes = yield* PubSub.sliding<RoutinesBroadcast>(64);
  let broadcastSeq = 0;

  // Untraced: shares the enclosing subscribe, update, or propose span.
  const resolve = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (assistant.network?.role !== "coordinator") {
      return yield* coordinatorOnly();
    }
    return yield* assistant.resolvePersonalConversation(threadId);
  });

  const readStore = (binding: Pick<Binding, "id">) => files(() => store.read(binding));
  const readGoalLinks = Effect.fnUntraced(function* (
    binding: Pick<Binding, "id">,
    stored?: StoredRoutines,
    options?: { readonly forProjection?: boolean },
  ) {
    const links = yield* files(() => goalLinks.read(binding, stored));
    if (links.routines.length === 0 && links.proposals.length === 0) return links;
    const workspace = yield* files(() => workspaceStore.read(binding)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!workspace) {
      if (options?.forProjection) {
        const empty: StoredRoutineGoalLinks = {
          version: 1,
          bindingId: binding.id,
          routines: [],
          proposals: [],
        };
        return empty;
      }
      return links;
    }
    const liveGoalIds = new Set(workspace.goals.map((g) => g.id));
    const validRoutines = links.routines.filter((r) => liveGoalIds.has(r.goalId));
    const validProposals = links.proposals.filter((p) => liveGoalIds.has(p.goalId));
    if (
      validRoutines.length === links.routines.length &&
      validProposals.length === links.proposals.length
    ) {
      return links;
    }
    const pruned: StoredRoutineGoalLinks = {
      ...links,
      routines: validRoutines,
      proposals: validProposals,
    };
    yield* files(() => goalLinks.write(binding, pruned)).pipe(Effect.ignore);
    return pruned;
  });
  const readAutonomy = (binding: Pick<Binding, "id">, stored?: StoredRoutines) =>
    files(() => autonomyStore.read(binding, stored));
  const writeAutonomy = (binding: Pick<Binding, "id">, next: StoredRoutineAutonomy) =>
    Effect.uninterruptible(files(() => autonomyStore.write(binding, next)));
  const readReportModes = (binding: Pick<Binding, "id">, stored?: StoredRoutines) =>
    files(() => reportModeStore.read(binding, stored));
  const commitMergedReportModes = (
    binding: Pick<Binding, "id">,
    desired: StoredRoutineReportModes,
    next: StoredRoutines,
    removedThreadIds?: readonly ThreadId[],
  ) =>
    Effect.uninterruptible(
      files(() =>
        reportModeStore.commitMerged(binding, desired, {
          liveRoutineKeys: new Set(next.routines.map((r) => `${r.threadId}\0${r.id}`)),
          ...(removedThreadIds?.length ? { removedThreadIds } : {}),
        }),
      ),
    );
  const writeGoalLinks = (binding: Pick<Binding, "id">, next: StoredRoutineGoalLinks) =>
    Effect.uninterruptible(files(() => goalLinks.write(binding, next)));
  const writeStoreOnly = (binding: Pick<Binding, "id">, next: StoredRoutines) =>
    Effect.uninterruptible(files(() => store.write(binding, next)));

  const validateGoalExists = Effect.fnUntraced(function* (
    binding: Pick<Binding, "id">,
    goalId: string | null | undefined,
  ) {
    if (goalId === undefined || goalId === null) return;
    const workspace = yield* files(() => workspaceStore.read(binding));
    if (!workspace.goals.some((goal) => goal.id === goalId)) {
      return yield* failed("Choose an existing goal for this routine.");
    }
  });

  // Untraced: broadcast helper inside already-traced commit paths.
  const publish = Effect.fnUntraced(function* (
    binding: Pick<Binding, "id">,
    stored: StoredRoutines,
    links: StoredRoutineGoalLinks,
    autonomy: StoredRoutineAutonomy,
    reportModes: StoredRoutineReportModes,
    nowMs: number,
  ) {
    yield* dueHint.invalidate;
    yield* dueHint.record(yield* dueHint.version, nextDueRoutineAt(stored), nowMs);
    broadcastSeq += 1;
    yield* PubSub.publish(changes, {
      seq: broadcastSeq,
      bindingId: binding.id,
      stored,
      goalLinks: links,
      autonomy,
      reportModes,
    });
  });

  const commitStore = (
    binding: Pick<Binding, "id">,
    next: StoredRoutines,
    nowMs: number,
    linksOverride?: StoredRoutineGoalLinks,
    removedThreadIds?: readonly ThreadId[],
    autonomyOverride?: StoredRoutineAutonomy,
    reportModesOverride?: StoredRoutineReportModes,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        // Two-phase crash-recoverable commit for all sidecars: stage pending files -> write
        // routine ledger -> promote sidecars -> clear pending markers. A failed ledger write never
        // mutates any sidecar, and a crash after ledger commit recovers on the next read.
        if (linksOverride !== undefined) {
          yield* files(() =>
            goalLinks.stagePending(binding, {
              expectedRevisions: next.revisions,
              ...(removedThreadIds?.length ? { removedThreadIds } : {}),
              links: linksOverride,
            }),
          );
        }
        if (autonomyOverride !== undefined) {
          yield* files(() =>
            autonomyStore.stagePending(binding, {
              expectedRevisions: next.revisions,
              ...(removedThreadIds?.length ? { removedThreadIds } : {}),
              autonomy: autonomyOverride,
            }),
          ).pipe(
            Effect.onError(() =>
              linksOverride !== undefined
                ? files(() => goalLinks.clearPending(binding)).pipe(Effect.ignore)
                : Effect.void,
            ),
          );
        }
        if (reportModesOverride !== undefined) {
          yield* files(() =>
            reportModeStore.stagePending(binding, {
              expectedRevisions: next.revisions,
              ...(removedThreadIds?.length ? { removedThreadIds } : {}),
              reportModes: reportModesOverride,
            }),
          ).pipe(
            Effect.onError(() =>
              Effect.all(
                [
                  linksOverride !== undefined
                    ? files(() => goalLinks.clearPending(binding)).pipe(Effect.ignore)
                    : Effect.void,
                  autonomyOverride !== undefined
                    ? files(() => autonomyStore.clearPending(binding)).pipe(Effect.ignore)
                    : Effect.void,
                ],
                { discard: true },
              ),
            ),
          );
        }
        const ledgerResult = yield* writeStoreOnly(binding, next).pipe(Effect.result);
        if (Result.isFailure(ledgerResult)) {
          if (linksOverride !== undefined) {
            yield* files(() => goalLinks.clearPending(binding)).pipe(Effect.ignore);
          }
          if (autonomyOverride !== undefined) {
            yield* files(() => autonomyStore.clearPending(binding)).pipe(Effect.ignore);
          }
          if (reportModesOverride !== undefined) {
            yield* files(() => reportModeStore.clearPending(binding)).pipe(Effect.ignore);
          }
          return yield* ledgerResult.failure;
        }
        if (linksOverride !== undefined) {
          yield* writeGoalLinks(binding, linksOverride);
          yield* files(() => goalLinks.clearPending(binding)).pipe(Effect.ignore);
        }
        let effectiveAutonomy: StoredRoutineAutonomy;
        if (autonomyOverride !== undefined) {
          yield* writeAutonomy(binding, autonomyOverride);
          yield* files(() => autonomyStore.clearPending(binding)).pipe(Effect.ignore);
          effectiveAutonomy = autonomyOverride;
        } else {
          effectiveAutonomy = yield* readAutonomy(binding, next);
        }
        let effectiveReportModes: StoredRoutineReportModes;
        if (reportModesOverride !== undefined) {
          effectiveReportModes = yield* commitMergedReportModes(
            binding,
            reportModesOverride,
            next,
            removedThreadIds,
          );
        } else {
          effectiveReportModes = yield* readReportModes(binding, next);
        }
        const projectedLinks = yield* readGoalLinks(binding, next, { forProjection: true });
        yield* publish(
          binding,
          next,
          projectedLinks,
          effectiveAutonomy,
          effectiveReportModes,
          nowMs,
        );
      }),
    );

  // Reconcile pending manual run intents by (threadId, routineId) regardless of revision so
  // restarts, intervening edits, and scheduled ticks never dispatch overlapping work.
  const reconcilePendingManualRuns = Effect.fnUntraced(function* (
    binding: Pick<Binding, "id">,
    stored: StoredRoutines,
    machines: ReadonlyMap<string, { readonly id: string; readonly name: string }>,
    nowMs: number,
    links: StoredRoutineGoalLinks,
    options?: {
      readonly only?: { readonly threadId: ThreadId; readonly routineId: string };
      readonly retainUnfoundFor?: { readonly threadId: ThreadId; readonly routineId: string };
    },
  ) {
    const manualState = yield* files(() => manualRuns.read(binding));
    if (manualState.pending.length === 0) {
      return {
        stored,
        manualState,
        unresolvedKeys: new Set<string>(),
        reconciledKeys: new Set<string>(),
      };
    }
    let current = stored;
    const remaining: (typeof manualState.pending)[number][] = [];
    const unresolvedKeys = new Set<string>();
    const reconciledKeys = new Set<string>();
    let pendingChanged = false;

    for (const entry of manualState.pending) {
      const key = routinePendingKey(entry.threadId, entry.routineId);
      if (
        options?.only &&
        (entry.threadId !== options.only.threadId || entry.routineId !== options.only.routineId)
      ) {
        remaining.push(entry);
        continue;
      }
      const lookup = yield* engine
        .findRoutineTask(entry.threadId, entry.requestId)
        .pipe(Effect.result);
      if (Result.isFailure(lookup)) {
        // Fail closed when prior task status cannot be verified.
        unresolvedKeys.add(key);
        remaining.push(entry);
        continue;
      }
      const existingTask = lookup.success;
      const target = current.routines.find(
        (row) => row.threadId === entry.threadId && row.id === entry.routineId,
      );
      if (existingTask) {
        if (target) {
          const machineName = machines.get(target.machineId)?.name ?? target.machineName;
          const alreadyRecorded = target.runs.some((r) => r.taskId === existingTask.id);
          if (!alreadyRecorded) {
            current = completeRoutineRun(current, target.threadId, target.id, {
              run: { at: entry.startedAt, taskId: existingTask.id, outcome: "submitted" },
              nextAt: target.nextAt,
              machineName,
              activeTaskId: existingTask.id,
              lastDispatchedRequestId: entry.requestId,
              preservePendingDispatch: true,
            });
            yield* commitStore(binding, current, nowMs, links);
          }
          reconciledKeys.add(key);
        }
        pendingChanged = true;
        continue;
      }
      if (
        options?.retainUnfoundFor &&
        entry.threadId === options.retainUnfoundFor.threadId &&
        entry.routineId === options.retainUnfoundFor.routineId
      ) {
        remaining.push(entry);
      } else {
        pendingChanged = true;
      }
    }

    const nextManualState = pendingChanged ? { ...manualState, pending: remaining } : manualState;
    if (pendingChanged) {
      yield* files(() => manualRuns.write(binding, nextManualState)).pipe(Effect.ignore);
    }
    return {
      stored: current,
      manualState: nextManualState,
      unresolvedKeys,
      reconciledKeys,
    };
  });

  // Untraced: shares the enclosing subscribe, update, propose, or scheduler span.
  const loadStore = Effect.fnUntraced(function* (binding: Pick<Binding, "id">, _nowMs?: number) {
    return yield* readStore(binding);
  });

  const subscribe = (threadId: ThreadId): Stream.Stream<PavraRoutinesSnapshot, Failure> =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (assistant.network?.role !== "coordinator") {
          return yield* coordinatorOnly();
        }
        const validatedThreadId = yield* decodeThreadId(threadId).pipe(
          Effect.mapError(() => failed("Invalid conversation identifier.")),
        );
        // Subscribe before reading so a concurrent commit cannot be missed.
        const subscription = yield* PubSub.subscribe(changes);
        const initial = yield* lock(
          Effect.gen(function* () {
            const { binding } = yield* resolve(validatedThreadId);
            const stored = yield* loadStore(binding);
            const links = yield* readGoalLinks(binding, stored, { forProjection: true });
            const autonomy = yield* readAutonomy(binding, stored);
            const reportModes = yield* readReportModes(binding, stored);
            return {
              seq: broadcastSeq,
              snapshot: projectSnapshot(
                stored,
                validatedThreadId,
                boundMachinesOf(assistant.network),
                links,
                autonomy,
                reportModes,
              ),
            };
          }),
        );
        let lastSeq = initial.seq;
        let lastSnapshot = initial.snapshot;
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.seq > lastSeq),
          Stream.mapEffect(
            // Untraced: per-broadcast re-projection for active subscribers.
            Effect.fnUntraced(function* (event) {
              const next = yield* lock(
                Effect.gen(function* () {
                  const { binding } = yield* resolve(validatedThreadId);
                  const stored =
                    event.bindingId === binding.id ? event.stored : yield* loadStore(binding);
                  const links =
                    event.bindingId === binding.id
                      ? event.goalLinks
                      : yield* readGoalLinks(binding, stored, { forProjection: true });
                  const autonomy =
                    event.bindingId === binding.id
                      ? event.autonomy
                      : yield* readAutonomy(binding, stored);
                  const reportModes =
                    event.bindingId === binding.id
                      ? event.reportModes
                      : yield* readReportModes(binding, stored);
                  return projectSnapshot(
                    stored,
                    validatedThreadId,
                    boundMachinesOf(assistant.network),
                    links,
                    autonomy,
                    reportModes,
                  );
                }),
              );
              lastSeq = event.seq;
              if (sameRoutinesSnapshot(lastSnapshot, next)) return null;
              lastSnapshot = next;
              return next;
            }),
          ),
          Stream.filter((value): value is PavraRoutinesSnapshot => value !== null),
        );
        return Stream.concat(Stream.make(lastSnapshot), live);
      }),
    );

  const update = Effect.fn("PavraRoutines.update")(function* (rawInput: PavraRoutineUpdate) {
    if (assistant.network?.role !== "coordinator") {
      return yield* coordinatorOnly();
    }
    const input = yield* decodeUpdate(rawInput).pipe(
      Effect.mapError(() => failed("Invalid routine update.")),
    );
    const caller = yield* resolve(input.threadId);
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);
    let stored = yield* loadStore(caller.binding, nowMs);
    const links = yield* readGoalLinks(caller.binding, stored);
    if (input.revision !== chatRevision(stored, input.threadId)) {
      return yield* conflict();
    }
    const machines = boundMachinesOf(assistant.network);
    if (input.change.action === "runNow") {
      if (caller.archived) {
        return yield* failed("Restore this conversation before running a routine.");
      }
      const targetKey = `${input.threadId}\0${input.change.id}`;
      const reconciledManual = yield* reconcilePendingManualRuns(
        caller.binding,
        stored,
        machines,
        nowMs,
        links,
        {
          only: { threadId: input.threadId, routineId: input.change.id },
          retainUnfoundFor: { threadId: input.threadId, routineId: input.change.id },
        },
      );
      stored = reconciledManual.stored;
      if (reconciledManual.unresolvedKeys.has(targetKey)) {
        return yield* failed(
          "Could not verify whether an earlier manual run succeeded. Try again shortly.",
        );
      }
      if (reconciledManual.reconciledKeys.has(targetKey)) {
        const projectedLinks = yield* readGoalLinks(caller.binding, stored, {
          forProjection: true,
        });
        const projectedAutonomy = yield* readAutonomy(caller.binding, stored);
        const projectedReportModes = yield* readReportModes(caller.binding, stored);
        return projectSnapshot(
          stored,
          input.threadId,
          machines,
          projectedLinks,
          projectedAutonomy,
          projectedReportModes,
        );
      }
      const target = stored.routines.find(
        (row) => row.threadId === input.threadId && row.id === input.change.id,
      );
      if (!target) {
        return yield* failed("No matching routine in this conversation.");
      }
      const machine = machines.get(target.machineId);
      if (!machine) {
        return yield* failed("That member machine is no longer bound.");
      }
      // Never overlap or clobber an in-flight scheduled dispatch!
      if (target.pendingDispatch !== undefined) {
        return yield* failed("A scheduled run is already in progress for this routine.");
      }
      const priorCheck: Result.Result<
        { readonly id: string; readonly status: PavraTaskStatus | undefined } | null,
        unknown
      > | null =
        target.activeTaskId !== undefined
          ? yield* engine.details(target.threadId, target.activeTaskId).pipe(
              Effect.map((task) => ({ id: task.id, status: task.status })),
              Effect.result,
            )
          : target.lastDispatchedRequestId !== undefined
            ? yield* engine.findRoutineTask(target.threadId, target.lastDispatchedRequestId).pipe(
                Effect.map((task) => (task ? { id: task.id, status: task.status } : null)),
                Effect.result,
              )
            : null;
      if (priorCheck !== null) {
        if (Result.isFailure(priorCheck)) {
          // Fail closed whenever prior active task status cannot be verified!
          return yield* failed(
            "Could not verify whether a previous routine run is still active. Try again shortly.",
          );
        }
        if (
          priorCheck.success &&
          (priorCheck.success.status === undefined ||
            !isPavraTaskSettled(priorCheck.success.status))
        ) {
          return yield* failed("This routine already has an active run in progress.");
        }
      }
      const pendingManual = reconciledManual.manualState.pending.find(
        (entry) => entry.threadId === target.threadId && entry.routineId === target.id,
      );
      const manualRequestId =
        pendingManual?.requestId ??
        routineManualDispatchRequestId(
          caller.binding.id,
          target.threadId,
          target.id,
          input.revision,
        );
      // Persist deterministic manual run intent BEFORE dispatching so a crash or ambiguous
      // failure reconciles via findRoutineTask instead of dispatching a duplicate task!
      const nextManualState = {
        ...reconciledManual.manualState,
        pending: [
          {
            threadId: target.threadId,
            routineId: target.id,
            revision: input.revision,
            requestId: manualRequestId,
            machineId: target.machineId,
            startedAt: pendingManual?.startedAt ?? nowIso,
          },
          ...reconciledManual.manualState.pending.filter(
            (e) => !(e.threadId === target.threadId && e.routineId === target.id),
          ),
        ],
      };
      yield* files(() => manualRuns.write(caller.binding, nextManualState));

      const manualAutonomy = autonomyForRoutine(
        yield* readAutonomy(caller.binding, stored),
        target.threadId,
        target.id,
      );
      const manualReportMode = reportModeForRoutine(
        yield* readReportModes(caller.binding, stored),
        target.threadId,
        target.id,
      );
      const runResult = yield* engine
        .run(target.threadId, {
          action: "notify",
          machineId: target.machineId,
          requestId: manualRequestId,
          text: target.text,
          ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
          ...(target.workerName !== undefined ? { workerName: target.workerName } : {}),
          ...(manualAutonomy !== undefined && manualAutonomy !== "approval-required"
            ? { autonomy: manualAutonomy }
            : {}),
          routine: true,
          routineMeta: {
            routineId: target.id,
            routineName: summarizeTaskTitle(target.text),
            reportMode: manualReportMode,
          },
        })
        .pipe(Effect.result);
      let resolvedTaskId: string | null = null;
      if (Result.isSuccess(runResult)) {
        const decoded = yield* decodeNotifyReply(runResult.success.message).pipe(
          Effect.map((reply) => reply.taskId),
          Effect.option,
        );
        if (Option.isSome(decoded)) resolvedTaskId = decoded.value;
      }
      if (resolvedTaskId === null) {
        // Confirm whether the engine actually accepted the request before clearing the intent!
        const verifyResult = yield* engine
          .findRoutineTask(target.threadId, manualRequestId)
          .pipe(Effect.result);
        if (Result.isFailure(verifyResult)) {
          // Ambiguous failure: retain the original requestId in manual-runs.json for recovery.
          return yield* failed(
            "Routine submission status could not be confirmed. Try again shortly.",
          );
        }
        if (verifyResult.success) {
          resolvedTaskId = verifyResult.success.id;
        }
      }
      const updated =
        resolvedTaskId !== null
          ? completeRoutineRun(stored, target.threadId, target.id, {
              run: { at: nowIso, taskId: resolvedTaskId, outcome: "submitted" },
              nextAt: target.nextAt,
              machineName: machine.name,
              activeTaskId: resolvedTaskId,
              lastDispatchedRequestId: manualRequestId,
              preservePendingDispatch: true,
            })
          : completeRoutineRun(stored, target.threadId, target.id, {
              run: { at: nowIso, taskId: null, outcome: "failed" },
              nextAt: target.nextAt,
              machineName: machine.name,
              lastDispatchedRequestId: manualRequestId,
              preservePendingDispatch: true,
            });
      yield* commitStore(caller.binding, updated, nowMs, links);
      yield* files(() =>
        manualRuns.write(caller.binding, {
          ...nextManualState,
          pending: nextManualState.pending.filter(
            (e) => !(e.threadId === target.threadId && e.routineId === target.id),
          ),
        }),
      ).pipe(Effect.ignore);
      const projectedLinks = yield* readGoalLinks(caller.binding, updated, {
        forProjection: true,
      });
      return projectSnapshot(
        updated,
        input.threadId,
        machines,
        projectedLinks,
        yield* readAutonomy(caller.binding, updated),
        yield* readReportModes(caller.binding, updated),
      );
    }
    if (
      input.change.action === "save" ||
      input.change.action === "pause" ||
      input.change.action === "remove"
    ) {
      const reconciledEdit = yield* reconcilePendingManualRuns(
        caller.binding,
        stored,
        machines,
        nowMs,
        links,
        { only: { threadId: input.threadId, routineId: input.change.id } },
      );
      stored = reconciledEdit.stored;
      const targetKey = routinePendingKey(input.threadId, input.change.id);
      // Always allow pausing even while task lookup is unavailable; block `save` so a pending
      // manual run's status cannot be silently attributed to a modified routine specification!
      if (input.change.action === "save" && reconciledEdit.unresolvedKeys.has(targetKey)) {
        return yield* failed(
          "This routine has an in-flight manual run whose status could not be confirmed. Pause it or try again shortly.",
        );
      }
    }
    if (input.change.action === "save") {
      yield* validateGoalExists(caller.binding, input.change.goalId);
    }
    const autonomy = yield* readAutonomy(caller.binding, stored);
    const reportModes = yield* readReportModes(caller.binding, stored);
    const outcome = applyRoutineChange(
      stored,
      input.threadId,
      input.change,
      caller.archived,
      machines,
      nowIso,
      links,
      autonomy,
      reportModes,
    );
    if (!outcome.ok) {
      return yield* failed(outcome.message);
    }
    let next = outcome.next;
    let nextLinks = links;
    let nextAutonomy = autonomy;
    let nextReportModes = reportModes;
    if (outcome.changed) {
      const { change, threadId } = input;
      if (change.action === "save") {
        // Omitted `goalId` (legacy 2.16.0 save) preserves any existing link; `null` unlinks explicitly.
        if (change.goalId !== undefined) {
          const filtered = links.routines.filter(
            (r) => !(r.threadId === threadId && r.id === change.id),
          );
          nextLinks = {
            ...links,
            routines:
              change.goalId !== null
                ? [{ threadId, id: change.id, goalId: change.goalId }, ...filtered]
                : filtered,
          };
        }
        if (change.autonomy !== undefined) {
          const filteredAutonomy = autonomy.routines.filter(
            (r) => !(r.threadId === threadId && r.id === change.id),
          );
          nextAutonomy = {
            ...autonomy,
            routines:
              change.autonomy !== "approval-required"
                ? [{ threadId, id: change.id, autonomy: change.autonomy }, ...filteredAutonomy]
                : filteredAutonomy,
          };
        }
        if (change.reportMode !== undefined) {
          const existingReportEntry = reportModes.routines.find(
            (r) => r.threadId === threadId && r.id === change.id,
          );
          const filteredReportModes = reportModes.routines.filter(
            (r) => !(r.threadId === threadId && r.id === change.id),
          );
          const keepDigestFields =
            existingReportEntry !== undefined
              ? {
                  ...(existingReportEntry.lastCompletedDigest !== undefined
                    ? { lastCompletedDigest: existingReportEntry.lastCompletedDigest }
                    : {}),
                  ...(existingReportEntry.lastCompletedAt !== undefined
                    ? { lastCompletedAt: existingReportEntry.lastCompletedAt }
                    : {}),
                  ...(existingReportEntry.lastReportedTaskId !== undefined
                    ? { lastReportedTaskId: existingReportEntry.lastReportedTaskId }
                    : {}),
                }
              : {};
          nextReportModes = {
            ...reportModes,
            routines:
              change.reportMode !== "notify_changes" || Object.keys(keepDigestFields).length > 0
                ? [
                    {
                      threadId,
                      id: change.id,
                      reportMode: change.reportMode,
                      ...keepDigestFields,
                    },
                    ...filteredReportModes,
                  ]
                : filteredReportModes,
          };
        }
      } else if (change.action === "remove") {
        nextLinks = {
          ...links,
          routines: links.routines.filter((r) => !(r.threadId === threadId && r.id === change.id)),
        };
        nextAutonomy = {
          ...autonomy,
          routines: autonomy.routines.filter(
            (r) => !(r.threadId === threadId && r.id === change.id),
          ),
        };
        nextReportModes = {
          ...reportModes,
          routines: reportModes.routines.filter(
            (r) => !(r.threadId === threadId && r.id === change.id),
          ),
        };
      } else if (change.action === "decide") {
        const linkedGoalId = goalIdForProposal(links, threadId, change.id);
        const proposalAutonomy = autonomyForProposal(autonomy, threadId, change.id);
        const proposalReportMode = reportModeForProposal(reportModes, threadId, change.id);
        const remainingProposals = links.proposals.filter(
          (p) => !(p.threadId === threadId && p.id === change.id),
        );
        const remainingAutonomyProposals = autonomy.proposals.filter(
          (p) => !(p.threadId === threadId && p.id === change.id),
        );
        const remainingReportProposals = reportModes.proposals.filter(
          (p) => !(p.threadId === threadId && p.id === change.id),
        );
        let nextRoutineLinks = links.routines;
        let nextRoutineAutonomy = autonomy.routines;
        let nextRoutineReportModes = reportModes.routines;
        if (change.decision === "accept") {
          const createdRoutine = next.routines[0];
          if (linkedGoalId) {
            const ws = yield* files(() => workspaceStore.read(caller.binding)).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (
              createdRoutine &&
              createdRoutine.threadId === threadId &&
              ws?.goals.some((g) => g.id === linkedGoalId)
            ) {
              nextRoutineLinks = [
                { threadId, id: createdRoutine.id, goalId: linkedGoalId },
                ...links.routines.filter(
                  (r) => !(r.threadId === threadId && r.id === createdRoutine.id),
                ),
              ];
            }
          }
          if (
            proposalAutonomy !== undefined &&
            proposalAutonomy !== "approval-required" &&
            createdRoutine &&
            createdRoutine.threadId === threadId
          ) {
            nextRoutineAutonomy = [
              { threadId, id: createdRoutine.id, autonomy: proposalAutonomy },
              ...autonomy.routines.filter(
                (r) => !(r.threadId === threadId && r.id === createdRoutine.id),
              ),
            ];
          }
          if (
            proposalReportMode !== undefined &&
            proposalReportMode !== "notify_changes" &&
            createdRoutine &&
            createdRoutine.threadId === threadId
          ) {
            nextRoutineReportModes = [
              { threadId, id: createdRoutine.id, reportMode: proposalReportMode },
              ...reportModes.routines.filter(
                (r) => !(r.threadId === threadId && r.id === createdRoutine.id),
              ),
            ];
          }
        }
        nextLinks = { ...links, routines: nextRoutineLinks, proposals: remainingProposals };
        nextAutonomy = {
          ...autonomy,
          routines: nextRoutineAutonomy,
          proposals: remainingAutonomyProposals,
        };
        nextReportModes = {
          ...reportModes,
          routines: nextRoutineReportModes,
          proposals: remainingReportProposals,
        };
      }
      if (change.action === "save" || change.action === "pause") {
        // An edit can win the startup race after the task ledger committed
        // but before the scheduler recorded the result. Never replay notify
        // on an edit. Preserve the accepted run in the same revision.
        const matches = (row: StoredRoutines["routines"][number]) =>
          row.threadId === threadId && row.id === change.id;
        const pending = stored.routines.find(matches)?.pendingDispatch;
        if (pending) {
          // A temporarily unreadable task ledger must not prevent pausing.
          // lastDispatchedRequestId lets the next slot check again.
          const accepted = yield* engine
            .findRoutineTask(threadId, pending.requestId)
            .pipe(Effect.orElseSucceed(() => null));
          const edited = next.routines.find(matches);
          if (accepted && edited) {
            const { routines } = completeRoutineRun(next, threadId, change.id, {
              run: { at: pending.startedAt, taskId: accepted.id, outcome: "submitted" },
              nextAt: edited.nextAt,
              activeTaskId: accepted.id,
            });
            next = { ...next, routines };
          }
        }
      }
      yield* commitStore(
        caller.binding,
        next,
        nowMs,
        nextLinks !== links ? nextLinks : undefined,
        undefined,
        nextAutonomy !== autonomy ? nextAutonomy : undefined,
        nextReportModes !== reportModes ? nextReportModes : undefined,
      );
      // Explicitly retire any orphaned pending manual run intent when a routine is removed!
      if (change.action === "remove") {
        const curManual = yield* files(() => manualRuns.read(caller.binding)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (curManual) {
          const keptPending = curManual.pending.filter(
            (e) => !(e.threadId === threadId && e.routineId === change.id),
          );
          if (keptPending.length !== curManual.pending.length) {
            yield* files(() =>
              manualRuns.write(caller.binding, { ...curManual, pending: keptPending }),
            );
          }
        }
      }
    }
    const projectedLinks = yield* readGoalLinks(caller.binding, next, { forProjection: true });
    const projectedAutonomy = yield* readAutonomy(caller.binding, next);
    const projectedReportModes = yield* readReportModes(caller.binding, next);
    return projectSnapshot(
      next,
      input.threadId,
      machines,
      projectedLinks,
      projectedAutonomy,
      projectedReportModes,
    );
  }, lock);

  const propose = Effect.fn("PavraRoutines.propose")(function* (
    rawThreadId: ThreadId,
    rawInput: PavraRoutineSpec & { readonly requestId: string },
  ) {
    if (assistant.network?.role !== "coordinator") {
      return yield* coordinatorOnly();
    }
    const threadId = yield* decodeThreadId(rawThreadId).pipe(
      Effect.mapError(() => failed("Invalid conversation identifier.")),
    );
    const input = yield* decodeProposeInput(rawInput).pipe(
      Effect.mapError(() => failed("Invalid routine suggestion.")),
    );
    const caller = yield* resolve(threadId);
    if (caller.archived) {
      return yield* failed("Restore this conversation before suggesting a routine.");
    }
    yield* validateGoalExists(caller.binding, input.goalId);
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);
    const stored = yield* loadStore(caller.binding, nowMs);
    const links = yield* readGoalLinks(caller.binding, stored);
    const autonomy = yield* readAutonomy(caller.binding, stored);
    const reportModes = yield* readReportModes(caller.binding, stored);
    const machines = boundMachinesOf(assistant.network);
    const outcome = proposeRoutine(stored, threadId, input, machines, nowIso);
    if (!outcome.ok) {
      return yield* failed(outcome.message);
    }
    let effectiveLinks = links;
    let effectiveAutonomy = autonomy;
    let effectiveReportModes = reportModes;
    if (outcome.changed) {
      const nextLinks: StoredRoutineGoalLinks =
        input.goalId !== undefined
          ? {
              ...links,
              proposals: [
                { threadId, id: outcome.proposal.id, goalId: input.goalId },
                ...links.proposals.filter(
                  (p) => !(p.threadId === threadId && p.id === outcome.proposal.id),
                ),
              ],
            }
          : links;
      const nextAutonomy: StoredRoutineAutonomy =
        input.autonomy !== undefined && input.autonomy !== "approval-required"
          ? {
              ...autonomy,
              proposals: [
                { threadId, id: outcome.proposal.id, autonomy: input.autonomy },
                ...autonomy.proposals.filter(
                  (p) => !(p.threadId === threadId && p.id === outcome.proposal.id),
                ),
              ],
            }
          : autonomy;
      const nextReportModes: StoredRoutineReportModes =
        input.reportMode !== undefined && input.reportMode !== "notify_changes"
          ? {
              ...reportModes,
              proposals: [
                { threadId, id: outcome.proposal.id, reportMode: input.reportMode },
                ...reportModes.proposals.filter(
                  (p) => !(p.threadId === threadId && p.id === outcome.proposal.id),
                ),
              ],
            }
          : reportModes;
      effectiveLinks = nextLinks;
      effectiveAutonomy = nextAutonomy;
      effectiveReportModes = nextReportModes;
      yield* commitStore(
        caller.binding,
        outcome.next,
        nowMs,
        nextLinks,
        undefined,
        nextAutonomy !== autonomy ? nextAutonomy : undefined,
        nextReportModes !== reportModes ? nextReportModes : undefined,
      );
    }
    const linkedGoalId = goalIdForProposal(effectiveLinks, threadId, outcome.proposal.id);
    const savedAutonomy = autonomyForProposal(effectiveAutonomy, threadId, outcome.proposal.id);
    const savedReportMode = reportModeForProposal(
      effectiveReportModes,
      threadId,
      outcome.proposal.id,
    );
    return {
      ...outcome.proposal,
      ...(linkedGoalId ? { goalId: linkedGoalId } : {}),
      ...(savedAutonomy !== undefined && savedAutonomy !== "approval-required"
        ? { autonomy: savedAutonomy }
        : {}),
      ...(savedReportMode !== undefined && savedReportMode !== "notify_changes"
        ? { reportMode: savedReportMode }
        : {}),
    };
  }, lock);

  const runDueRoutines = Effect.gen(function* () {
    if (assistant.network?.role !== "coordinator") return;
    const preNowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* dueHint.isIdle(preNowMs)) return;

    yield* lock(
      Effect.gen(function* () {
        if (assistant.network?.role !== "coordinator") return;
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const nowIso = DateTime.formatIso(now);
        if (yield* dueHint.isIdle(nowMs)) return;

        const binding = yield* assistant.resolve("personal").pipe(Effect.option);
        if (Option.isNone(binding)) {
          yield* dueHint.record(yield* dueHint.version, Infinity, nowMs);
          return;
        }
        const readResult = yield* loadStore(binding.value, nowMs).pipe(Effect.result);
        if (Result.isFailure(readResult)) {
          yield* dueHint.record(yield* dueHint.version, nowMs + FAILURE_BACKOFF_MS, nowMs);
          return;
        }
        let current = readResult.success;
        const firstDueAt = nextDueRoutineAt(current);
        if (firstDueAt > nowMs) {
          yield* dueHint.record(yield* dueHint.version, firstDueAt, nowMs);
          return;
        }

        const due = current.routines.filter(
          (row) => !row.paused && (row.pendingDispatch !== undefined || row.nextAt <= nowIso),
        );
        if (due.length === 0) {
          yield* dueHint.record(yield* dueHint.version, nextDueRoutineAt(current), nowMs);
          return;
        }

        // Retired chats stop permanently and never fall back to the main chat.
        const retired = yield* assistant
          .retiredTaskOrigins(new Set(due.map((row) => row.threadId)))
          .pipe(Effect.option);
        if (Option.isSome(retired) && retired.value.size > 0) {
          const pruned = pruneRetiredRoutines(current, retired.value);
          if (pruned !== current) {
            const curLinks = yield* readGoalLinks(binding.value, current);
            const prunedLinks: StoredRoutineGoalLinks = {
              ...curLinks,
              routines: curLinks.routines.filter((r) => !retired.value.has(r.threadId)),
              proposals: curLinks.proposals.filter((p) => !retired.value.has(p.threadId)),
            };
            const curAutonomy = yield* readAutonomy(binding.value, current);
            const prunedAutonomy: StoredRoutineAutonomy = {
              ...curAutonomy,
              routines: curAutonomy.routines.filter((r) => !retired.value.has(r.threadId)),
              proposals: curAutonomy.proposals.filter((p) => !retired.value.has(p.threadId)),
            };
            const curReportModes = yield* readReportModes(binding.value, current);
            const prunedReportModes: StoredRoutineReportModes = {
              ...curReportModes,
              routines: curReportModes.routines.filter((r) => !retired.value.has(r.threadId)),
              proposals: curReportModes.proposals.filter((p) => !retired.value.has(p.threadId)),
              taskBindings: (curReportModes.taskBindings ?? []).filter(
                (b) => !retired.value.has(b.threadId),
              ),
            };
            const committed = yield* commitStore(
              binding.value,
              pruned,
              nowMs,
              prunedLinks,
              [...retired.value],
              prunedAutonomy,
              prunedReportModes,
            ).pipe(Effect.result);
            if (Result.isFailure(committed)) {
              yield* dueHint.record(yield* dueHint.version, nowMs + FAILURE_BACKOFF_MS, nowMs);
              return;
            }
            current = pruned;
          }
        }

        const machines = boundMachinesOf(assistant.network);
        // Reconcile any interrupted manual run intents BEFORE evaluating due scheduled slots so
        // an accepted manual run blocks overlapping scheduled work after restart!
        const liveLinks = yield* readGoalLinks(binding.value, current);
        const manualReconciled = yield* reconcilePendingManualRuns(
          binding.value,
          current,
          machines,
          nowMs,
          liveLinks,
        ).pipe(Effect.result);
        let unresolvedManualKeys = new Set<string>();
        if (Result.isFailure(manualReconciled)) {
          yield* dueHint.record(yield* dueHint.version, nowMs + FAILURE_BACKOFF_MS, nowMs);
          return;
        }
        current = manualReconciled.success.stored;
        unresolvedManualKeys = manualReconciled.success.unresolvedKeys;

        const dueRoutines = current.routines.filter(
          (row) => !row.paused && (row.pendingDispatch !== undefined || row.nextAt <= nowIso),
        );
        const candidates = [
          ...dueRoutines.filter((row) => row.pendingDispatch !== undefined),
          ...dueRoutines.filter((row) => row.pendingDispatch === undefined),
        ].slice(0, MAX_DUE_ROUTINES_PER_TICK);

        let writeFailed = false;
        for (const candidate of candidates) {
          if (unresolvedManualKeys.has(`${candidate.threadId}\0${candidate.id}`)) {
            // Fail closed: pending manual run status could not be verified this tick.
            continue;
          }
          const live = current.routines.find(
            (row) => row.threadId === candidate.threadId && row.id === candidate.id,
          );
          if (!live || live.paused) continue;
          if (live.pendingDispatch === undefined && live.nextAt > nowIso) continue;

          const pendingRequestId = live.pendingDispatch?.requestId;
          const slotFloor =
            live.pendingDispatch !== undefined && live.pendingDispatch.slotAt > nowIso
              ? live.pendingDispatch.slotAt
              : nowIso;
          const nextAt = nextRepeatAt(live.schedule, slotFloor);
          if (!nextAt) {
            const updated = completeRoutineRun(current, live.threadId, live.id, {
              run: { at: nowIso, taskId: null, outcome: "failed" },
              nextAt: live.nextAt,
              paused: true,
              ...(pendingRequestId !== undefined
                ? { lastDispatchedRequestId: pendingRequestId }
                : {}),
            });
            const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
            if (Result.isFailure(saved)) {
              writeFailed = true;
              break;
            }
            current = updated;
            continue;
          }

          const convResult = yield* assistant
            .resolvePersonalConversation(live.threadId)
            .pipe(Effect.result);
          if (Result.isFailure(convResult) || convResult.success.binding.id !== binding.value.id) {
            const updated = completeRoutineRun(current, live.threadId, live.id, {
              run: { at: nowIso, taskId: null, outcome: "failed" },
              nextAt,
              ...(pendingRequestId !== undefined
                ? { lastDispatchedRequestId: pendingRequestId }
                : {}),
            });
            const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
            if (Result.isFailure(saved)) {
              writeFailed = true;
              break;
            }
            current = updated;
            continue;
          }

          if (convResult.success.archived) {
            const updated = completeRoutineRun(current, live.threadId, live.id, {
              run: { at: nowIso, taskId: null, outcome: "skipped" },
              nextAt,
              ...(pendingRequestId !== undefined
                ? { lastDispatchedRequestId: pendingRequestId }
                : {}),
            });
            const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
            if (Result.isFailure(saved)) {
              writeFailed = true;
              break;
            }
            current = updated;
            continue;
          }

          const targetMachineId = live.pendingDispatch?.machineId ?? live.machineId;
          const machine = machines.get(targetMachineId);
          if (!machine) {
            // Member revocation stops further dispatches until the user updates the target.
            const updated = completeRoutineRun(current, live.threadId, live.id, {
              run: { at: nowIso, taskId: null, outcome: "failed" },
              nextAt,
              paused: true,
              ...(pendingRequestId !== undefined
                ? { lastDispatchedRequestId: pendingRequestId }
                : {}),
            });
            const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
            if (Result.isFailure(saved)) {
              writeFailed = true;
              break;
            }
            current = updated;
            continue;
          }

          let intent = live.pendingDispatch;
          if (intent === undefined) {
            // A previous edit, archive or disconnection may have interrupted
            // recovery. Check the original request before allowing new work.
            const detailsResult =
              live.activeTaskId !== undefined
                ? yield* Effect.result(engine.details(live.threadId, live.activeTaskId))
                : live.lastDispatchedRequestId !== undefined
                  ? yield* Effect.result(
                      engine.findRoutineTask(live.threadId, live.lastDispatchedRequestId),
                    )
                  : null;
            if (detailsResult) {
              if (detailsResult._tag === "Failure") {
                const updated = completeRoutineRun(current, live.threadId, live.id, {
                  run: { at: nowIso, taskId: null, outcome: "failed" },
                  nextAt,
                  machineName: machine.name,
                });
                const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
                if (Result.isFailure(saved)) {
                  writeFailed = true;
                  break;
                }
                current = updated;
                continue;
              }
              const previousTask = detailsResult.success;
              if (
                previousTask &&
                (previousTask.status === undefined || !isPavraTaskSettled(previousTask.status))
              ) {
                const updated = completeRoutineRun(current, live.threadId, live.id, {
                  run: { at: nowIso, taskId: null, outcome: "skipped" },
                  activeTaskId: previousTask.id,
                  nextAt,
                  machineName: machine.name,
                });
                const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
                if (Result.isFailure(saved)) {
                  writeFailed = true;
                  break;
                }
                current = updated;
                continue;
              }
            }

            const slotAt = live.nextAt;
            const requestId = routineDispatchRequestId(
              binding.value.id,
              live.threadId,
              live.id,
              slotAt,
            );
            if (live.lastDispatchedRequestId === requestId) {
              const updated = completeRoutineRun(current, live.threadId, live.id, {
                run: { at: nowIso, taskId: null, outcome: "skipped" },
                nextAt,
                machineName: machine.name,
              });
              const saved = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
              if (Result.isFailure(saved)) {
                writeFailed = true;
                break;
              }
              current = updated;
              continue;
            }

            // Persist the slot intent before dispatching so crash recovery reuses the exact key.
            intent = {
              slotAt,
              requestId,
              machineId: live.machineId,
              text: live.text,
              ...(live.projectId !== undefined ? { projectId: live.projectId } : {}),
              ...(live.workerName !== undefined ? { workerName: live.workerName } : {}),
              startedAt: nowIso,
            };
            const withPending = markPendingDispatch(current, live.threadId, live.id, intent);
            const persistedIntent = yield* writeStoreOnly(binding.value, withPending).pipe(
              Effect.result,
            );
            if (Result.isFailure(persistedIntent)) {
              writeFailed = true;
              break;
            }
            current = withPending;
          }

          const scheduledAutonomy = autonomyForRoutine(
            yield* readAutonomy(binding.value, current),
            live.threadId,
            live.id,
          );
          const scheduledReportMode: PavraRoutineReportMode = reportModeForRoutine(
            yield* readReportModes(binding.value, current),
            live.threadId,
            live.id,
          );
          const runResult = yield* engine
            .run(live.threadId, {
              action: "notify",
              machineId: intent.machineId,
              requestId: intent.requestId,
              text: intent.text,
              ...(intent.projectId !== undefined ? { projectId: intent.projectId } : {}),
              ...(intent.workerName !== undefined ? { workerName: intent.workerName } : {}),
              ...(scheduledAutonomy !== undefined && scheduledAutonomy !== "approval-required"
                ? { autonomy: scheduledAutonomy }
                : {}),
              routine: true,
              routineMeta: {
                routineId: live.id,
                routineName: summarizeTaskTitle(intent.text),
                reportMode: scheduledReportMode,
              },
            })
            .pipe(Effect.result);
          const decodedTaskId = Result.isSuccess(runResult)
            ? yield* decodeNotifyReply(runResult.success.message).pipe(
                Effect.map((reply) => reply.taskId),
                Effect.option,
              )
            : Option.none<string>();

          const updated = Option.isSome(decodedTaskId)
            ? completeRoutineRun(current, live.threadId, live.id, {
                run: { at: nowIso, taskId: decodedTaskId.value, outcome: "submitted" },
                nextAt,
                machineName: machine.name,
                activeTaskId: decodedTaskId.value,
                lastDispatchedRequestId: intent.requestId,
              })
            : completeRoutineRun(current, live.threadId, live.id, {
                run: { at: nowIso, taskId: null, outcome: "failed" },
                nextAt,
                machineName: machine.name,
                activeTaskId: null,
                lastDispatchedRequestId: intent.requestId,
              });

          const committed = yield* commitStore(binding.value, updated, nowMs).pipe(Effect.result);
          if (Result.isFailure(committed)) {
            writeFailed = true;
            break;
          }
          current = updated;
        }

        if (writeFailed) {
          yield* dueHint.record(yield* dueHint.version, nowMs + FAILURE_BACKOFF_MS, nowMs);
        } else {
          yield* dueHint.record(yield* dueHint.version, nextDueRoutineAt(current), nowMs);
        }
      }),
    );
  });

  const scheduler = yield* Effect.serviceOption(Scheduler);
  if (assistant.network?.role === "coordinator" && Option.isSome(scheduler)) {
    yield* scheduler.value.register("pavra.routines", runDueRoutines);
  }

  return PavraRoutines.of({ subscribe, update, propose });
});

export const layer = Layer.effect(PavraRoutines, make);
