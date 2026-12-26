import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  PAVRA_TOPIC_REFRESH_MS,
  type PavraFeedBriefResult,
  type PavraJournalChange,
  type PavraSpacePage,
} from "@t3tools/contracts/pavraJournal";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { assistantWorkspaceStore } from "./assistantWorkspace.ts";
import { AssistantFileError } from "./assistantHome.ts";
import { dueTopics, finishTopic } from "./journalChanges.ts";
import {
  appendDigests,
  digestBatch,
  eligibleExchanges,
  regenerateDigestBatch,
  topicBatch,
  type Exchange,
} from "./journalDigest.ts";
import {
  buildFeedGuidanceBlock,
  buildNewsBriefGuidance,
  FEED_REGENERATE_COOLDOWN_MS,
  feedBriefFile,
} from "./feedBriefStore.ts";
import { buildTasteSignalsBlock, feedTasteFile } from "./feedTasteStore.ts";
import { conversationFile, pageForEditor, type Conversation } from "./journalStore.ts";
import { readMemoryPaused, readPausedRanges } from "./memoryVersioning.ts";
import { editionKindForDate, proactiveEditionsStore } from "./proactiveEditions.ts";
import { fetchTopicNews } from "./topicNews.ts";
import type { JournalWriter } from "./JournalWriter.ts";
import type { PavraAssistant } from "./PavraAssistant.ts";

interface ScheduleInput {
  readonly assistant: PavraAssistant["Service"];
  readonly threads: ThreadManagementServiceShape;
  readonly writer: JournalWriter["Service"];
  readonly stateDir: string;
  readonly dirty: Set<ThreadId>;
  readonly lock: ReturnType<Semaphore.Semaphore["withPermits"]>;
  readonly recent: (
    id: ThreadId,
  ) => Effect.Effect<readonly Exchange[], OrchestrationDispatchCommandError>;
  readonly saveLocal: (
    next: Conversation,
    save: (data: Conversation) => Promise<void>,
  ) => Effect.Effect<void, OrchestrationDispatchCommandError>;
  readonly notify: Effect.Effect<void>;
  readonly checkProposal: (
    threadId: ThreadId,
    spaceId: string,
  ) => Effect.Effect<PavraSpacePage, OrchestrationDispatchCommandError>;
}

const idleMs = 5 * 60_000;
const topicCheckMs = 15 * 60_000;
const sameJournalItems = (a: Conversation["feed"], b: Conversation["feed"]) =>
  a.length === b.length &&
  a.every(
    (item, idx) =>
      item.id === b[idx]?.id &&
      item.title === b[idx]?.title &&
      item.detail === b[idx]?.detail &&
      item.updatedAt === b[idx]?.updatedAt,
  );
const didFeedOrIdeasChange = (prev: Conversation, next: Conversation) =>
  !sameJournalItems(prev.feed, next.feed) || !sameJournalItems(prev.ideas, next.ideas);
const time = (value: DateTime.Utc | null | undefined) =>
  value ? DateTime.toEpochMillis(value) : 0;
const stamp = (shell: OrchestrationV2ThreadShell) =>
  [
    shell.latestRunId,
    time(shell.latestRunCompletedAt),
    time(shell.latestUserMessageAt),
    shell.activeRunId,
    shell.itemCount,
  ].join("/");
const idleSince = (shell: OrchestrationV2ThreadShell) =>
  Math.max(
    time(shell.latestRunCompletedAt),
    time(shell.latestUserMessageAt),
    time(shell.latestVisibleMessage?.updatedAt),
  );
const file = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: () => new AssistantFileError({ message: "Assistant data unavailable." }),
  });

/** One worker for the coordinator, independent of open sockets. The scan reads only
 * registered assistant shell metadata. Expensive reads are bounded and change-driven. */
export const makeSchedule = Effect.fn("PavraJournal.makeSchedule")(function* (
  input: ScheduleInput,
) {
  const { assistant, threads, stateDir, dirty, lock } = input;
  const serial = yield* Semaphore.make(1);
  const store = assistantWorkspaceStore(stateDir);
  const started = DateTime.toEpochMillis(yield* DateTime.now);
  const scheduled = new Map<ThreadId, { key: string; at: number }>();
  const active = new Map<ThreadId, Deferred.Deferred<void>>();
  const regenerateRequested = new Set<ThreadId>();
  const generating = new Set<ThreadId>();
  const requests = yield* Queue.sliding<void>(1);
  const isGenerating = (id: ThreadId) => generating.has(id) || regenerateRequested.has(id);
  const requestRegenerate = Effect.fnUntraced(function* (id: ThreadId) {
    if (generating.has(id) || regenerateRequested.has(id)) return false;
    regenerateRequested.add(id);
    dirty.add(id);
    yield* input.notify;
    yield* Queue.offer(requests, undefined);
    return true;
  });
  const invalidate = Effect.fnUntraced(function* (id: ThreadId, change: PavraJournalChange) {
    if (
      change.action === "briefFocus" ||
      change.action === "briefRead" ||
      change.action === "briefFeedback" ||
      change.action === "setFeedBrief" ||
      change.action === "regenerateFeed" ||
      change.action === "feedReaction" ||
      change.action === "deleteFeedItem" ||
      change.action === "reorderFeed" ||
      change.action === "ideaFeedback" ||
      change.action === "activateIdea" ||
      change.action === "resetIdeas"
    )
      return;
    dirty.add(id);
    if (
      change.action === "preferences" ||
      change.action === "removeTopic" ||
      (change.action === "enableTopic" && !change.enabled)
    ) {
      const job = active.get(id);
      if (job) yield* Deferred.succeed(job, undefined);
    }
    if (change.action === "refreshTopic" || (change.action === "enableTopic" && change.enabled))
      yield* Queue.offer(requests, undefined);
  });
  let lastBinding: string | null = null;
  let offset = 0;
  const scan = Effect.gen(function* () {
    if (assistant.network?.role === "member") return;
    // resolve never provisions a home or starts a conversation.
    const binding = yield* assistant.resolve("personal");
    if (lastBinding !== binding.id) {
      const switchedBinding = lastBinding !== null;
      scheduled.clear();
      dirty.clear();
      const hadPendingRegen = switchedBinding && regenerateRequested.size > 0;
      if (switchedBinding) regenerateRequested.clear();
      lastBinding = binding.id;
      if (hadPendingRegen) yield* input.notify;
    }
    const workspace = yield* file(() => store.read(binding));
    const ids = [
      binding.threadId,
      ...workspace.chats.filter((chat) => !chat.archived).map((chat) => chat.threadId),
    ];
    const allowed = new Set(ids);
    let prunedRegen = false;
    for (const id of scheduled.keys()) if (!allowed.has(id)) scheduled.delete(id);
    for (const id of dirty) if (!allowed.has(id)) dirty.delete(id);
    for (const id of regenerateRequested) {
      if (!allowed.has(id)) {
        regenerateRequested.delete(id);
        prunedRegen = true;
      }
    }
    const snapshot = yield* threads.getShellSnapshot({ threadIds: ids, location: "active" });
    const shells = snapshot.threads.filter(
      (shell) => allowed.has(shell.id) && !shell.archivedAt && !shell.deletedAt,
    );
    const activeShellIds = new Set(shells.map((shell) => shell.id));
    for (const id of regenerateRequested) {
      if (!activeShellIds.has(id)) {
        regenerateRequested.delete(id);
        prunedRegen = true;
      }
    }
    if (prunedRegen) yield* input.notify;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    let fetchBudget = 1;
    let writerBudget = 1;
    let count = 0;
    const inspect = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
      const id = shell.id;
      const key = stamp(shell);
      const previous = scheduled.get(id);
      if (!dirty.delete(id) && previous?.key === key && previous.at > now) return;
      count++;
      const editorSpace = pageForEditor(binding, workspace, id);
      if (editorSpace && previous?.key !== key && !shell.activeRunId) {
        yield* input.checkProposal(id, editorSpace.id);
      }
      const localFile = conversationFile(stateDir, binding, id);
      const briefStore = feedBriefFile(stateDir, binding, id);

      // Update feed brief status strictly under the shared journal lock against the latest stored
      // brief so concurrent user setFeedBrief edits are NEVER clobbered by a finishing run.
      const recordBriefStatus = (patch: {
        readonly lastResult: PavraFeedBriefResult;
        readonly lastGeneratedAt?: string;
        readonly lastAttemptAt?: string;
        readonly cooldownUntil?: string | null;
      }) =>
        lock(
          Effect.gen(function* () {
            const latestBrief = yield* file(briefStore.read);
            yield* file(() =>
              briefStore.write({
                ...latestBrief,
                lastResult: patch.lastResult,
                ...(patch.lastGeneratedAt !== undefined
                  ? { lastGeneratedAt: patch.lastGeneratedAt }
                  : {}),
                ...(patch.lastAttemptAt !== undefined
                  ? { lastAttemptAt: patch.lastAttemptAt }
                  : {}),
                ...(patch.cooldownUntil !== undefined
                  ? { cooldownUntil: patch.cooldownUntil }
                  : {}),
              }),
            );
            yield* input.notify;
          }),
        );

      // Atomically claim any pending manual regenerate request (install generating BEFORE clearing
      // regenerateRequested so there is zero gap in single-flight isGenerating(id) visibility).
      const manualRegenerate = yield* lock(
        Effect.sync(() => {
          if (!regenerateRequested.has(id)) return false;
          generating.add(id);
          regenerateRequested.delete(id);
          return true;
        }),
      );
      if (manualRegenerate) yield* input.notify;

      let manualStatusWritten = false;
      const writeManualStatus = (patch: {
        readonly lastResult: PavraFeedBriefResult;
        readonly lastGeneratedAt?: string;
        readonly lastAttemptAt?: string;
        readonly cooldownUntil?: string | null;
      }) =>
        recordBriefStatus(patch).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              manualStatusWritten = true;
            }),
          ),
        );

      const inspectBody = Effect.gen(function* () {
        const owner = yield* assistant.resolvePersonalConversation(id);
        if (owner.binding.id !== binding.id || owner.archived) {
          if (manualRegenerate) {
            yield* writeManualStatus({ lastResult: "error", cooldownUntil: null });
          }
          return;
        }
        const before = yield* file(localFile.read);
        const storedBrief = yield* file(briefStore.read);
        const tasteStore = feedTasteFile(stateDir, binding, id);
        const storedTaste = yield* file(tasteStore.read);
        const proactiveStore = proactiveEditionsStore(stateDir, binding, id);
        const memoryPaused = yield* file(() => readMemoryPaused(stateDir, binding.id));
        const pausedRanges = yield* file(() => readPausedRanges(stateDir, binding.id));
        const nowUtc = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(nowUtc);
        const nowIso = DateTime.formatIso(nowUtc);

        if (manualRegenerate) {
          if (!before.preferences.autoBriefs) {
            yield* writeManualStatus({
              lastResult: "auto_briefs_off",
              cooldownUntil: null,
            });
            return;
          }
          if (memoryPaused) {
            yield* writeManualStatus({
              lastResult: "paused",
              cooldownUntil: null,
            });
            return;
          }
          const lastAttemptMs = storedBrief.lastAttemptAt
            ? Date.parse(storedBrief.lastAttemptAt)
            : Number.NaN;
          if (
            Number.isFinite(lastAttemptMs) &&
            nowMs - lastAttemptMs < FEED_REGENERATE_COOLDOWN_MS
          ) {
            const cooldownUntil = DateTime.formatIso(
              DateTime.makeUnsafe(lastAttemptMs + FEED_REGENERATE_COOLDOWN_MS),
            );
            yield* writeManualStatus({
              lastResult: "cooldown",
              cooldownUntil,
            });
            return;
          }
        }

        const guidance = buildFeedGuidanceBlock({
          feedBriefText: storedBrief.text,
          briefing: before.briefing,
          savedExcerpts: workspace.saved.map((entry) => entry.text),
          tasteSignals: id === binding.threadId ? buildTasteSignalsBlock(storedTaste) : null,
        });
        const newsGuidance = buildNewsBriefGuidance(storedBrief.text);
        const editionCheck = yield* file(() =>
          proactiveStore.canEmitEdition({
            nowIso,
            urgent: false,
            manual: manualRegenerate,
          }),
        );

        const feedDeliveryAllowed = manualRegenerate || editionCheck.allowed;
        const notesOnlyDueToCadence = !feedDeliveryAllowed;

        // Enforce proactive cadence admission: when daily edition budget is exhausted or quiet
        // hours are active (and not manual), NEVER publish new topic news or Feed/Idea cards!
        const due = !feedDeliveryAllowed
          ? []
          : manualRegenerate
            ? before.preferences.autoBriefs
              ? before.topics.filter(
                  (item) =>
                    item.enabled &&
                    (!item.lastCheckedAt ||
                      nowMs - Date.parse(item.lastCheckedAt) >= PAVRA_TOPIC_REFRESH_MS),
                )
              : []
            : dueTopics(before, nowMs);
        const topic = fetchBudget > 0 ? due[0] : undefined;
        const eligibleAt = idleSince(shell) + idleMs;
        const readMessages =
          !memoryPaused &&
          (manualRegenerate
            ? before.preferences.autoBriefs && !!shell.latestRunId
            : (before.preferences.autoNotes ||
                (before.preferences.autoBriefs && feedDeliveryAllowed)) &&
              !shell.activeRunId &&
              nowMs >= eligibleAt &&
              !!shell.latestRunId &&
              (!before.processedAt || idleSince(shell) > Date.parse(before.processedAt)));
        const pairs = readMessages ? yield* input.recent(id) : [];
        const through = pairs.at(-1)?.answer.updatedAt;
        const process =
          !!through &&
          (!before.processedAt || Date.parse(through) > Date.parse(before.processedAt));
        const fresh = process ? eligibleExchanges(before, pairs, pausedRanges) : [];
        const batch =
          feedDeliveryAllowed || before.preferences.autoNotes
            ? digestBatch(before, fresh, started - idleMs, guidance, {
                notesOnly: notesOnlyDueToCadence,
              })
            : null;
        const regenBatch =
          manualRegenerate && !batch
            ? regenerateDigestBatch(before, pairs, guidance, pausedRanges)
            : null;
        const deferred = !manualRegenerate && batch !== null && writerBudget === 0;
        const nextWake = Math.min(
          due.length > (topic ? 1 : 0) || deferred ? nowMs : Number.POSITIVE_INFINITY,
          before.topics.some((item) => item.enabled) && before.preferences.autoBriefs
            ? nowMs + topicCheckMs
            : Number.POSITIVE_INFINITY,
          !shell.activeRunId && eligibleAt > nowMs ? eligibleAt : Number.POSITIVE_INFINITY,
        );
        if ((!process || deferred) && !topic && !regenBatch) {
          if (manualRegenerate) {
            yield* writeManualStatus({
              lastResult: "no_new_signal",
              lastGeneratedAt: nowIso,
              lastAttemptAt: nowIso,
              cooldownUntil: null,
            });
          }
          scheduled.set(id, { key, at: nextWake });
          return;
        }
        const stop = yield* Deferred.make<void>();
        const ready = yield* lock(
          Effect.gen(function* () {
            const current = yield* assistant.resolvePersonalConversation(id);
            if (
              current.binding.id !== binding.id ||
              current.archived ||
              (yield* file(localFile.read)).sequence !== before.sequence
            )
              return false;
            active.set(id, stop);
            return true;
          }),
        );
        if (!ready) {
          if (manualRegenerate) {
            yield* writeManualStatus({ lastResult: "error", cooldownUntil: null });
          }
          return;
        }

        const commit = (
          options: { readonly digest?: boolean; readonly checkPaused?: boolean },
          apply: (local: Conversation) => Conversation,
        ) =>
          lock(
            Effect.gen(function* () {
              const current = yield* assistant.resolvePersonalConversation(id);
              if (
                current.binding.id !== binding.id ||
                current.archived ||
                (yield* Deferred.isDone(stop))
              )
                return false;
              const latest = yield* file(localFile.read);
              if (options.digest || options.checkPaused) {
                if (yield* file(() => readMemoryPaused(stateDir, binding.id))) return false;
              }
              if (options.digest) {
                const live = yield* threads.getThreadShell(id);
                if (!live || stamp(live) !== key || latest.processedAt !== before.processedAt)
                  return false;
              }
              const next = apply(latest);
              const feedChanged = didFeedOrIdeasChange(latest, next);
              if (next !== latest) yield* input.saveLocal(next, localFile.write);
              return { next, feedChanged } as const;
            }),
          );

        const work = Effect.gen(function* () {
          let updatedAnything = false;
          let modelUnavailable = false;
          let pausedMidFlight = false;

          if (topic) {
            fetchBudget--;
            const articles = yield* fetchTopicNews(topic.query).pipe(
              Effect.orElseSucceed(() => null),
            );
            const checked = DateTime.formatIso(yield* DateTime.now);
            const refreshed = yield* commit({}, (local) =>
              finishTopic(local, topic.id, articles, checked),
            );
            if (!refreshed) return;
            if (refreshed.feedChanged) updatedAnything = true;
            // Public news synthesis strictly excludes private saved excerpts & chat guidance,
            // and is fenced on live memoryPaused state before model invocation AND commit.
            if (!batch && (writerBudget > 0 || manualRegenerate) && articles?.length) {
              const pausedNow = yield* file(() => readMemoryPaused(stateDir, binding.id));
              if (pausedNow) {
                pausedMidFlight = true;
              } else {
                const news = topicBatch(before, refreshed.next, topic.id, newsGuidance);
                if (news) {
                  if (writerBudget > 0) writerBudget--;
                  const entries = yield* input.writer.write(binding.projectId, news.prompt);
                  if (entries === null) {
                    modelUnavailable = true;
                  } else {
                    const newsCommitted = yield* commit({ checkPaused: true }, (local) =>
                      news.apply(local, entries),
                    );
                    if (!newsCommitted) {
                      if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                        pausedMidFlight = true;
                      }
                      return;
                    }
                    if (newsCommitted.feedChanged) updatedAnything = true;
                  }
                }
              }
            }
          }

          if (!pausedMidFlight && process && !deferred) {
            const live = yield* threads.getThreadShell(id);
            if (!live || (!manualRegenerate && stamp(live) !== key)) return;
            if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
              pausedMidFlight = true;
            } else {
              if (batch && writerBudget > 0) writerBudget--;
              const rawEntries = batch
                ? yield* input.writer.write(binding.projectId, batch.prompt)
                : null;
              if (batch && rawEntries === null) modelUnavailable = true;
              const digests = batch ? batch.match(rawEntries) : undefined;
              const finishedAt = DateTime.formatIso(yield* DateTime.now);
              const digestCommitted = yield* commit({ digest: true, checkPaused: true }, (local) =>
                appendDigests(local, fresh, digests, through, finishedAt, {
                  notesOnly: notesOnlyDueToCadence,
                  ...(!manualRegenerate
                    ? { maxFeedItems: editionCheck.policy.maxItemsPerEdition }
                    : {}),
                }),
              );
              if (!digestCommitted) {
                if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                  pausedMidFlight = true;
                }
                return;
              }
              if (digestCommitted.feedChanged) updatedAnything = true;
            }
          } else if (!pausedMidFlight && manualRegenerate && regenBatch) {
            if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
              pausedMidFlight = true;
            } else {
              const rawEntries = yield* input.writer.write(binding.projectId, regenBatch.prompt);
              if (rawEntries === null) modelUnavailable = true;
              const digests = regenBatch.match(rawEntries);
              const finishedAt = DateTime.formatIso(yield* DateTime.now);
              const regenThrough =
                before.processedAt ?? regenBatch.batch.at(-1)?.answer.updatedAt ?? finishedAt;
              const committed = yield* commit({ checkPaused: true }, (local) =>
                appendDigests(local, regenBatch.batch, digests, regenThrough, finishedAt, {
                  feedOnly: true,
                }),
              );
              if (committed) {
                if (committed.feedChanged) updatedAnything = true;
              } else if (yield* file(() => readMemoryPaused(stateDir, binding.id))) {
                pausedMidFlight = true;
              }
            }
          }

          if (updatedAnything) {
            // Serialize edition metadata + proactive budget updates strictly inside the shared
            // journal lock against the latest tasteStore so user reactions/deletes are never
            // clobbered, and notify subscribers after committing!
            yield* lock(
              Effect.gen(function* () {
                const finishedAt = DateTime.formatIso(yield* DateTime.now);
                const editionKind = manualRegenerate
                  ? ("adhoc" as const)
                  : editionKindForDate(new Date(finishedAt));
                const latestConv = yield* file(localFile.read);
                const priorIds = new Set(before.feed.map((item) => item.id));
                const addedIds = latestConv.feed
                  .filter((item) => !priorIds.has(item.id))
                  .map((item) => item.id);
                if (addedIds.length === 0) return;
                const latestTaste = yield* file(tasteStore.read);
                const mergedKinds = [
                  ...addedIds.map((itemId) => ({ itemId, kind: editionKind })),
                  ...latestTaste.editionKinds.filter((e) => !addedIds.includes(e.itemId)),
                ].slice(0, 64);
                yield* file(() =>
                  tasteStore.write({
                    ...latestTaste,
                    sequence: latestTaste.sequence + 1,
                    editionKinds: mergedKinds,
                    updatedAt: finishedAt,
                  }),
                );
                yield* file(() =>
                  proactiveStore.recordEdition({
                    at: finishedAt,
                    kind: editionKind,
                    urgent: false,
                    itemCount: addedIds.length,
                    summary: `${editionKind} edition (${addedIds.length} items)`,
                  }),
                );
                yield* input.notify;
              }),
            ).pipe(Effect.ignore);
          }

          if (manualRegenerate) {
            const finishedAt = DateTime.formatIso(yield* DateTime.now);
            const result: PavraFeedBriefResult = pausedMidFlight
              ? "paused"
              : updatedAnything
                ? modelUnavailable
                  ? "unavailable"
                  : "updated"
                : modelUnavailable
                  ? "unavailable"
                  : "no_new_signal";
            yield* writeManualStatus({
              lastResult: result,
              lastGeneratedAt: finishedAt,
              lastAttemptAt: finishedAt,
              cooldownUntil: null,
            });
          }
          scheduled.set(id, { key, at: nextWake });
        });

        yield* work.pipe(
          Effect.raceFirst(Deferred.await(stop)),
          Effect.ensuring(
            Effect.sync(() => {
              active.delete(id);
            }),
          ),
        );
      });

      yield* inspectBody.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            if (manualRegenerate && !manualStatusWritten) {
              const pausedNow = yield* file(() => readMemoryPaused(stateDir, binding.id)).pipe(
                Effect.orElseSucceed(() => false),
              );
              yield* recordBriefStatus({
                lastResult: pausedNow ? "paused" : "error",
                cooldownUntil: null,
              }).pipe(Effect.ignore);
            }
            if (generating.delete(id)) {
              yield* input.notify;
            }
          }),
        ),
      );
    });
    for (let i = 0; i < shells.length && count < 8; i++) {
      const shell = shells[offset % shells.length]!;
      offset = (offset + 1) % shells.length;
      // A damaged chat must neither stop unrelated chats nor poison the next tick.
      yield* inspect(shell).pipe(Effect.ignore);
    }
  });
  const tick = scan.pipe(Effect.ignore, serial.withPermits(1));
  const run = tick.pipe(
    Effect.andThen(Queue.take(requests).pipe(Effect.timeoutOption("30 seconds"))),
    Effect.forever,
  );
  return { invalidate, isGenerating, requestRegenerate, tick, run };
});
