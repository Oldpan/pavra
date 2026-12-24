import type {
  OrchestrationDispatchCommandError,
  OrchestrationV2ThreadShell,
  PavraJournalChange,
  PavraSpacePage,
  ThreadId,
} from "@t3tools/contracts";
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
import { buildFeedGuidanceBlock, feedBriefFile } from "./feedBriefStore.ts";
import { conversationFile, pageForEditor, type Conversation } from "./journalStore.ts";
import { readMemoryPaused } from "./memoryVersioning.ts";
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
      change.action === "regenerateFeed"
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
      scheduled.clear();
      dirty.clear();
      lastBinding = binding.id;
    }
    const workspace = yield* file(() => store.read(binding));
    const ids = [
      binding.threadId,
      ...workspace.chats.filter((chat) => !chat.archived).map((chat) => chat.threadId),
    ];
    const allowed = new Set(ids);
    for (const id of scheduled.keys()) if (!allowed.has(id)) scheduled.delete(id);
    for (const id of dirty) if (!allowed.has(id)) dirty.delete(id);
    const snapshot = yield* threads.getShellSnapshot({ threadIds: ids, location: "active" });
    const shells = snapshot.threads.filter(
      (shell) => allowed.has(shell.id) && !shell.archivedAt && !shell.deletedAt,
    );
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
      const owner = yield* assistant.resolvePersonalConversation(id);
      if (owner.binding.id !== binding.id || owner.archived) {
        regenerateRequested.delete(id);
        return;
      }
      const before = yield* file(localFile.read);
      const storedBrief = yield* file(briefStore.read);
      const memoryPaused = yield* file(() => readMemoryPaused(stateDir, binding.id));
      const manualRegenerate = regenerateRequested.delete(id);
      const guidance = buildFeedGuidanceBlock({
        feedBriefText: storedBrief.text,
        briefing: before.briefing,
        savedExcerpts: workspace.saved.map((entry) => entry.text),
      });
      if (manualRegenerate && memoryPaused) {
        const pausedAt = DateTime.formatIso(yield* DateTime.now);
        yield* file(() =>
          briefStore.write({
            ...storedBrief,
            lastGeneratedAt: pausedAt,
            lastResult: "paused",
          }),
        );
        yield* input.notify;
        return;
      }
      const due = manualRegenerate
        ? before.preferences.autoBriefs
          ? before.topics.filter((item) => item.enabled)
          : []
        : dueTopics(before, now);
      const topic = fetchBudget > 0 ? due[0] : undefined;
      const eligibleAt = idleSince(shell) + idleMs;
      const readMessages =
        !memoryPaused &&
        (manualRegenerate
          ? before.preferences.autoBriefs && !!shell.latestRunId
          : (before.preferences.autoNotes || before.preferences.autoBriefs) &&
            !shell.activeRunId &&
            now >= eligibleAt &&
            !!shell.latestRunId &&
            (!before.processedAt || idleSince(shell) > Date.parse(before.processedAt)));
      const pairs = readMessages ? yield* input.recent(id) : [];
      const through = pairs.at(-1)?.answer.updatedAt;
      const process =
        !!through && (!before.processedAt || Date.parse(through) > Date.parse(before.processedAt));
      const fresh = process ? eligibleExchanges(before, pairs) : [];
      const batch = digestBatch(before, fresh, started - idleMs, guidance);
      const regenBatch =
        manualRegenerate && !batch ? regenerateDigestBatch(before, pairs, guidance) : null;
      const deferred = !manualRegenerate && batch !== null && writerBudget === 0;
      const nextWake = Math.min(
        due.length > (topic ? 1 : 0) || deferred ? now : Number.POSITIVE_INFINITY,
        before.topics.some((item) => item.enabled) && before.preferences.autoBriefs
          ? now + topicCheckMs
          : Number.POSITIVE_INFINITY,
        !shell.activeRunId && eligibleAt > now ? eligibleAt : Number.POSITIVE_INFINITY,
      );
      if ((!process || deferred) && !topic && !regenBatch) {
        if (manualRegenerate) {
          const doneAt = DateTime.formatIso(yield* DateTime.now);
          yield* file(() =>
            briefStore.write({
              ...storedBrief,
              lastGeneratedAt: doneAt,
              lastResult: "no_new_signal",
            }),
          );
          yield* input.notify;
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
          if (manualRegenerate) generating.add(id);
          return true;
        }),
      );
      if (!ready) return;
      if (manualRegenerate) yield* input.notify;
      // Fetches depend on the topic permission, not the chat's last message.
      // Commit them before attempting a slower, conversation-dependent digest.
      const commit = (digest: boolean, apply: (local: Conversation) => Conversation) =>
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
            if (digest) {
              if (yield* file(() => readMemoryPaused(stateDir, binding.id))) return false;
              const live = yield* threads.getThreadShell(id);
              if (!live || stamp(live) !== key || latest.processedAt !== before.processedAt)
                return false;
            }
            const next = apply(latest);
            if (next !== latest) yield* input.saveLocal(next, localFile.write);
            return next;
          }),
        );
      const work = Effect.gen(function* () {
        let updatedAnything = false;
        let modelUnavailable = false;
        if (topic) {
          fetchBudget--;
          const articles = yield* fetchTopicNews(topic.query).pipe(
            Effect.orElseSucceed(() => null),
          );
          const checked = DateTime.formatIso(yield* DateTime.now);
          const refreshed = yield* commit(false, (local) =>
            finishTopic(local, topic.id, articles, checked),
          );
          if (!refreshed) return;
          if (articles?.length) updatedAnything = true;
          // Publish source links first. An idle conversation gets the one writer
          // slot ahead of optional commentary on fresh headlines.
          if (!batch && (writerBudget > 0 || manualRegenerate) && articles?.length) {
            const news = topicBatch(before, refreshed, topic.id, guidance);
            if (news) {
              if (writerBudget > 0) writerBudget--;
              const entries = yield* input.writer.write(binding.projectId, news.prompt);
              if (entries && !(yield* commit(false, (local) => news.apply(local, entries)))) return;
            }
          }
        }
        if (process && !deferred) {
          const live = yield* threads.getThreadShell(id);
          if (!live || (!manualRegenerate && stamp(live) !== key)) return;
          if (batch && writerBudget > 0) writerBudget--;
          const rawEntries = batch
            ? yield* input.writer.write(binding.projectId, batch.prompt)
            : null;
          if (batch && rawEntries === null) modelUnavailable = true;
          const digests = batch ? batch.match(rawEntries) : undefined;
          const finishedAt = DateTime.formatIso(yield* DateTime.now);
          if (
            !(yield* commit(true, (local) =>
              appendDigests(local, fresh, digests, through, finishedAt),
            ))
          )
            return;
          if (fresh.length > 0) updatedAnything = true;
        } else if (manualRegenerate && regenBatch) {
          const rawEntries = yield* input.writer.write(binding.projectId, regenBatch.prompt);
          if (rawEntries === null) modelUnavailable = true;
          const digests = regenBatch.match(rawEntries);
          const finishedAt = DateTime.formatIso(yield* DateTime.now);
          const regenThrough =
            before.processedAt ?? regenBatch.batch.at(-1)?.answer.updatedAt ?? finishedAt;
          const committed = yield* commit(false, (local) =>
            appendDigests(local, regenBatch.batch, digests, regenThrough, finishedAt, {
              feedOnly: true,
            }),
          );
          if (committed) updatedAnything = true;
        }
        if (manualRegenerate) {
          const latestBrief = yield* file(briefStore.read);
          const finishedAt = DateTime.formatIso(yield* DateTime.now);
          yield* file(() =>
            briefStore.write({
              ...latestBrief,
              lastGeneratedAt: finishedAt,
              lastResult: updatedAnything
                ? modelUnavailable
                  ? "unavailable"
                  : "updated"
                : "no_new_signal",
            }),
          );
        }
        scheduled.set(id, { key, at: nextWake });
      });
      yield* work.pipe(
        Effect.raceFirst(Deferred.await(stop)),
        Effect.ensuring(
          Effect.gen(function* () {
            active.delete(id);
            if (generating.delete(id)) yield* input.notify;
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
