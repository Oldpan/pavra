import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  PavraJournal,
  PavraJournalUpdate,
  PavraSpacePage,
  PavraSpacePageUpdate,
} from "@t3tools/contracts/pavraJournal";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { AssistantFileError, type Binding } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import type { JournalForgetRequest, JournalForgetResult } from "./memoryForget.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import * as JournalWriter from "./JournalWriter.ts";
import {
  conversationFile,
  editorChat,
  editorId,
  journalView,
  pageFile,
  pageView,
  sharedFile,
  type Conversation,
} from "./journalStore.ts";
import { feedBriefFile, FEED_REGENERATE_COOLDOWN_MS, projectFeedBrief } from "./feedBriefStore.ts";
import {
  applyFeedTasteUpdate,
  buildGettingStartedIdeas,
  feedTasteFile,
  isGettingStartedSeedId,
} from "./feedTasteStore.ts";
import { changeJournal } from "./journalChanges.ts";
import { completedExchanges, reconcileSources } from "./journalDigest.ts";
import { readMemoryPaused } from "./memoryVersioning.ts";
import { proactiveEditionsStore } from "./proactiveEditions.ts";
import { changePage, pageProposal, proposePage } from "./spacePage.ts";
import { makeSchedule } from "./journalSchedule.ts";

type Failure = OrchestrationDispatchCommandError;
export class PavraJournalService extends Context.Service<
  PavraJournalService,
  {
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<PavraJournal, Failure>;
    readonly update: (input: PavraJournalUpdate) => Effect.Effect<void, Failure>;
    readonly subscribePage: (
      threadId: ThreadId,
      spaceId: string,
    ) => Stream.Stream<PavraSpacePage, Failure>;
    readonly updatePage: (input: PavraSpacePageUpdate) => Effect.Effect<PavraSpacePage, Failure>;
    readonly removeForgottenItems: (
      binding: Binding,
      request: JournalForgetRequest,
    ) => Effect.Effect<JournalForgetResult, Failure>;
    readonly tick: Effect.Effect<void>;
    readonly run: Effect.Effect<never>;
  }
>()("t3/pavra/PavraJournalService") {}

const invalid = () =>
  new OrchestrationDispatchCommandError({
    message: "Reopen this assistant conversation and try again.",
  });
const conflict = () =>
  new OrchestrationDispatchCommandError({
    message: "The assistant data changed. Review the latest version and try again.",
  });
const files = <A>(load: () => Promise<A>) => Effect.tryPromise({ try: load, catch: invalid });
const decodeJournal = Schema.decodeUnknownEffect(PavraJournalUpdate);
const decodePage = Schema.decodeUnknownEffect(PavraSpacePageUpdate);
const sameView = Schema.toEquivalence(PavraJournal);
const samePage = Schema.toEquivalence(PavraSpacePage);
const emptyTasks: readonly PavraTaskSummary[] = [];

export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig;
  const assistant = yield* PavraAssistant;
  const tasks = yield* PavraTaskEngine;
  const threads = yield* ThreadManagementService;
  const writer = yield* JournalWriter.JournalWriter;
  const random = yield* SecureRandom.SecureRandom;
  const store = assistantWorkspaceStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  // Wake-ups contain no content. Even a slow subscriber always rereads the current
  // authorized snapshot. Register before the first read so there is no missed update.
  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const wake = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription));
    }),
  );

  const resolve = Effect.fnUntraced(function* (threadId: ThreadId) {
    const conversation = yield* assistant.resolvePersonalConversation(threadId);
    if (assistant.network?.role === "member") return yield* invalid();
    return conversation;
  });
  const progress = (threadId: ThreadId) =>
    assistant.network?.role === "coordinator"
      ? tasks.subscribe(threadId).pipe(Stream.mapError(invalid))
      : Stream.make(emptyTasks);

  const read = Effect.fnUntraced(function* (threadId: ThreadId) {
    const caller = yield* resolve(threadId);
    const localFile = conversationFile(stateDir, caller.binding, threadId);
    const commonFile = sharedFile(stateDir, caller.binding);
    const briefStore = feedBriefFile(stateDir, caller.binding, threadId);
    const tasteStore = feedTasteFile(stateDir, caller.binding, threadId);
    const proactiveStore = proactiveEditionsStore(stateDir, caller.binding, threadId);
    const local = yield* files(localFile.read);
    const common = yield* files(commonFile.read);
    const brief = yield* files(briefStore.read);
    const taste = yield* files(tasteStore.read);
    return {
      caller,
      localFile,
      commonFile,
      briefStore,
      tasteStore,
      proactiveStore,
      local,
      common,
      brief,
      taste,
    };
  });

  const subscribe = (threadId: ThreadId) =>
    Stream.zipLatestAll(wake, assistant.subscribeWorkspace(threadId), progress(threadId)).pipe(
      Stream.mapEffect(([, workspace, owned]) =>
        lock(
          Effect.gen(function* () {
            const { local, common, brief, taste, proactiveStore, caller } = yield* read(threadId);
            // A valid side chat can outlive its main thread. A task update can beat the
            // workspace broadcast during rotation, so refresh the stale snapshot once.
            const current =
              workspace.mainThreadId === caller.binding.threadId
                ? workspace
                : yield* files(() => store.read(caller.binding));
            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);
            const nowIso = DateTime.formatIso(now);
            const proactiveBudget = yield* files(() => proactiveStore.projectBudget(nowIso));
            return journalView(
              reconcileSources(local, current, owned, nowMs),
              common,
              projectFeedBrief(brief, schedule.isGenerating(threadId)),
              {
                taste,
                isMainChat: threadId === caller.binding.threadId,
                nowIso,
                proactiveBudget,
              },
            );
          }),
        ),
      ),
      Stream.changesWith(sameView),
    );

  const dirty = new Set<ThreadId>();
  const saveLocal = (local: Conversation, save: (data: Conversation) => Promise<void>) =>
    Effect.uninterruptible(files(() => save(local)).pipe(Effect.andThen(notify)));

  const update = Effect.fn("PavraJournal.update")(function* (input: PavraJournalUpdate) {
    const { threadId, revision, change } = yield* decodeJournal(input).pipe(
      Effect.mapError(invalid),
    );
    const { caller, localFile, commonFile, briefStore, tasteStore, local, common, brief, taste } =
      yield* read(threadId);
    const projectedBrief = projectFeedBrief(brief, schedule.isGenerating(threadId));
    const isMainChat = threadId === caller.binding.threadId;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);
    const currentView = journalView(local, common, projectedBrief, {
      taste,
      isMainChat,
      nowIso,
    });
    if (revision !== currentView.revision) return yield* conflict();
    if (change.action === "setFeedBrief") {
      const normalized = change.text.trim();
      if (normalized === brief.text) return;
      // Trigger automatic regeneration on any substantive edit (including same-length topic swaps!),
      // not only length-delta changes.
      const substantialChange = normalized.length >= 12;
      yield* Effect.uninterruptible(
        files(() =>
          briefStore.write({
            ...brief,
            text: normalized,
            updatedAt: nowIso,
          }),
        ).pipe(Effect.andThen(notify)),
      );
      if (substantialChange && local.preferences.autoBriefs) {
        const paused = yield* files(() => readMemoryPaused(stateDir, caller.binding.id));
        const lastAttemptMs = brief.lastAttemptAt ? Date.parse(brief.lastAttemptAt) : Number.NaN;
        const inCooldown =
          Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < FEED_REGENERATE_COOLDOWN_MS;
        if (!paused && !inCooldown) {
          yield* schedule.requestRegenerate(threadId);
        }
      }
      return;
    }
    if (change.action === "regenerateFeed") {
      yield* schedule.requestRegenerate(threadId);
      return;
    }
    if (
      change.action === "feedReaction" ||
      change.action === "deleteFeedItem" ||
      change.action === "reorderFeed" ||
      change.action === "ideaFeedback" ||
      change.action === "activateIdea" ||
      change.action === "resetIdeas"
    ) {
      let nextTaste = taste;
      if (change.action === "feedReaction") {
        const targetItem =
          currentView.feed.find((row) => row.id === change.itemId) ??
          currentView.ideas.find((row) => row.id === change.itemId);
        const itemText =
          isMainChat && targetItem ? `${targetItem.title} ${targetItem.detail}` : undefined;
        nextTaste = applyFeedTasteUpdate(
          taste,
          {
            action: "feedReaction",
            itemId: change.itemId,
            reaction: change.reaction,
            ...(itemText ? { itemText } : {}),
          },
          nowIso,
        );
      } else if (change.action === "deleteFeedItem") {
        nextTaste = applyFeedTasteUpdate(
          taste,
          { action: "deleteFeedItem", itemId: change.itemId },
          nowIso,
        );
        // Also remove from local.feed / local.ideas and mark ignored so deleted items never reappear.
        const inLocal =
          local.feed.some((row) => row.id === change.itemId) ||
          local.ideas.some((row) => row.id === change.itemId);
        if (inLocal) {
          const nextLocal: Conversation = {
            ...local,
            sequence: local.sequence + 1,
            feed: local.feed.filter((row) => row.id !== change.itemId),
            ideas: local.ideas.filter((row) => row.id !== change.itemId),
            reminders: local.reminders.filter((id) => id !== change.itemId),
            ignored: [change.itemId, ...local.ignored.filter((id) => id !== change.itemId)].slice(
              0,
              256,
            ),
          };
          yield* saveLocal(nextLocal, localFile.write);
        }
      } else if (change.action === "reorderFeed") {
        nextTaste = applyFeedTasteUpdate(
          taste,
          { action: "reorderFeed", itemIds: change.itemIds },
          nowIso,
        );
      } else if (change.action === "ideaFeedback") {
        nextTaste = applyFeedTasteUpdate(
          taste,
          {
            action: "ideaFeedback",
            itemId: change.itemId,
            reason: change.reason,
            ...(change.note !== undefined ? { note: change.note } : {}),
          },
          nowIso,
        );
        if (
          (change.reason === "not_relevant" || change.reason === "too_repetitive") &&
          local.ideas.some((row) => row.id === change.itemId)
        ) {
          const mapped = change.reason === "not_relevant" ? "irrelevant" : "repetitive";
          const next = changeJournal(
            local,
            common,
            { action: "briefFeedback", itemId: change.itemId, kind: mapped },
            nowIso,
            yield* random.uuidV4(),
            local,
          );
          if (next && next.local !== local) {
            yield* saveLocal(next.local, localFile.write);
          }
        }
      } else if (change.action === "activateIdea") {
        nextTaste = applyFeedTasteUpdate(
          taste,
          { action: "activateIdea", itemId: change.itemId, target: change.target },
          nowIso,
        );
      } else if (change.action === "resetIdeas") {
        nextTaste = applyFeedTasteUpdate(taste, { action: "resetIdeas" }, nowIso);
        // Also clear mirrored idea feedback/signals (`irrelevant`/`repetitive`) in `local.briefing`
        // so resetting ideas genuinely restores previously hidden real ideas too!
        const localIdeaIds = new Set(local.ideas.map((row) => row.id));
        if (local.briefing && localIdeaIds.size > 0) {
          const nextFeedback = local.briefing.feedback.filter(
            (fb) =>
              !(
                localIdeaIds.has(fb.itemId) &&
                (fb.kind === "irrelevant" || fb.kind === "repetitive")
              ),
          );
          const nextSignals = (local.briefing.signals ?? []).filter(
            (sig) => !localIdeaIds.has(sig.itemId),
          );
          if (
            nextFeedback.length !== local.briefing.feedback.length ||
            nextSignals.length !== (local.briefing.signals ?? []).length
          ) {
            const nextLocal: Conversation = {
              ...local,
              sequence: local.sequence + 1,
              briefing: {
                ...local.briefing,
                feedback: nextFeedback,
                ...(local.briefing.signals !== undefined ? { signals: nextSignals } : {}),
                updatedAt: nowIso,
              },
            };
            yield* saveLocal(nextLocal, localFile.write);
          }
        }
      }
      yield* Effect.uninterruptible(
        files(() => tasteStore.write(nextTaste)).pipe(Effect.andThen(notify)),
      );
      return;
    }
    // Support legacy clients issuing `dismiss` or `briefFeedback` against Getting Started seeds.
    if (
      isMainChat &&
      (change.action === "dismiss" || change.action === "briefFeedback") &&
      isGettingStartedSeedId(caller.binding.id, threadId, change.itemId)
    ) {
      const nextTaste =
        change.action === "dismiss"
          ? applyFeedTasteUpdate(taste, { action: "deleteFeedItem", itemId: change.itemId }, nowIso)
          : applyFeedTasteUpdate(
              taste,
              {
                action: "ideaFeedback",
                itemId: change.itemId,
                reason:
                  change.kind === "repetitive"
                    ? "too_repetitive"
                    : change.kind === "later"
                      ? "not_right_now"
                      : "not_relevant",
              },
              nowIso,
            );
      yield* Effect.uninterruptible(
        files(() => tasteStore.write(nextTaste)).pipe(Effect.andThen(notify)),
      );
      return;
    }
    let visible = local;
    if (
      change.action === "acknowledge" ||
      change.action === "dismiss" ||
      change.action === "briefRead" ||
      change.action === "briefFeedback"
    ) {
      const owned = yield* Stream.runHead(progress(threadId));
      const stored = yield* files(() => store.read(caller.binding));
      visible = reconcileSources(
        local,
        stored,
        Option.getOrElse(owned, () => emptyTasks),
        nowMs,
      );
      if (change.action === "briefRead" && isMainChat && visible.ideas.length === 0) {
        const seeds = buildGettingStartedIdeas(caller.binding.id, threadId);
        visible = { ...visible, ideas: [...visible.ideas, ...seeds] };
      }
    }
    const next = changeJournal(local, common, change, nowIso, yield* random.uuidV4(), visible);
    if (!next) return yield* invalid();
    if (local !== next.local) {
      yield* saveLocal(next.local, localFile.write);
      yield* schedule.invalidate(threadId, change);
    }
    if (common !== next.common) {
      yield* Effect.uninterruptible(
        files(() => commonFile.write(next.common)).pipe(Effect.andThen(notify)),
      );
    }
  }, lock);

  const recent = Effect.fnUntraced(function* (threadId: ThreadId) {
    const window = yield* threads
      .getTimelinePage(threadId, {
        view: "messages",
        limit: 32,
        beforePosition: Number.POSITIVE_INFINITY,
      })
      .pipe(Effect.mapError(invalid));
    return completedExchanges(threadId, window.items);
  });

  const pageState = Effect.fnUntraced(function* (threadId: ThreadId, spaceId: string) {
    const { binding } = yield* resolve(threadId);
    const workspace = yield* files(() => store.read(binding));
    const space = workspace.spaces.find((item) => item.id === spaceId);
    if (!space) return yield* invalid();
    const file = pageFile(stateDir, binding, space);
    const page = yield* files(file.read);
    const editor = editorChat(binding, workspace, space);
    if (editor) {
      const owner = yield* resolve(editor.threadId).pipe(Effect.option);
      if (Option.isNone(owner)) {
        // A missing side-chat directory or thread must not make a healthy page unreadable.
        return {
          binding,
          space,
          page,
          editor: undefined,
          workspace: { ...workspace, chats: workspace.chats.filter((chat) => chat !== editor) },
        };
      }
      if (owner.value.binding.id !== binding.id) return yield* invalid();
    }
    return { binding, workspace, space, page, editor };
  });

  const checkProposal = Effect.fnUntraced(function* (threadId: ThreadId, spaceId: string) {
    const data = yield* pageState(threadId, spaceId);
    const { binding, workspace, space, editor, page } = data;
    if (!editor || editor.archived) return pageView(binding, workspace, space, page);
    const response = (yield* recent(editor.threadId)).findLast(
      ({ answer }) => pageProposal(answer) !== null,
    )?.answer;
    const next = response ? proposePage(page, response) : page;
    if (next !== page) {
      const committed = yield* Effect.uninterruptible(
        assistant
          .commitPage(threadId, next, editor.threadId)
          .pipe(Effect.tap((ok) => (ok ? notify : Effect.void))),
      );
      if (!committed) return pageView(binding, workspace, space, page);
    }
    return pageView(binding, workspace, space, next);
  });

  const subscribePage = (threadId: ThreadId, spaceId: string) =>
    Stream.zipLatest(wake, assistant.subscribeWorkspace(threadId)).pipe(
      Stream.mapEffect(() => lock(checkProposal(threadId, spaceId))),
      Stream.changesWith(samePage),
    );

  const updatePage = Effect.fn("PavraJournal.updatePage")(function* (input: PavraSpacePageUpdate) {
    const { threadId, spaceId, revision, change } = yield* decodePage(input).pipe(
      Effect.mapError(invalid),
    );
    const { binding, workspace, space, page, editor } = yield* pageState(threadId, spaceId);
    const current = pageView(binding, workspace, space, page);
    if (current.revision !== revision) return yield* conflict();
    if (change.action === "openEditor") {
      if (editor && !editor.archived) return current;
      const id = editorId(binding, space);
      const target = sideChatThreadId(id);
      if (!editor && workspace.chats.some((row) => row.threadId === target))
        return yield* invalid();
      yield* assistant.updateWorkspace(
        {
          threadId,
          revision: workspace.revision,
          change: editor
            ? { action: "chat", title: editor.title, threadId: target, spaceId, archived: false }
            : { action: "newChat", title: space.title, spaceId, id },
        },
        editor ? undefined : space,
      );
      const after = yield* pageState(threadId, spaceId);
      if (
        !after.editor ||
        after.editor.archived ||
        after.binding.id !== binding.id ||
        after.space.generation !== space.generation
      )
        return yield* conflict();
      return pageView(after.binding, after.workspace, after.space, after.page);
    }
    const next = changePage(page, change, DateTime.formatIso(yield* DateTime.now));
    if (next === null) return yield* invalid();
    if (next !== page) {
      yield* Effect.uninterruptible(
        assistant.commitPage(threadId, next).pipe(Effect.andThen(notify)),
      );
    }
    return pageView(binding, workspace, space, next);
  }, lock);

  const removeForgottenItems = Effect.fn("PavraJournal.removeForgottenItems")(function* (
    binding: Binding,
    request: JournalForgetRequest,
  ) {
    // Revalidate all expected journal & shared sequences under the shared journal lock BEFORE mutating.
    const verifiedConvs: Array<{
      readonly file: ReturnType<typeof conversationFile>;
      readonly conv: Conversation;
      readonly noteIds: ReadonlySet<string>;
    }> = [];
    for (const [convThreadId, noteIds] of request.privateNotesByThread) {
      if (noteIds.size === 0) continue;
      const convFile = conversationFile(stateDir, binding, convThreadId);
      const conv = yield* files(convFile.read);
      const expectedSeq = request.expectedJournalSequences[convThreadId];
      if (expectedSeq === undefined || conv.sequence !== expectedSeq) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Private notes changed since preview. Refresh the forget preview and try again.",
        });
      }
      verifiedConvs.push({ file: convFile, conv, noteIds });
    }

    let commonToWrite: {
      readonly file: ReturnType<typeof sharedFile>;
      readonly common: Awaited<ReturnType<ReturnType<typeof sharedFile>["read"]>>;
    } | null = null;
    if (request.sharedSummaryIds.size > 0) {
      const commonFile = sharedFile(stateDir, binding);
      const common = yield* files(commonFile.read);
      if (common.sequence !== request.expectedSharedSequence) {
        return yield* new OrchestrationDispatchCommandError({
          message:
            "Shared summaries changed since preview. Refresh the forget preview and try again.",
        });
      }
      commonToWrite = { file: commonFile, common };
    }

    let removedPrivateNotes = 0;
    for (const { file: convFile, conv, noteIds } of verifiedConvs) {
      const kept = conv.notes.filter((n) => !noteIds.has(n.id));
      const dropped = conv.notes.length - kept.length;
      if (dropped > 0) {
        removedPrivateNotes += dropped;
        const ignored = [
          ...Array.from(noteIds),
          ...conv.ignored.filter((id) => !noteIds.has(id)),
        ].slice(0, 256);
        yield* Effect.uninterruptible(
          files(() =>
            convFile.write({
              ...conv,
              sequence: conv.sequence + 1,
              notes: kept,
              ignored,
            }),
          ),
        );
      }
    }

    let removedSharedSummaries = 0;
    if (commonToWrite) {
      const kept = commonToWrite.common.shared.filter(
        (row) => !request.sharedSummaryIds.has(row.id),
      );
      removedSharedSummaries = commonToWrite.common.shared.length - kept.length;
      if (removedSharedSummaries > 0) {
        yield* Effect.uninterruptible(
          files(() =>
            commonToWrite.file.write({
              ...commonToWrite.common,
              sequence: commonToWrite.common.sequence + 1,
              shared: kept,
            }),
          ),
        );
      }
    }

    if (removedPrivateNotes > 0 || removedSharedSummaries > 0) {
      yield* notify;
    }

    void AssistantFileError;
    return { removedPrivateNotes, removedSharedSummaries };
  }, lock);

  const schedule = yield* makeSchedule({
    assistant,
    threads,
    writer,
    stateDir,
    dirty,
    lock,
    recent,
    saveLocal,
    notify,
    checkProposal: (threadId, spaceId) => lock(checkProposal(threadId, spaceId)),
  });
  return PavraJournalService.of({
    subscribe,
    update,
    subscribePage,
    updatePage,
    removeForgottenItems,
    tick: schedule.tick,
    run: schedule.run,
  });
});

export const layer = Layer.effect(PavraJournalService, make).pipe(
  Layer.provide(JournalWriter.layer),
);
