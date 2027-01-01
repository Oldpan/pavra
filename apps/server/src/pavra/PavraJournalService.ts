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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../config.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { AssistantFileError, type Binding } from "./assistantHome.ts";
import { assistantWorkspaceStore, sideChatThreadId } from "./assistantWorkspace.ts";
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
  filterExcludedMemoryLines,
  fingerprintSourceHandle,
  matchesExcludedContentHash,
  redactMemorySecrets,
  sha256Hex,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, memoryVersionStore, readMemoryPaused } from "./memoryVersioning.ts";
import { proactiveEditionsStore, proactiveOutreachStore } from "./proactiveEditions.ts";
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
  const runnerOpt = yield* Effect.serviceOption(PavraBackgroundRunner);
  const webResearchOpt = yield* Effect.serviceOption(PavraWebResearch);
  const heartbeatOpt = yield* Effect.serviceOption(PavraHeartbeatService);
  const proactiveOpt = yield* Effect.serviceOption(PavraProactiveService);
  const random = yield* SecureRandom.SecureRandom;
  const store = assistantWorkspaceStore(stateDir);
  const hbStore = heartbeatStore(stateDir);
  const outreachStore = proactiveOutreachStore(stateDir);
  const ideaExecStore = ideaExecutionsStore(stateDir);
  const versionStore = memoryVersionStore(stateDir);
  const serial = yield* Semaphore.make(1);
  const lock = serial.withPermits(1);
  // Wake-ups contain no content. Even a slow subscriber always rereads the current
  // authorized snapshot. Register before the first read so there is no missed update.
  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const wake = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      const localStream = Stream.fromSubscription(subscription);
      const extraStreams: Stream.Stream<void>[] = [localStream];
      if (Option.isSome(heartbeatOpt)) extraStreams.push(heartbeatOpt.value.changes);
      if (Option.isSome(proactiveOpt)) extraStreams.push(proactiveOpt.value.changes);
      const merged =
        extraStreams.length === 1
          ? localStream
          : Stream.mergeAll(extraStreams, { concurrency: extraStreams.length });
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
            const baseBudget = yield* files(() =>
              proactiveStore.projectBudget(nowIso, local.sequence),
            );
            const isMainChat = threadId === caller.binding.threadId;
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
              proactiveBudget = {
                ...baseBudget,
                ...(hbState
                  ? {
                      heartbeatStatus: hbState.lastStatus,
                      heartbeatLastRunAt: hbState.lastRunAt,
                      heartbeatNextRunAt: hbState.nextRunAt,
                      heartbeatIntervalMinutes: hbState.intervalMinutes,
                      heartbeatChecklistCount: hbState.checklistCount,
                      heartbeatLastSummary: hbState.lastSummary,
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

  const executeIdeaAction = Effect.fn("PavraJournal.executeIdea")(function* (input: {
    readonly threadId: ThreadId;
    readonly revision: string;
    readonly itemId: string;
    readonly requestedTarget?: PavraIdeaExecutionTarget;
  }) {
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    // Phase 1: Validate caller, revision, pause/Forget exclusions, and claim per-idea execution
    // idempotently under the short journal lock before releasing it for async thread/workspace work.
    const prepared = yield* lock(
      Effect.gen(function* () {
        const { caller, local, common, brief, taste, ideaExecutions } = yield* read(input.threadId);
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

        const exclusionsStore = yield* files(() => versionStore.readExclusions(caller.binding.id));
        const exclusions = buildExclusionLookup(exclusionsStore, input.threadId);
        const ideaHandles = [
          `idea:${input.threadId}:${input.itemId}`,
          ...(targetIdea.source.kind === "message"
            ? [
                `message:${targetIdea.source.threadId}:${targetIdea.source.messageId}`,
                `chat:${targetIdea.source.threadId}:${targetIdea.source.messageId}`,
              ]
            : []),
        ];
        const isTextBlocked = (text: string | undefined) => {
          if (!text) return false;
          const redacted = redactMemorySecrets(text).text;
          return (
            matchesExcludedContentHash(
              text,
              exclusions.contentHashes,
              exclusions.legacyContentHashes,
            ) ||
            matchesExcludedContentHash(
              redacted,
              exclusions.contentHashes,
              exclusions.legacyContentHashes,
            ) ||
            filterExcludedMemoryLines(redacted, exclusions).removedCount > 0 ||
            isSensitivePersonalClause(redacted)
          );
        };
        if (
          ideaHandles.some((h) => exclusions.sourceHandleHashes.has(fingerprintSourceHandle(h))) ||
          isTextBlocked(targetIdea.title) ||
          isTextBlocked(targetIdea.detail) ||
          isTextBlocked(targetIdea.actionPlan?.title) ||
          isTextBlocked(targetIdea.actionPlan?.detail) ||
          isTextBlocked(targetIdea.actionPlan?.prompt)
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message: "This idea matches a forgotten or restricted topic and cannot be executed.",
          });
        }

        const storedExec = ideaExecutions.entries.find(
          (entry) => entry.itemId === input.itemId && entry.threadId === input.threadId,
        );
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
        };
      }),
    );

    if (prepared.status !== "started") {
      return;
    }

    // Phase 2: Execute OUTSIDE the global journal serial lock so async thread creation/dispatch
    // never starves journal subscriptions or concurrent updates.
    const { binding, target, planTitle, planDetail, planPrompt, planSpaceId } = prepared;
    const executeBody = Effect.gen(function* (): Effect.fn.Return<
      PavraIdeaResultRef,
      OrchestrationDispatchCommandError
    > {
      // Re-check memoryPaused right before side effects.
      const pausedBeforeExec = yield* files(() => readMemoryPaused(stateDir, binding.id));
      if (pausedBeforeExec) {
        return yield* new OrchestrationDispatchCommandError({
          message: "Idea execution was cancelled because memory was paused.",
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
            callerThreadId: binding.threadId,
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

      let editorThreadId: ThreadId | undefined;
      const pageOpenRes = yield* Effect.result(
        Effect.gen(function* () {
          const ws = yield* files(() => store.read(binding));
          const space = ws.spaces.find((s) => s.id === spaceId);
          if (!space) return undefined;
          const currentPage = yield* files(() => pageFile(stateDir, binding, space).read());
          const view = pageView(binding, ws, space, currentPage);
          const opened = yield* updatePage({
            threadId: input.threadId,
            spaceId,
            revision: view.revision,
            change: { action: "openEditor" },
          });
          return opened.editorThreadId ?? undefined;
        }),
      );
      if (Result.isSuccess(pageOpenRes)) {
        editorThreadId = pageOpenRes.success;
      }

      if (editorThreadId && planPrompt) {
        const seedCommandId = CommandId.make(`pavra-idea-space-seed-${input.itemId}`);
        const alreadySent = yield* threads
          .hasReceipt(seedCommandId)
          .pipe(Effect.orElseSucceed(() => false));
        if (!alreadySent) {
          const editorConvOpt = yield* assistant
            .resolvePersonalConversation(editorThreadId)
            .pipe(Effect.option);
          if (Option.isSome(editorConvOpt)) {
            yield* threads
              .sendToThread({
                commandId: seedCommandId,
                projectId: editorConvOpt.value.projectId,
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
                Effect.ignore,
              );
          }
        }
      }

      return {
        kind: "space",
        spaceId,
        ...(editorThreadId ? { editorThreadId } : {}),
      };
    });

    const outcome = yield* Effect.result(executeBody);
    const finishedAt = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    if (Result.isFailure(outcome)) {
      yield* files(() =>
        ideaExecStore.failExecution(binding.id, input.itemId, outcome.failure.message, finishedAt),
      ).pipe(Effect.ignore);
      yield* notify;
      return yield* outcome.failure;
    }

    const resultRef = outcome.success;
    yield* files(() =>
      ideaExecStore.completeExecution(binding.id, input.itemId, resultRef, finishedAt),
    );
    // Keep legacy `activatedIdeas` in sync for older clients and taste projection.
    yield* lock(
      Effect.gen(function* () {
        const tasteStore = feedTasteFile(stateDir, binding, input.threadId);
        const latestTaste = yield* files(tasteStore.read);
        const legacyTarget =
          resultRef.kind === "side_chat"
            ? ("chat" as const)
            : resultRef.kind === "goal"
              ? ("goal" as const)
              : ("space" as const);
        const nextTaste = applyFeedTasteUpdate(
          latestTaste,
          { action: "activateIdea", itemId: input.itemId, target: legacyTarget },
          finishedAt,
        );
        yield* Effect.uninterruptible(files(() => tasteStore.write(nextTaste)));
      }),
    ).pipe(Effect.ignore);
    yield* notify;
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
            const deletingRealIdea = local.ideas.some((row) => row.id === change.itemId);
            nextTaste = applyFeedTasteUpdate(
              taste,
              { action: "deleteFeedItem", itemId: change.itemId },
              nowIso,
            );
            if (deletingRealIdea) {
              nextTaste = { ...nextTaste, onboardingSeenRealIdeas: true };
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
              const prevMirrored = nextTaste.mirroredIdeaFeedbackIds ?? [];
              nextTaste = {
                ...nextTaste,
                onboardingSeenRealIdeas: true,
                mirroredIdeaFeedbackIds: [
                  change.itemId,
                  ...prevMirrored.filter((id) => id !== change.itemId),
                ].slice(0, 256),
              };
            }
          } else if (change.action === "activateIdea") {
            nextTaste = applyFeedTasteUpdate(
              taste,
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
            nextTaste = applyFeedTasteUpdate(taste, { action: "resetIdeas" }, nowIso);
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
            files(() => tasteStore.write(nextTaste)).pipe(Effect.andThen(notify)),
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
          const nextTaste = applyFeedTasteUpdate(
            taste,
            { action: "deleteFeedItem", itemId: change.itemId },
            nowIso,
          );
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
            files(() => tasteStore.write(nextTaste)).pipe(Effect.andThen(notify)),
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
          const curDismissed = taste.onboardingDismissedSeedIds ?? [];
          let nextTaste = taste;
          if (change.kind === "undo") {
            nextTaste = {
              ...taste,
              sequence: taste.sequence + 1,
              onboardingDismissedSeedIds: curDismissed.filter((id) => id !== seedId),
              ideaFeedback: taste.ideaFeedback.filter((fb) => fb.itemId !== seedId),
              deletedIds: taste.deletedIds.filter((id) => id !== seedId),
              updatedAt: nowIso,
            };
          } else if (change.kind === "irrelevant" || change.kind === "repetitive") {
            nextTaste = {
              ...taste,
              sequence: taste.sequence + 1,
              onboardingDismissedSeedIds: [
                seedId,
                ...curDismissed.filter((id) => id !== seedId),
              ].slice(0, 16),
              updatedAt: nowIso,
            };
          }
          if (nextTaste !== taste) {
            yield* Effect.uninterruptible(
              files(() => tasteStore.write(nextTaste)).pipe(Effect.andThen(notify)),
            );
          }
        } else if (dismissingRealIdea && !taste.onboardingSeenRealIdeas) {
          yield* Effect.uninterruptible(
            files(() =>
              tasteStore.write({
                ...taste,
                sequence: taste.sequence + 1,
                onboardingSeenRealIdeas: true,
                updatedAt: nowIso,
              }),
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
              tasteStore.write({
                ...taste,
                sequence: taste.sequence + 1,
                feedbackEventCount: (taste.feedbackEventCount ?? 0) + 1,
                updatedAt: nowIso,
              }),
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
            let nextTaste = curTaste;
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
            writtenTastes.push({ store: tasteStore, prev: curTaste });
            yield* Effect.uninterruptible(files(() => tasteStore.write(nextTaste)));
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
