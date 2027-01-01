import {
  CommandId,
  MessageId,
  type IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { PavraTaskSummary } from "@t3tools/contracts/pavraAssistant";
import {
  type PavraIdeaExecutionTarget,
  type PavraIdeaResultRef,
  PavraJournal,
  PavraJournalUpdate,
  PavraSpacePage,
  PavraSpacePageUpdate,
} from "@t3tools/contracts/pavraJournal";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { AssistantFileError, type Binding } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
import { chatPinStore } from "./chatPinStore.ts";
import type { JournalForgetRequest, JournalForgetResult } from "./memoryForget.ts";
import { PavraAssistant } from "./PavraAssistant.ts";
import { PavraBackgroundRunner } from "./PavraBackgroundRunner.ts";
import { PavraHeartbeatService } from "./PavraHeartbeatService.ts";
import { PavraProactiveService } from "./PavraProactiveService.ts";
import { PavraTaskEngine } from "./PavraTaskEngine.ts";
import { PavraWebResearch } from "./pavraWebResearch.ts";
import * as JournalWriter from "./JournalWriter.ts";
import { heartbeatStore } from "./heartbeatStore.ts";
import { ideaExecutionsStore } from "./ideaExecutionsStore.ts";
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
import { pruneBriefing } from "./briefing.ts";
import { changeJournal } from "./journalChanges.ts";
import {
  completedExchanges,
  isSensitivePersonalClause,
  reconcileSources,
} from "./journalDigest.ts";
import {
  fingerprintSourceHandle,
  redactMemorySecrets,
  sha256Hex,
  textMatchesExclusionLookup,
} from "./memoryRedaction.ts";
import {
  buildExclusionLookup,
  memoryVersionStore,
  mergeExclusionLookups,
  readMemoryPaused,
  type MemoryExclusionsStore,
} from "./memoryVersioning.ts";
import { onFeedTasteStoreChanged, onSideChatRetired } from "./memoryWriteCoordinator.ts";
import {
  proactiveEditionsStore,
  proactiveOutreachStore,
  type StoredProactivityChange,
} from "./proactiveEditions.ts";
import { changePage, pageProposal, proposePage } from "./spacePage.ts";
import { appProposal, spaceAppsStore } from "./spaceAppsStore.ts";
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
    readonly notifyChanged: Effect.Effect<void>;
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
  const runnerOpt = yield* Effect.serviceOption(PavraBackgroundRunner);
  const webResearchOpt = yield* Effect.serviceOption(PavraWebResearch);
  const heartbeatOpt = yield* Effect.serviceOption(PavraHeartbeatService);
  const proactiveOpt = yield* Effect.serviceOption(PavraProactiveService);
  const random = yield* SecureRandom.SecureRandom;
  const store = assistantWorkspaceStore(stateDir);
  const pinStore = chatPinStore(stateDir);
  const hbStore = heartbeatStore(stateDir);
  const outreachStore = proactiveOutreachStore(stateDir);
  const ideaExecStore = ideaExecutionsStore(stateDir);
  const versionStore = memoryVersionStore(stateDir);
  // Global lock order (memoryWriteCoordinator.ts): `pageSerial` (Rank 2) handles Space Page
  // mutations and may call PavraAssistant (Rank 3) or leaf locks (Rank 6), never `serial` (Rank 5).
  // `serial` (Rank 5) handles journal/shared/Forget mutations and may acquire only Rank 6 leaf locks.
  const pageSerial = yield* Semaphore.make(1);
  const pageLock = pageSerial.withPermits(1);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  // Wake-ups contain no content. Even a slow subscriber always rereads the current
  // authorized snapshot. Register before the first read so there is no missed update.
  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const externalFeedTasteChanges = Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          onFeedTasteStoreChanged(stateDir, () => {
            Queue.offerUnsafe(queue, undefined);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
  const externalSideRetiredChanges = Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          onSideChatRetired(stateDir, () => {
            Queue.offerUnsafe(queue, undefined);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
  const wake = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      const localStream = Stream.fromSubscription(subscription);
      const extraStreams: Stream.Stream<void>[] = [
        localStream,
        externalFeedTasteChanges,
        externalSideRetiredChanges,
      ];
      if (Option.isSome(heartbeatOpt)) extraStreams.push(heartbeatOpt.value.changes);
      if (Option.isSome(proactiveOpt)) extraStreams.push(proactiveOpt.value.changes);
      const merged = Stream.mergeAll(extraStreams, { concurrency: extraStreams.length });
      return Stream.concat(Stream.make(undefined), merged);
    }),
  );

  const resolve = Effect.fnUntraced(function* (threadId: ThreadId) {
    const conversation = yield* assistant.resolvePersonalConversation(threadId);
    if (assistant.network?.role === "member") return yield* invalid();
    return conversation;
  });
  const progress = (threadId: ThreadId) =>
    assistant.network?.role === "coordinator"
      ? tasks.subscribe(threadId, { includeSideChats: false }).pipe(Stream.mapError(invalid))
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
    const ideaExecutions = yield* files(() => ideaExecStore.read(caller.binding.id));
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
      ideaExecutions,
    };
  });

  const subscribe = (threadId: ThreadId) =>
    Stream.zipLatestAll(wake, assistant.subscribeWorkspace(threadId), progress(threadId)).pipe(
      Stream.mapEffect(([, workspace, owned]) =>
        lock(
          Effect.gen(function* () {
            const { local, common, brief, taste, ideaExecutions, proactiveStore, caller } =
              yield* read(threadId);
            // A valid side chat can outlive its main thread. A task update can beat the
            // workspace broadcast during rotation, so refresh the stale snapshot once.
            const current =
              workspace.mainThreadId === caller.binding.threadId
                ? workspace
                : yield* files(() => store.read(caller.binding));
            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);
            const nowIso = DateTime.formatIso(now);
            const isMainChat = threadId === caller.binding.threadId;

            // Read live exclusions and pin state fail-closed so forgotten or archived/deleted
            // side-chat text NEVER projects into Activity UI (`heartbeatLastSummary` or
            // `recentOutreachChanges`), even if storage is unreadable or un-scrubbed.
            const privacyGuard = yield* Effect.tryPromise({
              try: () =>
                Promise.all([
                  versionStore.readExclusions(caller.binding.id),
                  pinStore.read(caller.binding.id),
                ]),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => null));

            const inactiveSideChats = new Set<ThreadId>();
            let projectionExclusions: ReturnType<typeof buildExclusionLookup> | null = null;
            if (privacyGuard !== null) {
              const [exclusionsStore, pinState] = privacyGuard;
              for (const tid of pinState.deletedThreadIds) {
                inactiveSideChats.add(tid);
              }
              for (const chat of current.chats) {
                if (chat.archived) {
                  inactiveSideChats.add(chat.threadId);
                }
              }
              let combined = buildExclusionLookup(exclusionsStore, threadId);
              if (isMainChat) {
                // Include exclusions from active side chats AND any side-scoped exclusion entry
                // so side-chat forgotten terms never surface in Main Chat Activity summaries.
                for (const chat of current.chats) {
                  combined = mergeExclusionLookups(
                    combined,
                    buildExclusionLookup(exclusionsStore, chat.threadId),
                  );
                }
                for (const excl of exclusionsStore.exclusions) {
                  if (excl.scopeKey.startsWith("thread:")) {
                    const sideTid = excl.scopeKey.slice("thread:".length) as ThreadId;
                    combined = mergeExclusionLookups(
                      combined,
                      buildExclusionLookup(exclusionsStore, sideTid),
                    );
                  }
                }
              }
              projectionExclusions = combined;
            }

            const filterOutreachChange = (change: StoredProactivityChange): boolean => {
              if (projectionExclusions === null) return false;
              if (
                change.originThreadId !== undefined &&
                inactiveSideChats.has(change.originThreadId)
              ) {
                return false;
              }
              if (change.originThreadIds?.some((tid) => inactiveSideChats.has(tid))) {
                return false;
              }
              return !textMatchesExclusionLookup(change.summary, projectionExclusions);
            };

            const baseBudget = yield* files(() =>
              proactiveStore.projectBudget(nowIso, local.sequence, {
                filterChange: filterOutreachChange,
              }),
            );
            let proactiveBudget = baseBudget;
            if (isMainChat) {
              const [hbState, outreachState] = yield* Effect.tryPromise({
                try: () =>
                  Promise.all([
                    hbStore.read(caller.binding.id).catch(() => null),
                    outreachStore.read(caller.binding.id).catch(() => null),
                  ]),
                catch: () => [null, null] as const,
              }).pipe(Effect.orElseSucceed(() => [null, null] as const));
              const safeHeartbeatSummary =
                hbState?.lastSummary &&
                projectionExclusions !== null &&
                !hbState.recentFindings.some(
                  (f) =>
                    (f.originThreadId !== undefined && inactiveSideChats.has(f.originThreadId)) ||
                    textMatchesExclusionLookup(f.title, projectionExclusions) ||
                    textMatchesExclusionLookup(f.detail, projectionExclusions),
                ) &&
                !textMatchesExclusionLookup(hbState.lastSummary, projectionExclusions)
                  ? hbState.lastSummary
                  : null;
              proactiveBudget = {
                ...baseBudget,
                ...(hbState
                  ? {
                      heartbeatStatus: hbState.lastStatus,
                      heartbeatLastRunAt: hbState.lastRunAt,
                      heartbeatNextRunAt: hbState.nextRunAt,
                      heartbeatIntervalMinutes: hbState.intervalMinutes,
                      heartbeatChecklistCount: hbState.checklistCount,
                      heartbeatLastSummary: safeHeartbeatSummary,
                    }
                  : {}),
                ...(outreachState
                  ? {
                      outreachLastAt: outreachState.lastDeliveredAt,
                      outreachLastDecision: outreachState.lastDecision,
                    }
                  : {}),
              };
            }
            return journalView(
              reconcileSources(local, current, owned, nowMs),
              common,
              projectFeedBrief(brief, schedule.isGenerating(threadId)),
              {
                taste,
                isMainChat,
                nowIso,
                proactiveBudget,
                ideaExecutions,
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

  const deterministicUuid = (seed: string): string => {
    const hash = sha256Hex(seed);
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };

  const extractExitErrorMessage = (exit: Exit.Exit<unknown, unknown>): string => {
    if (!Exit.isFailure(exit)) return "Execution failed.";
    for (const reason of exit.cause.reasons) {
      if (reason._tag === "Fail") {
        const err = reason.error;
        if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
          const msg = err.message.trim();
          if (msg) return msg;
        }
      }
    }
    for (const reason of exit.cause.reasons) {
      if (reason._tag === "Interrupt") {
        return "Idea execution was interrupted.";
      }
    }
    for (const reason of exit.cause.reasons) {
      if (reason._tag === "Die") {
        const defect = reason.defect;
        if (
          defect &&
          typeof defect === "object" &&
          "message" in defect &&
          typeof defect.message === "string"
        ) {
          const msg = defect.message.trim();
          if (msg) return msg;
        }
        return "Idea execution failed unexpectedly.";
      }
    }
    return "Execution failed.";
  };

  const executeIdeaAction = Effect.fn("PavraJournal.executeIdea")(function* (input: {
    readonly threadId: ThreadId;
    readonly revision: string;
    readonly itemId: string;
    readonly requestedTarget?: PavraIdeaExecutionTarget;
  }) {
    const nowUtc = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowUtc);
    const nowIso = DateTime.formatIso(nowUtc) as IsoDateTime;

    const buildIdeaExclusionCheck = (params: {
      readonly exclusionsStore: MemoryExclusionsStore;
      readonly bindingThreadId: ThreadId;
      readonly callerThreadId: ThreadId;
      readonly itemId: string;
      readonly source?:
        | { readonly kind: "message"; readonly threadId: ThreadId; readonly messageId: string }
        | { readonly kind: "task"; readonly taskId: string }
        | { readonly kind: string };
      readonly provenance?: {
        readonly requestMessageId: string;
        readonly answerMessageId: string;
        readonly extraMessageIds?: readonly string[] | undefined;
      };
      readonly texts: ReadonlyArray<string | undefined>;
    }): boolean => {
      let lookup = buildExclusionLookup(params.exclusionsStore, params.callerThreadId);
      if (params.bindingThreadId !== params.callerThreadId) {
        lookup = mergeExclusionLookups(
          lookup,
          buildExclusionLookup(params.exclusionsStore, params.bindingThreadId),
        );
      }
      const sourceThreadId =
        params.source &&
        params.source.kind === "message" &&
        "threadId" in params.source &&
        typeof params.source.threadId === "string"
          ? (params.source.threadId as ThreadId)
          : undefined;
      if (sourceThreadId && sourceThreadId !== params.callerThreadId) {
        lookup = mergeExclusionLookups(
          lookup,
          buildExclusionLookup(params.exclusionsStore, sourceThreadId),
        );
      }

      const handles: string[] = [`idea:${params.callerThreadId}:${params.itemId}`];
      if (
        params.source &&
        params.source.kind === "message" &&
        "threadId" in params.source &&
        "messageId" in params.source &&
        typeof params.source.threadId === "string" &&
        typeof params.source.messageId === "string"
      ) {
        handles.push(
          `message:${params.source.threadId}:${params.source.messageId}`,
          `chat:${params.source.threadId}:${params.source.messageId}`,
        );
      } else if (
        params.source &&
        params.source.kind === "task" &&
        "taskId" in params.source &&
        typeof params.source.taskId === "string"
      ) {
        handles.push(`task:${params.source.taskId}`);
      }
      if (params.provenance) {
        const msgIds = [
          params.provenance.requestMessageId,
          params.provenance.answerMessageId,
          ...(params.provenance.extraMessageIds ?? []),
        ];
        const handleScopes = new Set<ThreadId>([params.callerThreadId]);
        if (sourceThreadId) handleScopes.add(sourceThreadId);
        for (const tid of handleScopes) {
          for (const msgId of msgIds) {
            handles.push(`message:${tid}:${msgId}`, `chat:${tid}:${msgId}`);
          }
        }
      }
      if (handles.some((h) => lookup.sourceHandleHashes.has(fingerprintSourceHandle(h)))) {
        return true;
      }
      for (const text of params.texts) {
        if (!text) continue;
        if (textMatchesExclusionLookup(text, lookup)) return true;
        if (isSensitivePersonalClause(redactMemorySecrets(text).text)) return true;
      }
      return false;
    };

    // Phase 1: Validate caller (Main-Chat-only!), revision, pause/Forget exclusions (including
    // editorialProvenance handles & CJK/token spans), and claim per-idea execution idempotently
    // under the short journal lock before releasing it for async thread/workspace work.
    const prepared = yield* lock(
      Effect.gen(function* () {
        const { caller, local, common, brief, taste, ideaExecutions } = yield* read(input.threadId);
        // Executable scored Ideas are strictly Main-Chat-only so side chats can never impersonate Main Chat.
        if (input.threadId !== caller.binding.threadId) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Ideas can only be executed from the main assistant chat.",
          });
        }
        if (caller.archived) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Restore this conversation before executing an idea.",
          });
        }
        const paused = yield* files(() => readMemoryPaused(stateDir, caller.binding.id));
        if (paused) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Idea execution is paused while memory is paused.",
          });
        }
        const projectedBrief = projectFeedBrief(brief, schedule.isGenerating(input.threadId));
        const isMainChat = input.threadId === caller.binding.threadId;
        const currentView = journalView(local, common, projectedBrief, {
          taste,
          isMainChat,
          nowIso,
          ideaExecutions,
        });
        if (input.revision !== currentView.revision) return yield* conflict();

        if (
          local.ignored.includes(input.itemId) ||
          taste.deletedIds.includes(input.itemId) ||
          taste.ideaFeedback.some((fb) => fb.itemId === input.itemId)
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message: "This idea was removed and cannot be executed.",
          });
        }
        const targetIdea = currentView.ideas.find((row) => row.id === input.itemId);
        if (!targetIdea) {
          return yield* new OrchestrationDispatchCommandError({
            message: "Idea not found in this conversation.",
          });
        }

        const storedExec = ideaExecutions.entries.find(
          (entry) => entry.itemId === input.itemId && entry.threadId === input.threadId,
        );
        const provenance = taste.editorialProvenance?.find((row) => row.itemId === input.itemId);
        const exclusionsStore = yield* files(() => versionStore.readExclusions(caller.binding.id));
        if (
          buildIdeaExclusionCheck({
            exclusionsStore,
            bindingThreadId: caller.binding.threadId,
            callerThreadId: input.threadId,
            itemId: input.itemId,
            source: targetIdea.source,
            ...(provenance ? { provenance } : {}),
            texts: [
              targetIdea.title,
              targetIdea.detail,
              targetIdea.whyDidISeeThis,
              targetIdea.actionPlan?.title,
              targetIdea.actionPlan?.detail,
              targetIdea.actionPlan?.prompt,
              storedExec?.actionPlan?.title,
              storedExec?.actionPlan?.detail,
              storedExec?.actionPlan?.prompt,
            ],
          })
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message: "This idea matches a forgotten or restricted topic and cannot be executed.",
          });
        }

        const target: PavraIdeaExecutionTarget =
          input.requestedTarget ?? storedExec?.actionPlan?.target ?? "side_chat";
        const planTitle =
          redactMemorySecrets(storedExec?.actionPlan?.title ?? targetIdea.title)
            .text.trim()
            .slice(0, 120) || targetIdea.title.slice(0, 120);
        const planDetail = redactMemorySecrets(storedExec?.actionPlan?.detail ?? targetIdea.detail)
          .text.trim()
          .slice(0, 500);
        const defaultPrompt = planDetail
          ? `Let's work on this idea: ${planTitle}\n\nContext: ${planDetail}`
          : `Let's work on this idea: ${planTitle}`;
        const planPrompt = redactMemorySecrets(storedExec?.actionPlan?.prompt ?? defaultPrompt)
          .text.trim()
          .slice(0, 2000);
        const planSpaceId = storedExec?.actionPlan?.spaceId;

        const begin = yield* files(() =>
          ideaExecStore.tryBeginExecution(caller.binding.id, {
            itemId: input.itemId,
            threadId: input.threadId,
            target,
            planTitle,
            ...(planDetail ? { planDetail } : {}),
            ...(planPrompt ? { planPrompt } : {}),
            nowIso,
            nowMs,
          }),
        );
        if (begin.status === "started") {
          yield* notify;
        }
        return {
          status: begin.status,
          binding: caller.binding,
          target,
          planTitle,
          planDetail,
          planPrompt,
          planSpaceId,
          targetIdea,
          ...(provenance ? { provenance } : {}),
        };
      }),
    );

    if (prepared.status !== "started") {
      return;
    }

    // Phase 2: Execute OUTSIDE the global journal serial lock so async thread creation/dispatch
    // never starves journal subscriptions or concurrent updates. Wrapped in `Effect.onExit` with
    // `Effect.uninterruptible` cleanup so ANY failure, fiber interrupt, or defect marks `failed`
    // instead of permanently wedging `in_progress`.
    const {
      binding,
      target,
      planTitle,
      planDetail,
      planPrompt,
      planSpaceId,
      targetIdea,
      provenance,
    } = prepared;
    const localFile = conversationFile(stateDir, binding, input.threadId);
    const tasteStore = feedTasteFile(stateDir, binding, input.threadId);

    const executeBody = Effect.gen(function* (): Effect.fn.Return<
      PavraIdeaResultRef,
      OrchestrationDispatchCommandError
    > {
      // Re-verify pause state, live item existence, and live Forget exclusions right before ANY
      // side effect (side-chat creation, goal addition, space creation/openEditor).
      const [pausedBeforeExec, liveLocal, liveTaste, liveExclStore] = yield* Effect.all([
        files(() => readMemoryPaused(stateDir, binding.id)),
        files(localFile.read),
        files(tasteStore.read),
        files(() => versionStore.readExclusions(binding.id)),
      ]);
      if (pausedBeforeExec) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Idea execution was cancelled because memory was paused.",
        });
      }
      const isSeed = isGettingStartedSeedId(binding.id, input.threadId, input.itemId);
      const liveItem = liveLocal.ideas.find((row) => row.id === input.itemId);
      const stillAlive =
        !liveLocal.ignored.includes(input.itemId) &&
        !liveTaste.deletedIds.includes(input.itemId) &&
        !liveTaste.ideaFeedback.some((fb) => fb.itemId === input.itemId) &&
        (liveItem !== undefined ||
          (isSeed && !(liveTaste.onboardingDismissedSeedIds ?? []).includes(input.itemId)));
      if (!stillAlive) {
        return yield* new OrchestrationDispatchCommandError({
          message: "This idea was removed or forgotten before execution could start.",
        });
      }
      const liveProvenance =
        liveTaste.editorialProvenance?.find((row) => row.itemId === input.itemId) ?? provenance;
      if (
        buildIdeaExclusionCheck({
          exclusionsStore: liveExclStore,
          bindingThreadId: binding.threadId,
          callerThreadId: input.threadId,
          itemId: input.itemId,
          source: liveItem?.source ?? targetIdea.source,
          ...(liveProvenance ? { provenance: liveProvenance } : {}),
          texts: [
            liveItem?.title,
            liveItem?.detail,
            targetIdea.title,
            targetIdea.detail,
            planTitle,
            planDetail,
            planPrompt,
          ],
        })
      ) {
        return yield* new OrchestrationDispatchCommandError({
          message: "This idea was forgotten and cannot be executed.",
        });
      }

      if (target === "side_chat") {
        if (typeof assistant.createSideChatForHub !== "function") {
          return yield* new OrchestrationDispatchCommandError({
            message: "Side-chat creation is unavailable on this host.",
          });
        }
        const ws = yield* files(() => store.read(binding));
        const validSpaceId =
          planSpaceId && ws.spaces.some((s) => s.id === planSpaceId) ? planSpaceId : null;
        const created = yield* assistant
          .createSideChatForHub({
            callerThreadId: input.threadId,
            requestId: `idea-exec-${input.itemId}`,
            title: planTitle,
            spaceId: validSpaceId,
            initialPrompt: planPrompt,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new OrchestrationDispatchCommandError({
                  message: err.message || "Could not launch the idea side chat.",
                }),
            ),
          );
        return { kind: "side_chat", threadId: created.threadId };
      }

      if (target === "goal") {
        const goalId = deterministicUuid(`idea-exec-goal:${binding.id}:${input.itemId}`);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const ws = yield* files(() => store.read(binding));
          if (ws.goals.some((g) => g.id === goalId)) {
            return { kind: "goal", goalId };
          }
          const validSpaceId =
            planSpaceId && ws.spaces.some((s) => s.id === planSpaceId) ? planSpaceId : null;
          const res = yield* Effect.result(
            assistant.updateWorkspace({
              threadId: input.threadId,
              revision: ws.revision,
              change: {
                action: "goal",
                id: goalId,
                title: planTitle,
                detail: planDetail,
                spaceId: validSpaceId,
                completed: false,
                source: null,
                origin: "user_goal",
              },
            }),
          );
          if (Result.isSuccess(res)) {
            return { kind: "goal", goalId };
          }
          if (attempt === 1) return yield* res.failure;
        }
        return { kind: "goal", goalId };
      }

      // target === "space"
      const spaceId = deterministicUuid(`idea-exec-space:${binding.id}:${input.itemId}`);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const ws = yield* files(() => store.read(binding));
        if (ws.spaces.some((s) => s.id === spaceId)) break;
        const res = yield* Effect.result(
          assistant.updateWorkspace({
            threadId: input.threadId,
            revision: ws.revision,
            change: {
              action: "space",
              id: spaceId,
              title: planTitle,
              projectId: null,
            },
          }),
        );
        if (Result.isSuccess(res)) break;
        if (attempt === 1) return yield* res.failure;
      }

      // Do NOT swallow openEditor or sendToThread failures: fail Phase 2 cleanly so buildStatus
      // transitions to "failed" with Retry, and retries remain idempotent via deterministic
      // spaceId, editorId, and seedCommandId!
      const wsForPage = yield* files(() => store.read(binding));
      const space = wsForPage.spaces.find((s) => s.id === spaceId);
      if (!space) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Could not locate the created space.",
        });
      }
      const currentPage = yield* files(() => pageFile(stateDir, binding, space).read());
      const view = pageView(binding, wsForPage, space, currentPage);
      const opened = yield* updatePage({
        threadId: input.threadId,
        spaceId,
        revision: view.revision,
        change: { action: "openEditor" },
      });
      const editorThreadId = opened.editorThreadId ?? undefined;
      if (!editorThreadId) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Could not open the space editor conversation.",
        });
      }

      if (planPrompt) {
        const seedCommandId = CommandId.make(`pavra-idea-space-seed-${input.itemId}`);
        const alreadySent = yield* threads.hasReceipt(seedCommandId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationDispatchCommandError({
                message: "Could not verify whether the space prompt was already sent.",
                cause,
              }),
          ),
        );
        if (!alreadySent) {
          const editorConv = yield* assistant.resolvePersonalConversation(editorThreadId);
          yield* threads
            .sendToThread({
              commandId: seedCommandId,
              projectId: editorConv.projectId,
              threadId: editorThreadId,
              messageId: MessageId.make(`pavra-idea-space-msg-${input.itemId}`),
              text: planPrompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              Effect.mapError(
                (err) =>
                  new OrchestrationDispatchCommandError({
                    message:
                      err &&
                      typeof err === "object" &&
                      "message" in err &&
                      typeof err.message === "string" &&
                      err.message
                        ? err.message
                        : "Could not send the starter prompt to the space editor.",
                  }),
              ),
            );
        }
      }

      return {
        kind: "space",
        spaceId,
        editorThreadId,
      };
    });

    let phase2Settled = false;
    yield* Effect.gen(function* () {
      const resultRef = yield* executeBody;
      const finishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
      yield* files(() =>
        ideaExecStore.completeExecution(binding.id, input.itemId, resultRef, finishedAt),
      );
      phase2Settled = true;
      // Only sync legacy `activatedIdeas` if the idea still exists and was NOT forgotten mid-flight!
      yield* lock(
        Effect.gen(function* () {
          const [liveLocal, liveTaste, liveExclStore] = yield* Effect.all([
            files(localFile.read),
            files(tasteStore.read),
            files(() => versionStore.readExclusions(binding.id)),
          ]);
          const isSeed = isGettingStartedSeedId(binding.id, input.threadId, input.itemId);
          const liveItem = liveLocal.ideas.find((row) => row.id === input.itemId);
          const stillAlive =
            !liveLocal.ignored.includes(input.itemId) &&
            !liveTaste.deletedIds.includes(input.itemId) &&
            !liveTaste.ideaFeedback.some((fb) => fb.itemId === input.itemId) &&
            (liveItem !== undefined ||
              (isSeed && !(liveTaste.onboardingDismissedSeedIds ?? []).includes(input.itemId)));
          if (!stillAlive) return;
          const liveProv =
            liveTaste.editorialProvenance?.find((row) => row.itemId === input.itemId) ?? provenance;
          if (
            buildIdeaExclusionCheck({
              exclusionsStore: liveExclStore,
              bindingThreadId: binding.threadId,
              callerThreadId: input.threadId,
              itemId: input.itemId,
              source: liveItem?.source ?? targetIdea.source,
              ...(liveProv ? { provenance: liveProv } : {}),
              texts: [liveItem?.title, liveItem?.detail, targetIdea.title, targetIdea.detail],
            })
          ) {
            return;
          }
          const legacyTarget =
            resultRef.kind === "side_chat"
              ? ("chat" as const)
              : resultRef.kind === "goal"
                ? ("goal" as const)
                : ("space" as const);
          yield* Effect.uninterruptible(
            files(() =>
              tasteStore.update((latestTaste) =>
                applyFeedTasteUpdate(
                  latestTaste,
                  { action: "activateIdea", itemId: input.itemId, target: legacyTarget },
                  finishedAt,
                ),
              ),
            ),
          );
        }),
      ).pipe(Effect.ignore);
      yield* notify;
    }).pipe(
      Effect.onExit((exit) => {
        if (phase2Settled || Exit.isSuccess(exit)) return Effect.void;
        return Effect.uninterruptible(
          Effect.gen(function* () {
            const finishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
            const errMessage = extractExitErrorMessage(exit);
            yield* files(() =>
              ideaExecStore.failExecution(binding.id, input.itemId, errMessage, finishedAt),
            ).pipe(Effect.ignore);
            yield* notify;
          }),
        );
      }),
    );
  });

  const update = Effect.fn("PavraJournal.update")(function* (input: PavraJournalUpdate) {
    const { threadId, revision, change } = yield* decodeJournal(input).pipe(
      Effect.mapError(invalid),
    );
    if (change.action === "executeIdea") {
      yield* executeIdeaAction({
        threadId,
        revision,
        itemId: change.itemId,
        ...(change.target !== undefined ? { requestedTarget: change.target } : {}),
      });
      return;
    }
    if (change.action === "checkHeartbeatNow") {
      const caller = yield* resolve(threadId);
      if (threadId !== caller.binding.threadId) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Heartbeat checks can only be run from the main assistant chat.",
        });
      }
      if (caller.archived) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Restore this conversation before running a heartbeat check.",
        });
      }
      if (Option.isSome(heartbeatOpt)) {
        yield* heartbeatOpt.value.runNow(threadId);
        yield* notify;
      }
      return;
    }
    return yield* lock(
      Effect.gen(function* () {
        const {
          caller,
          localFile,
          commonFile,
          briefStore,
          tasteStore,
          local,
          common,
          brief,
          taste,
          ideaExecutions,
        } = yield* read(threadId);
        const projectedBrief = projectFeedBrief(brief, schedule.isGenerating(threadId));
        const isMainChat = threadId === caller.binding.threadId;
        if (change.action === "visitFeed") {
          if (isMainChat) {
            yield* schedule.notifyFeedVisit(threadId);
          }
          return;
        }
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const nowMs = DateTime.toEpochMillis(now);
        const currentView = journalView(local, common, projectedBrief, {
          taste,
          isMainChat,
          nowIso,
          ideaExecutions,
        });
        if (revision !== currentView.revision) return yield* conflict();
        if (change.action === "setFeedBrief") {
          const normalized = change.text.trim();
          if (normalized === brief.text) return;
          // Detect substantive edits across CJK (2+ chars) and Latin/other scripts (4+ alnum chars),
          // including same-length topic swaps like "只看金融新闻" -> "只看科技新闻".
          const substantialChange =
            /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/u.test(
              normalized,
            ) || normalized.replace(/[^\p{L}\p{N}]+/gu, "").length >= 4;
          yield* Effect.uninterruptible(
            files(() =>
              briefStore.write({
                ...brief,
                text: normalized,
                updatedAt: nowIso,
                lastScheduledSlot: null,
              }),
            ).pipe(Effect.andThen(notify)),
          );
          if (substantialChange && local.preferences.autoBriefs) {
            const paused = yield* files(() => readMemoryPaused(stateDir, caller.binding.id));
            const lastAttemptMs = brief.lastAttemptAt
              ? Date.parse(brief.lastAttemptAt)
              : Number.NaN;
            const inCooldown =
              Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < FEED_REGENERATE_COOLDOWN_MS;
            if (!paused) {
              if (!inCooldown || schedule.isGenerating(threadId)) {
                // Queue a follow-up regen if one is already in-flight so mid-generation edits are never dropped.
                yield* schedule.requestRegenerate(threadId, {
                  queueIfBusy: true,
                  bypassCooldown: true,
                });
              } else {
                // Queue a delayed regeneration for when the 60s cooldown elapses so substantive edits
                // made during cooldown are never dropped!
                yield* schedule.requestRegenerate(threadId, {
                  queueIfBusy: true,
                  bypassCooldown: true,
                  notBeforeMs: lastAttemptMs + FEED_REGENERATE_COOLDOWN_MS,
                });
              }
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
          let tasteDelta: (latest: typeof taste) => typeof taste = (latest) => latest;
          if (change.action === "feedReaction") {
            const targetItem =
              currentView.feed.find((row) => row.id === change.itemId) ??
              currentView.ideas.find((row) => row.id === change.itemId);
            const itemText =
              isMainChat && targetItem ? `${targetItem.title} ${targetItem.detail}` : undefined;
            tasteDelta = (latest) =>
              applyFeedTasteUpdate(
                latest,
                {
                  action: "feedReaction",
                  itemId: change.itemId,
                  reaction: change.reaction,
                  ...(itemText ? { itemText } : {}),
                },
                nowIso,
              );
          } else if (change.action === "deleteFeedItem") {
            const deletingRealIdea = local.ideas.some((row) => row.id === change.itemId);
            tasteDelta = (latest) => {
              const updated = applyFeedTasteUpdate(
                latest,
                { action: "deleteFeedItem", itemId: change.itemId },
                nowIso,
              );
              return deletingRealIdea ? { ...updated, onboardingSeenRealIdeas: true } : updated;
            };
            if (deletingRealIdea) {
              yield* files(() =>
                ideaExecStore.removeItems(caller.binding.id, new Set([change.itemId]), threadId),
              ).pipe(Effect.ignore);
            }
            // Remove from local.feed/local.ideas, mark ignored, and prune any mirrored briefing signals
            // so deleted items' negative signals cannot persist in future generation guidance.
            const inLocal =
              local.feed.some((row) => row.id === change.itemId) ||
              deletingRealIdea ||
              (local.briefing?.feedback.some((fb) => fb.itemId === change.itemId) ?? false) ||
              (local.briefing?.signals?.some((sig) => sig.itemId === change.itemId) ?? false);
            if (inLocal) {
              const prunedBriefing = pruneBriefing(local.briefing, {
                removeItemIds: new Set([change.itemId]),
                nowMs,
              });
              const nextLocal: Conversation = {
                ...local,
                sequence: local.sequence + 1,
                feed: local.feed.filter((row) => row.id !== change.itemId),
                ideas: local.ideas.filter((row) => row.id !== change.itemId),
                reminders: local.reminders.filter((id) => id !== change.itemId),
                ignored: [
                  change.itemId,
                  ...local.ignored.filter((id) => id !== change.itemId),
                ].slice(0, 256),
                ...(prunedBriefing !== undefined ? { briefing: prunedBriefing } : {}),
              };
              yield* saveLocal(nextLocal, localFile.write);
            }
          } else if (change.action === "reorderFeed") {
            tasteDelta = (latest) =>
              applyFeedTasteUpdate(
                latest,
                { action: "reorderFeed", itemIds: change.itemIds },
                nowIso,
              );
          } else if (change.action === "ideaFeedback") {
            const mirrorFeedback =
              (change.reason === "not_relevant" || change.reason === "too_repetitive") &&
              local.ideas.some((row) => row.id === change.itemId);
            if (mirrorFeedback) {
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
            tasteDelta = (latest) => {
              let updated = applyFeedTasteUpdate(
                latest,
                {
                  action: "ideaFeedback",
                  itemId: change.itemId,
                  reason: change.reason,
                  ...(change.note !== undefined ? { note: change.note } : {}),
                },
                nowIso,
              );
              if (mirrorFeedback) {
                const prevMirrored = updated.mirroredIdeaFeedbackIds ?? [];
                updated = {
                  ...updated,
                  onboardingSeenRealIdeas: true,
                  mirroredIdeaFeedbackIds: [
                    change.itemId,
                    ...prevMirrored.filter((id) => id !== change.itemId),
                  ].slice(0, 256),
                };
              }
              return updated;
            };
          } else if (change.action === "activateIdea") {
            tasteDelta = (latest) =>
              applyFeedTasteUpdate(
                latest,
                { action: "activateIdea", itemId: change.itemId, target: change.target },
                nowIso,
              );
          } else if (change.action === "resetIdeas") {
            // Purge ALL mirrored Idea feedback/signals — including items deleted or aged out of
            // `local.ideas` — using `mirroredIdeaFeedbackIds` + `taste.ideaFeedback` + `local.ideas`.
            const allIdeaSignalIds = new Set<string>([
              ...local.ideas.map((row) => row.id),
              ...taste.ideaFeedback.map((fb) => fb.itemId),
              ...(taste.mirroredIdeaFeedbackIds ?? []),
            ]);
            tasteDelta = (latest) => applyFeedTasteUpdate(latest, { action: "resetIdeas" }, nowIso);
            if (allIdeaSignalIds.size > 0) {
              yield* files(() =>
                ideaExecStore.removeItems(caller.binding.id, allIdeaSignalIds, threadId),
              ).pipe(Effect.ignore);
            }
            if (local.briefing && allIdeaSignalIds.size > 0) {
              const nextFeedback = local.briefing.feedback.filter(
                (fb) =>
                  !(
                    allIdeaSignalIds.has(fb.itemId) &&
                    (fb.kind === "irrelevant" || fb.kind === "repetitive")
                  ),
              );
              const nextSignals = (local.briefing.signals ?? []).filter(
                (sig) => !allIdeaSignalIds.has(sig.itemId),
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
            files(() => tasteStore.update(tasteDelta)).pipe(Effect.andThen(notify)),
          );
          return;
        }
        // Support legacy clients issuing `dismiss` or `briefFeedback` (later/undo/irrelevant/repetitive/useful)
        // against Getting Started seeds while preserving exact legacy briefing semantics!
        if (
          isMainChat &&
          change.action === "dismiss" &&
          isGettingStartedSeedId(caller.binding.id, threadId, change.itemId)
        ) {
          const prunedBriefing = pruneBriefing(local.briefing, {
            removeItemIds: new Set([change.itemId]),
            nowMs,
          });
          if (prunedBriefing !== local.briefing) {
            yield* saveLocal(
              {
                ...local,
                sequence: local.sequence + 1,
                ...(prunedBriefing !== undefined ? { briefing: prunedBriefing } : {}),
              },
              localFile.write,
            );
          }
          yield* Effect.uninterruptible(
            files(() =>
              tasteStore.update((latest) =>
                applyFeedTasteUpdate(
                  latest,
                  { action: "deleteFeedItem", itemId: change.itemId },
                  nowIso,
                ),
              ),
            ).pipe(Effect.andThen(notify)),
          );
          return;
        }
        let visible = local;
        const isSeedBriefFeedback =
          isMainChat &&
          change.action === "briefFeedback" &&
          isGettingStartedSeedId(caller.binding.id, threadId, change.itemId);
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
          if (
            (change.action === "briefRead" || isSeedBriefFeedback) &&
            isMainChat &&
            visible.ideas.length === 0
          ) {
            const seeds = buildGettingStartedIdeas(caller.binding.id, threadId);
            visible = { ...visible, ideas: [...visible.ideas, ...seeds] };
          }
        }
        const dismissingRealIdea =
          change.action === "dismiss" && local.ideas.some((row) => row.id === change.itemId);
        const next = changeJournal(local, common, change, nowIso, yield* random.uuidV4(), visible);
        if (!next) return yield* invalid();
        if (local !== next.local) {
          yield* saveLocal(next.local, localFile.write);
          yield* schedule.invalidate(threadId, change);
        }
        if (isSeedBriefFeedback) {
          const seedId = change.itemId;
          if (
            change.kind === "undo" ||
            change.kind === "irrelevant" ||
            change.kind === "repetitive"
          ) {
            yield* Effect.uninterruptible(
              files(() =>
                tasteStore.update((latest) => {
                  const curDismissed = latest.onboardingDismissedSeedIds ?? [];
                  if (change.kind === "undo") {
                    return {
                      ...latest,
                      sequence: latest.sequence + 1,
                      onboardingDismissedSeedIds: curDismissed.filter((id) => id !== seedId),
                      ideaFeedback: latest.ideaFeedback.filter((fb) => fb.itemId !== seedId),
                      deletedIds: latest.deletedIds.filter((id) => id !== seedId),
                      updatedAt: nowIso,
                    };
                  }
                  return {
                    ...latest,
                    sequence: latest.sequence + 1,
                    onboardingDismissedSeedIds: [
                      seedId,
                      ...curDismissed.filter((id) => id !== seedId),
                    ].slice(0, 16),
                    updatedAt: nowIso,
                  };
                }),
              ).pipe(Effect.andThen(notify)),
            );
          }
        } else if (dismissingRealIdea && !taste.onboardingSeenRealIdeas) {
          yield* Effect.uninterruptible(
            files(() =>
              tasteStore.update((latest) => ({
                ...latest,
                sequence: latest.sequence + 1,
                onboardingSeenRealIdeas: true,
                updatedAt: nowIso,
              })),
            ).pipe(Effect.andThen(notify)),
          );
        } else if (
          isMainChat &&
          local !== next.local &&
          (change.action === "briefFocus" ||
            (change.action === "briefFeedback" &&
              (change.kind === "hide" ||
                change.kind === "irrelevant" ||
                change.kind === "repetitive")))
        ) {
          // Track feedback accumulation for periodic LLM taste projection.
          yield* Effect.uninterruptible(
            files(() =>
              tasteStore.update((latest) => ({
                ...latest,
                sequence: latest.sequence + 1,
                feedbackEventCount: (latest.feedbackEventCount ?? 0) + 1,
                updatedAt: nowIso,
              })),
            ).pipe(Effect.andThen(notify)),
          );
        }
        if (common !== next.common) {
          yield* Effect.uninterruptible(
            files(() => commonFile.write(next.common)).pipe(Effect.andThen(notify)),
          );
        }
      }),
    );
  });

  const recent = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options?: { readonly allowSpaceProposalSeeds?: boolean },
  ) {
    const window = yield* threads
      .getTimelinePage(threadId, {
        view: "messages",
        limit: 32,
        beforePosition: Number.POSITIVE_INFINITY,
      })
      .pipe(Effect.mapError(invalid));
    return completedExchanges(threadId, window.items, options);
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
    const exchanges = yield* recent(editor.threadId, { allowSpaceProposalSeeds: true });
    const response = exchanges.findLast(({ answer }) => pageProposal(answer) !== null)?.answer;
    const next = response ? proposePage(page, response) : page;
    if (next !== page) {
      const committed = yield* Effect.uninterruptible(
        assistant
          .commitPage(threadId, next, editor.threadId)
          .pipe(Effect.tap((ok) => (ok ? notify : Effect.void))),
      );
      if (!committed) return pageView(binding, workspace, space, page);
    }
    const appResponse = exchanges.findLast(({ answer }) => appProposal(answer) !== null)?.answer;
    if (appResponse) {
      // Fail closed if exclusions cannot be read so forgotten topics never enter space-apps.
      const exclusionsRes = yield* files(() => versionStore.readExclusions(binding.id)).pipe(
        Effect.result,
      );
      if (Result.isSuccess(exclusionsRes)) {
        // Scope shared `space-apps` disk writes strictly to Main Chat + Space Editor exclusions so
        // a viewing Side Chat's private Forget exclusions can NEVER poison shared `lastResponse`.
        const lookup = mergeExclusionLookups(
          buildExclusionLookup(exclusionsRes.success, binding.threadId),
          buildExclusionLookup(exclusionsRes.success, editor.threadId),
        );
        yield* files(() =>
          spaceAppsStore(stateDir).proposeApp(
            binding.id,
            space.id,
            space.generation ?? 0,
            appResponse,
            { exclusions: lookup },
          ),
        ).pipe(Effect.ignore);
      }
    }
    return pageView(binding, workspace, space, next);
  });

  const subscribePage = (threadId: ThreadId, spaceId: string) =>
    Stream.zipLatest(wake, assistant.subscribeWorkspace(threadId)).pipe(
      Stream.mapEffect(() => pageLock(checkProposal(threadId, spaceId))),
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
  }, pageLock);

  const removeForgottenItems = Effect.fn("PavraJournal.removeForgottenItems")(function* (
    binding: Binding,
    request: JournalForgetRequest,
  ) {
    // Revalidate all expected journal & shared sequences under the shared journal lock BEFORE mutating.
    const allThreadIds = new Set<ThreadId>([
      ...request.privateNotesByThread.keys(),
      ...(request.feedItemsByThread?.keys() ?? []),
      ...(request.ideaItemsByThread?.keys() ?? []),
    ]);
    const verifiedConvs: Array<{
      readonly convThreadId: ThreadId;
      readonly file: ReturnType<typeof conversationFile>;
      readonly conv: Conversation;
      readonly noteIds: ReadonlySet<string>;
      readonly feedIds: ReadonlySet<string>;
      readonly ideaIds: ReadonlySet<string>;
      readonly tasteStore?: ReturnType<typeof feedTasteFile>;
      readonly curTaste?: Awaited<ReturnType<ReturnType<typeof feedTasteFile>["read"]>>;
    }> = [];
    for (const convThreadId of allThreadIds) {
      const noteIds = request.privateNotesByThread.get(convThreadId) ?? new Set<string>();
      const feedIds = request.feedItemsByThread?.get(convThreadId) ?? new Set<string>();
      const ideaIds = request.ideaItemsByThread?.get(convThreadId) ?? new Set<string>();
      if (noteIds.size === 0 && feedIds.size === 0 && ideaIds.size === 0) continue;
      const convFile = conversationFile(stateDir, binding, convThreadId);
      const conv = yield* files(convFile.read);
      const expectedSeq = request.expectedJournalSequences[convThreadId];
      if (expectedSeq === undefined || conv.sequence !== expectedSeq) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Private notes changed since preview. Refresh the forget preview and try again.",
        });
      }
      // Pre-read affected taste sidecars BEFORE writing any conversation file so an unreadable
      // sidecar fails cleanly at pre-flight without partially deleting feed/idea cards!
      const hasDerived = feedIds.size > 0 || ideaIds.size > 0;
      const tasteStore = hasDerived ? feedTasteFile(stateDir, binding, convThreadId) : undefined;
      const curTaste = tasteStore ? yield* files(tasteStore.read) : undefined;
      verifiedConvs.push({
        convThreadId,
        file: convFile,
        conv,
        noteIds,
        feedIds,
        ideaIds,
        ...(tasteStore ? { tasteStore } : {}),
        ...(curTaste ? { curTaste } : {}),
      });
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

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const writtenConvs: Array<{
      readonly file: ReturnType<typeof conversationFile>;
      readonly prev: Conversation;
    }> = [];
    const writtenTastes: Array<{
      readonly store: ReturnType<typeof feedTasteFile>;
      readonly prev: Awaited<ReturnType<ReturnType<typeof feedTasteFile>["read"]>>;
    }> = [];
    const writtenShared: Array<{
      readonly file: ReturnType<typeof sharedFile>;
      readonly prev: Awaited<ReturnType<ReturnType<typeof sharedFile>["read"]>>;
    }> = [];
    const rollbackJournalWrites = Effect.uninterruptible(
      Effect.gen(function* () {
        for (let i = writtenShared.length - 1; i >= 0; i -= 1) {
          const entry = writtenShared[i]!;
          yield* files(() => entry.file.write(entry.prev)).pipe(Effect.ignore);
        }
        for (let i = writtenTastes.length - 1; i >= 0; i -= 1) {
          const entry = writtenTastes[i]!;
          yield* files(() => entry.store.write(entry.prev)).pipe(Effect.ignore);
        }
        for (let i = writtenConvs.length - 1; i >= 0; i -= 1) {
          const entry = writtenConvs[i]!;
          yield* files(() => entry.file.write(entry.prev)).pipe(Effect.ignore);
        }
      }),
    );

    const { removedPrivateNotes, removedSharedSummaries } = yield* Effect.gen(function* () {
      let removedPrivate = 0;
      for (const {
        file: convFile,
        conv,
        noteIds,
        feedIds,
        ideaIds,
        tasteStore,
        curTaste,
      } of verifiedConvs) {
        const keptNotes = conv.notes.filter((n) => !noteIds.has(n.id));
        const keptFeed = conv.feed.filter((f) => !feedIds.has(f.id));
        const keptIdeas = conv.ideas.filter((i) => !ideaIds.has(i.id));
        const droppedNotes = conv.notes.length - keptNotes.length;
        const droppedFeed = conv.feed.length - keptFeed.length;
        const droppedIdeas = conv.ideas.length - keptIdeas.length;
        const totalDropped = droppedNotes + droppedFeed + droppedIdeas;
        if (totalDropped > 0) {
          removedPrivate += totalDropped;
          const removedDerivedIds = new Set<string>([...feedIds, ...ideaIds]);
          const allIgnoredIds = [...noteIds, ...feedIds, ...ideaIds];
          const ignored = [
            ...allIgnoredIds,
            ...conv.ignored.filter((id) => !allIgnoredIds.includes(id)),
          ].slice(0, 256);
          const prunedBriefing =
            removedDerivedIds.size > 0
              ? pruneBriefing(conv.briefing, { removeItemIds: removedDerivedIds })
              : conv.briefing;
          // Register compensation BEFORE publishing so post-rename dir.sync failures ALWAYS
          // restore the already-renamed file on disk!
          writtenConvs.push({ file: convFile, prev: conv });
          yield* Effect.uninterruptible(
            files(() =>
              convFile.write({
                ...conv,
                sequence: conv.sequence + 1,
                notes: keptNotes,
                feed: keptFeed,
                ideas: keptIdeas,
                reminders: conv.reminders.filter((id) => !feedIds.has(id)),
                ignored,
                ...(prunedBriefing !== undefined ? { briefing: prunedBriefing } : {}),
              }),
            ),
          );
          if (removedDerivedIds.size > 0 && tasteStore && curTaste) {
            writtenTastes.push({ store: tasteStore, prev: curTaste });
            yield* Effect.uninterruptible(
              files(() =>
                tasteStore.update((latestTaste) => {
                  let nextTaste = latestTaste;
                  for (const removedId of removedDerivedIds) {
                    nextTaste = applyFeedTasteUpdate(
                      nextTaste,
                      { action: "deleteFeedItem", itemId: removedId },
                      nowIso,
                    );
                  }
                  if (droppedIdeas > 0) {
                    nextTaste = { ...nextTaste, onboardingSeenRealIdeas: true };
                  }
                  return nextTaste;
                }),
              ),
            );
          }
          if (ideaIds.size > 0) {
            yield* files(() => ideaExecStore.removeItems(binding.id, ideaIds, conv.threadId)).pipe(
              Effect.ignore,
            );
          }
        }
      }

      let removedShared = 0;
      if (commonToWrite) {
        const kept = commonToWrite.common.shared.filter(
          (row) => !request.sharedSummaryIds.has(row.id),
        );
        removedShared = commonToWrite.common.shared.length - kept.length;
        if (removedShared > 0) {
          writtenShared.push({ file: commonToWrite.file, prev: commonToWrite.common });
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
      return { removedPrivateNotes: removedPrivate, removedSharedSummaries: removedShared };
    }).pipe(Effect.tapError(() => rollbackJournalWrites));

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
    ...(Option.isSome(runnerOpt) ? { runner: runnerOpt.value } : {}),
    ...(Option.isSome(webResearchOpt) ? { webResearch: webResearchOpt.value } : {}),
    stateDir,
    dirty,
    lock,
    recent,
    saveLocal,
    notify,
    checkProposal: (threadId, spaceId) => pageLock(checkProposal(threadId, spaceId)),
  });
  return PavraJournalService.of({
    subscribe,
    update,
    subscribePage,
    updatePage,
    removeForgottenItems,
    notifyChanged: notify,
    tick: schedule.tick,
    run: schedule.run,
  });
});

export const layer = Layer.effect(PavraJournalService, make).pipe(
  Layer.provide(JournalWriter.layer),
);
